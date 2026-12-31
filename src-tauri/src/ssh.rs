//! SSH 会话层：真实 russh 连接 + 事件桥接。
//!
//! 前端只认三个事件（drivers/tauri.ts）：
//!   ssh://data   { sessionId, data }
//!   ssh://status { sessionId, status, message? }
//!   ssh://closed { sessionId }
//! sessionId 是前端的 runtimeId（store.ts 里 `${config.id}-${Date.now()}`），
//! 后端原样用 config.id，不另造标识。
//!
//! 事件通过 EventSink trait 抽象，Tauri 实现负责 emit，集成测试可以换成记录器。

use std::collections::HashMap;
use std::future::Future;
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, Mutex, OnceLock};
use std::time::Duration;

use anyhow::{Context, Result, anyhow, bail};
use base64::Engine;
use base64::engine::general_purpose::STANDARD as B64;
use bytes::Bytes;
use hmac::{Hmac, Mac};
use russh::client::{self, Config, Handler, Msg, Session as ClientSession};
use russh::keys::agent::AgentIdentity;
use russh::keys::agent::client::AgentClient;
use russh::keys::known_hosts::known_host_keys_path;
use russh::keys::{
    HashAlg, PrivateKeyWithHashAlg, PublicKey, PublicKeyOrCertificate, load_secret_key,
};
use russh::{Channel, ChannelId, ChannelWriteHalf, Disconnect};
use sha1::Sha1;
use tokio::sync::{Mutex as AsyncMutex, watch};
use tokio::time::{Duration as TokioDuration, timeout};

use crate::model::SessionConfig;

/// 前端三个事件的发送口。Tauri 侧由 commands.rs 的 TauriSink 实现。
pub trait EventSink: Send + Sync {
    fn status(&self, session_id: &str, generation: u64, status: &str, message: Option<String>);
    fn data(&self, session_id: &str, generation: u64, data: &str);
    fn closed(&self, session_id: &str, generation: u64);

    /// 主机指纹确认。由前端弹应用内确认框并异步等待用户选择；
    /// 返回 Future 而不是阻塞线程，等待期间也能响应取消/超时。
    /// 默认实现直接拒绝：非交互场景不信任未知主机。
    fn confirm_host_key<'a>(
        &'a self,
        _session_id: &'a str,
        _host: &'a str,
        _port: u16,
        _fingerprint: &'a str,
        _changed: bool,
    ) -> Pin<Box<dyn Future<Output = bool> + Send + 'a>> {
        Box::pin(async { false })
    }

    fn host_key_prompt_available(&self) -> bool {
        false
    }
}

type Sink = Arc<dyn EventSink>;
pub type SessionHandle = client::Handle<ClientHandler>;

/// SSH 握手（含密钥交换与认证前的协议协商）最长等待时间。
/// 没有这个上限时，对端接受 TCP 却不响应 SSH 协议会让连永远挂着。
const CONNECT_TIMEOUT: Duration = Duration::from_secs(20);
const CHANNEL_OP_TIMEOUT: TokioDuration = TokioDuration::from_secs(10);
const DISCONNECT_TIMEOUT: TokioDuration = TokioDuration::from_secs(2);
static NEXT_GENERATION: AtomicU64 = AtomicU64::new(1);

#[derive(Default)]
pub(crate) struct Utf8Decoder {
    pending: Vec<u8>,
}

impl Utf8Decoder {
    pub(crate) fn decode(&mut self, data: &[u8]) -> String {
        self.pending.extend_from_slice(data);
        let bytes = std::mem::take(&mut self.pending);
        let mut out = String::new();
        let mut offset = 0;
        while offset < bytes.len() {
            match std::str::from_utf8(&bytes[offset..]) {
                Ok(text) => {
                    out.push_str(text);
                    offset = bytes.len();
                }
                Err(err) => {
                    let valid = err.valid_up_to();
                    out.push_str(&String::from_utf8_lossy(&bytes[offset..offset + valid]));
                    offset += valid;
                    if let Some(invalid) = err.error_len() {
                        out.push('\u{FFFD}');
                        offset += invalid;
                    } else {
                        self.pending = bytes[offset..].to_vec();
                        break;
                    }
                }
            }
        }
        out
    }
}

/// 通道路由：只有一个 shell 通道的数据该推给终端；SFTP/exec 子通道的数据
/// 由各自的读取方消费。russh 会把数据同时投递到通道内部 receiver 和 Handler
/// 回调，因此必须在回调里按通道过滤，否则二进制流会污染 xterm。
#[derive(Default)]
struct Routing {
    terminal: Option<ChannelId>,
    /// 已经交给 SFTP/exec 的通道，明确排除（双保险）
    subchannels: std::collections::HashSet<ChannelId>,
}

#[derive(Clone, Default)]
pub struct RoutingState(Arc<Mutex<Routing>>);

impl RoutingState {
    fn is_terminal(&self, id: ChannelId) -> bool {
        self.0
            .lock()
            .map(|r| r.terminal == Some(id) && !r.subchannels.contains(&id))
            .unwrap_or(false)
    }
    fn set_terminal(&self, id: ChannelId) {
        if let Ok(mut r) = self.0.lock() {
            r.terminal = Some(id);
            r.subchannels.remove(&id);
        }
    }
    fn reserve(&self, id: ChannelId) {
        if let Ok(mut r) = self.0.lock() {
            r.subchannels.insert(id);
        }
    }
    fn release(&self, id: ChannelId) {
        if let Ok(mut r) = self.0.lock() {
            r.subchannels.remove(&id);
        }
    }
    fn is_terminal_only_channel(&self, id: ChannelId) -> bool {
        self.0
            .lock()
            .map(|r| r.terminal == Some(id))
            .unwrap_or(false)
    }
}

struct SshSession {
    handle: Arc<SessionHandle>,
    channel: Arc<AsyncMutex<ChannelWriteHalf<Msg>>>,
    /// 与 Handler 共享，主动断开时先置位，避免回调里重复发 closed
    closed: Arc<AtomicBool>,
    routing: RoutingState,
    generation: u64,
    sink: Sink,
    lock_scope: String,
    host: String,
    port: u16,
    username: String,
    auth_method: String,
    secret_id: String,
}

/// 当前存活 SSH 会话的连接身份，仅用于派生同一主机上的辅助 FTP/FTPS 会话。
pub struct CompanionIdentity {
    pub host: String,
    pub port: u16,
    pub username: String,
    pub auth_method: String,
    pub secret_id: String,
}

/// sessionId -> 活动会话。std Mutex 只做极短的插入/取出，绝不跨 await 持有。
static SESSIONS: LazyLock<Mutex<HashMap<String, SshSession>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

/// 正在建立的连接也可被关闭/替换；sender 用来取消握手、认证和 shell 启动。
type PendingConnections = HashMap<String, (u64, watch::Sender<bool>)>;
static PENDING_CONNECTIONS: LazyLock<Mutex<PendingConnections>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

static KNOWN_HOSTS_OVERRIDE: OnceLock<PathBuf> = OnceLock::new();
static KNOWN_HOSTS_IO_LOCK: LazyLock<AsyncMutex<()>> = LazyLock::new(|| AsyncMutex::new(()));
static LIFECYCLE_LOCK: Mutex<()> = Mutex::new(());
static LATEST_GENERATIONS: LazyLock<Mutex<HashMap<String, u64>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
static DISCONNECTED_GENERATIONS: LazyLock<Mutex<HashMap<String, u64>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

fn record_disconnect_generation(session_id: &str, generation: u64) -> Result<()> {
    let mut disconnected = DISCONNECTED_GENERATIONS
        .lock()
        .map_err(|_| anyhow!("取消代次表已损坏"))?;
    let entry = disconnected.entry(session_id.to_string()).or_insert(0);
    *entry = (*entry).max(generation);
    if disconnected.len() > 4096 {
        let stale = disconnected.keys().next().cloned();
        if let Some(stale) = stale {
            disconnected.remove(&stale);
        }
    }
    Ok(())
}

#[cfg(debug_assertions)]
pub fn set_known_hosts_path_for_tests(path: PathBuf) {
    let _ = KNOWN_HOSTS_OVERRIDE.set(path);
}

/// 把 "~/.ssh/id_ed25519" 展开成本机用户目录（前端不会展开 ~）
pub(crate) fn expand_tilde(path: &str) -> PathBuf {
    if let Some(rest) = path.strip_prefix("~/").or_else(|| path.strip_prefix("~\\"))
        && let Some(home) = dirs::home_dir()
    {
        return home.join(rest);
    }
    PathBuf::from(path)
}

/// 远端断开 / 主动关闭都走这里。generation 防止旧连接的回调误删新会话。
fn mark_closed(sink: &Sink, session_id: &str, generation: u64, closed: &AtomicBool) {
    let _lifecycle = match LIFECYCLE_LOCK.lock() {
        Ok(guard) => guard,
        Err(_) => return,
    };
    if closed.swap(true, Ordering::SeqCst) {
        return;
    }
    if LATEST_GENERATIONS
        .lock()
        .ok()
        .and_then(|latest| latest.get(session_id).copied())
        != Some(generation)
    {
        return;
    }
    let retired = {
        let mut sessions = match SESSIONS.lock() {
            Ok(sessions) => sessions,
            Err(_) => return,
        };
        match sessions.get(session_id) {
            Some(session) if session.generation == generation => {
                let session = sessions.remove(session_id).unwrap();
                Some(session.handle)
            }
            _ => None,
        }
    };
    let Some(handle) = retired else {
        return;
    };
    tokio::spawn(async move {
        let _ = timeout(
            DISCONNECT_TIMEOUT,
            handle.disconnect(Disconnect::ByApplication, "", "English"),
        )
        .await;
    });
    // 会话结束就丢掉它的监控历史，否则每次重连都会留一条永不释放的记录
    crate::monitor::forget(session_id);
    // 进程监控任务也一起停掉，避免旧代次的轮询在新连接上误报
    crate::process_watch::cancel_generation(session_id, generation);
    sink.closed(session_id, generation);
    sink.status(session_id, generation, "closed", None);
}

/// 握手超时预算：等待用户确认主机指纹的时间不计入 20 秒握手超时，
/// 否则用户认真核对指纹超过 20 秒就会被判「连接超时」。
struct HandshakeBudget {
    started: std::time::Instant,
    paused_ms: AtomicU64,
    pause_started_ms: AtomicU64,
}

struct PauseGuard<'a> {
    budget: &'a HandshakeBudget,
}

impl HandshakeBudget {
    fn new() -> Self {
        Self {
            started: std::time::Instant::now(),
            paused_ms: AtomicU64::new(0),
            pause_started_ms: AtomicU64::new(u64::MAX),
        }
    }

    fn now_ms(&self) -> u64 {
        self.started.elapsed().as_millis().min(u128::from(u64::MAX)) as u64
    }

    fn pause(&self) -> PauseGuard<'_> {
        self.pause_started_ms
            .store(self.now_ms(), Ordering::SeqCst);
        PauseGuard { budget: self }
    }

    fn active_elapsed(&self) -> Duration {
        let now = self.now_ms();
        let active = match self.pause_started_ms.load(Ordering::SeqCst) {
            u64::MAX => 0,
            started => now.saturating_sub(started),
        };
        let paused = self.paused_ms.load(Ordering::SeqCst).saturating_add(active);
        Duration::from_millis(now.saturating_sub(paused))
    }
}

impl Drop for PauseGuard<'_> {
    fn drop(&mut self) {
        let now = self.budget.now_ms();
        let ended = self
            .budget
            .pause_started_ms
            .swap(u64::MAX, Ordering::SeqCst);
        if ended != u64::MAX {
            self.budget
                .paused_ms
                .fetch_add(now.saturating_sub(ended), Ordering::SeqCst);
        }
    }
}

/// 带可暂停预算的超时等待：超过有效时长返回 None（宿主 future 被 drop）。
async fn await_handshake<F: Future>(
    budget: &HandshakeBudget,
    limit: Duration,
    future: F,
) -> Option<F::Output> {
    tokio::pin!(future);
    loop {
        let elapsed = budget.active_elapsed();
        if elapsed >= limit {
            return None;
        }
        let remaining = limit - elapsed;
        let slice = remaining.min(Duration::from_millis(200));
        tokio::select! {
            biased;
            out = &mut future => return Some(out),
            _ = tokio::time::sleep(slice) => {}
        }
    }
}

/// russh 客户端事件处理器。终端 channel 的读半部由独立任务持续排空，
/// 避免 russh 的有界接收队列塞满后堵住整个会话事件循环。
pub struct ClientHandler {
    sink: Sink,
    session_id: String,
    closed: Arc<AtomicBool>,
    routing: RoutingState,
    generation: u64,
    decoder: Arc<Mutex<Utf8Decoder>>,
    connect_cancelled: watch::Receiver<bool>,
    /// 校验 known_hosts 需要知道连的是哪台机器
    host: String,
    port: u16,
    /// 主机密钥校验不通过时的具体原因，connect() 失败后取出来给用户看
    reject: Arc<Mutex<Option<String>>>,
    /// 握手超时预算（等待用户确认指纹时可暂停计时）
    handshake_budget: Arc<HandshakeBudget>,
}

fn wildcard_host_matches(pattern: &str, host: &str) -> bool {
    let pattern = pattern.to_ascii_lowercase();
    let host = host.to_ascii_lowercase();
    let pattern = pattern.as_bytes();
    let host = host.as_bytes();
    let (mut p, mut h, mut star, mut mark) = (0, 0, None, 0);
    while h < host.len() {
        if p < pattern.len() && (pattern[p] == b'?' || pattern[p] == host[h]) {
            p += 1;
            h += 1;
        } else if p < pattern.len() && pattern[p] == b'*' {
            star = Some(p);
            p += 1;
            mark = h;
        } else if let Some(star) = star {
            p = star + 1;
            mark += 1;
            h = mark;
        } else {
            return false;
        }
    }
    while p < pattern.len() && pattern[p] == b'*' {
        p += 1;
    }
    p == pattern.len()
}

fn hashed_host_matches(value: &str, host: &str) -> bool {
    let parts: Vec<&str> = value.split('|').collect();
    if parts.len() != 4 || !parts[0].is_empty() || parts[1] != "1" {
        return false;
    }
    let (Ok(salt), Ok(expected)) = (B64.decode(parts[2]), B64.decode(parts[3])) else {
        return false;
    };
    let mut mac = Hmac::<Sha1>::new_from_slice(&salt).expect("HMAC accepts any salt length");
    mac.update(host.to_ascii_lowercase().as_bytes());
    mac.finalize().into_bytes().as_slice() == expected
}

fn host_field_matches(field: &str, host: &str) -> bool {
    let mut positive = false;
    let mut negated = false;
    for alias in field.split(',') {
        if let Some(pattern) = alias.strip_prefix('!') {
            if wildcard_host_matches(pattern, host) {
                negated = true;
            }
        } else if hashed_host_matches(alias, host) || wildcard_host_matches(alias, host) {
            positive = true;
        }
    }
    !negated && positive
}

fn revoked_key_matches(host: &str, port: u16, pk: &PublicKey, path: &std::path::Path) -> bool {
    let content = std::fs::read_to_string(path).unwrap_or_default();
    let target = if port == 22 {
        host.to_string()
    } else {
        format!("[{host}]:{port}")
    };
    for line in content.lines() {
        let fields: Vec<&str> = line.split_whitespace().collect();
        if fields.first() != Some(&"@revoked") || fields.len() < 4 {
            continue;
        }
        if !host_field_matches(fields[1], &target) {
            continue;
        }
        if let Ok(revoked) = russh::keys::parse_public_key_base64(fields[3])
            && revoked == *pk
        {
            return true;
        }
    }
    false
}

/// 定位用户自己的 known_hosts（与系统 OpenSSH 共用同一份文件）
fn known_hosts_file() -> Result<PathBuf> {
    if let Some(path) = KNOWN_HOSTS_OVERRIDE.get() {
        return Ok(path.clone());
    }
    let home =
        dirs::home_dir().ok_or_else(|| anyhow!("找不到用户目录，无法定位 ~/.ssh/known_hosts"))?;
    Ok(home.join(".ssh").join("known_hosts"))
}

/// 删除目标主机**当前算法**的旧记录；明文逗号别名行只移除目标别名，避免误删同机其它名字。
/// hashed 行无法安全拆分别名，只能整行移除。返回移除的别名/记录数。
fn forget_known_hosts(host: &str, port: u16, pk: &PublicKey) -> Result<usize> {
    forget_known_hosts_path(host, port, pk, &known_hosts_file()?)
}

fn forget_known_hosts_path(
    host: &str,
    port: u16,
    pk: &PublicKey,
    path: &std::path::Path,
) -> Result<usize> {
    if !path.exists() {
        return Ok(0);
    }
    let recorded = known_host_keys_path(host, port, path)?;
    let targets: std::collections::HashSet<usize> = recorded
        .iter()
        .filter(|(_, old)| old.algorithm() == pk.algorithm())
        .map(|(line, _)| *line)
        .collect();
    if targets.is_empty() {
        return Ok(0);
    }

    let content =
        std::fs::read_to_string(path).with_context(|| format!("读取 {} 失败", path.display()))?;
    let mut kept = String::with_capacity(content.len());
    let mut no = 0usize;
    let mut removed = 0usize;
    let target = if port == 22 {
        host.to_string()
    } else {
        format!("[{host}]:{port}")
    };
    for line in content.split_inclusive('\n') {
        if !line.starts_with('#') {
            no += 1;
            if targets.contains(&no) {
                let trimmed = line.trim_end_matches(['\r', '\n']);
                let ending = &line[trimmed.len()..];
                if trimmed.starts_with('|') {
                    removed += 1;
                    continue;
                }
                let mut fields = trimmed.split_whitespace();
                let first = fields.next().unwrap_or("");
                let (marker, host_field) = if first.starts_with('@') {
                    (format!("{first} "), fields.next().unwrap_or(""))
                } else {
                    (String::new(), first)
                };
                let rest: Vec<&str> = fields.collect();
                let aliases: Vec<&str> = host_field
                    .split(',')
                    .filter(|alias| !alias.eq_ignore_ascii_case(&target))
                    .collect();
                removed += host_field.split(',').count().saturating_sub(aliases.len());
                if aliases.is_empty() {
                    continue;
                }
                kept.push_str(&marker);
                kept.push_str(&aliases.join(","));
                if !rest.is_empty() {
                    kept.push(' ');
                    kept.push_str(&rest.join(" "));
                }
                kept.push_str(ending);
                continue;
            }
        }
        kept.push_str(line);
    }

    let tmp = path.with_extension("mssh-tmp");
    std::fs::write(&tmp, kept).with_context(|| format!("写入 {} 失败", tmp.display()))?;
    std::fs::rename(&tmp, path).with_context(|| format!("替换 {} 失败", path.display()))?;
    Ok(removed)
}

impl ClientHandler {
    fn is_active(&self) -> bool {
        if self.closed.load(Ordering::SeqCst) || *self.connect_cancelled.borrow() {
            return false;
        }
        SESSIONS
            .lock()
            .map(|sessions| match sessions.get(&self.session_id) {
                Some(session) => session.generation == self.generation,
                None => true,
            })
            .unwrap_or(false)
    }

    fn push(&self, data: &[u8]) {
        if !self.is_active() {
            return;
        }
        let text = self
            .decoder
            .lock()
            .map(|mut decoder| decoder.decode(data))
            .unwrap_or_default();
        self.sink.data(&self.session_id, self.generation, &text);
    }
}

impl Handler for ClientHandler {
    type Error = russh::Error;

    /// 主机密钥校验（首次连接必须由用户确认指纹）。
    ///
    /// 之前这里无条件 `Ok(true)`，等于完全不校验 host key，任何中间人都能
    /// 劫持会话、读取密码、篡改下发命令。现在改为：
    /// - 未知主机 + 用户未确认 → 中止握手，把指纹回传前端弹确认框（不再静默信任）
    /// - 未知主机 + 用户已确认 → 记入 ~/.ssh/known_hosts（与系统 ssh 共用）并放行
    /// - 已知主机且一致 → 放行
    /// - 已知主机但变了 → 拒绝握手，把新旧差异信息交给 connect() 报给用户
    async fn check_server_key(
        &mut self,
        server_public_key: &PublicKeyOrCertificate,
    ) -> std::result::Result<bool, Self::Error> {
        let pk = server_public_key.public_key();
        let fingerprint = pk.fingerprint(HashAlg::Sha256).to_string();
        let target = format!("{}:{}", self.host, self.port);
        let known_hosts = known_hosts_file().map_err(|_| russh::keys::Error::NoHomeDir)?;

        // 读 known_hosts 与判断都在锁内完成；等待用户确认指纹期间不能一直占着锁，
        // 否则其它会话的主机密钥校验会全部被卡住。
        let (revoked, host_has_entries, check) = {
            let _guard = KNOWN_HOSTS_IO_LOCK.lock().await;
            if revoked_key_matches(&self.host, self.port, &pk, &known_hosts) {
                (true, false, Ok(false))
            } else {
                let host_has_entries = known_host_keys_path(&self.host, self.port, &known_hosts)
                    .map(|entries| !entries.is_empty())
                    .unwrap_or(false);
                let check = russh::keys::known_hosts::check_known_hosts_path(
                    &self.host,
                    self.port,
                    &pk,
                    &known_hosts,
                );
                (false, host_has_entries, check)
            }
        };

        if revoked {
            if let Ok(mut slot) = self.reject.lock() {
                *slot = Some(format!("主机密钥已被撤销: {target}（{fingerprint}）"));
            }
            self.closed.store(true, Ordering::SeqCst);
            return Ok(false);
        }

        match check {
            Ok(true) => Ok(true),
            Ok(false) => {
                let accepted = {
                    let _pause = self.handshake_budget.pause();
                    self.sink
                        .confirm_host_key(
                            &self.session_id,
                            &self.host,
                            self.port,
                            &fingerprint,
                            host_has_entries,
                        )
                        .await
                };
                if !accepted {
                    // 静默信任等于把首连交给中间人：中止握手，等用户核对指纹后再连
                    if let Ok(mut slot) = self.reject.lock() {
                        *slot = Some(if !self.sink.host_key_prompt_available() {
                            "主机指纹未确认；当前流程不显示确认对话框，未建立连接".to_string()
                        } else if host_has_entries {
                            "用户取消主机指纹变化确认；未建立连接".to_string()
                        } else {
                            "用户取消首次连接主机指纹确认；未建立连接".to_string()
                        });
                    }
                    // 先置位再返回 false：russh 随后触发的 disconnected 回调就不会再发
                    // 一次 closed，避免前端把它当成掉线并自动重连进死循环
                    self.closed.store(true, Ordering::SeqCst);
                    return Ok(false);
                }
                // 等待确认期间可能已有其它会话更新过 known_hosts，写回前重新拿锁并复查
                let _guard = KNOWN_HOSTS_IO_LOCK.lock().await;
                if matches!(
                    russh::keys::known_hosts::check_known_hosts_path(
                        &self.host,
                        self.port,
                        &pk,
                        &known_hosts,
                    ),
                    Ok(true)
                ) {
                    return Ok(true);
                }
                match russh::keys::known_hosts::learn_known_hosts_path(
                    &self.host,
                    self.port,
                    &pk,
                    &known_hosts,
                ) {
                    Ok(()) => self.sink.status(
                        &self.session_id,
                        self.generation,
                        "connecting",
                        Some(if host_has_entries {
                            format!("已按用户确认添加 {target} 的新算法主机指纹 {fingerprint}")
                        } else {
                            format!("首次连接 {target}，已记录主机指纹 {fingerprint}")
                        }),
                    ),
                    Err(err) => self.sink.status(
                        &self.session_id,
                        self.generation,
                        "connecting",
                        Some(format!(
                            "{} {target}，主机指纹 {fingerprint}（写入 known_hosts 失败: {err}）",
                            if host_has_entries {
                                "已确认新算法"
                            } else {
                                "首次连接"
                            }
                        )),
                    ),
                }
                Ok(true)
            }
            Err(err) => {
                // 只有 KeyChanged（同算法、不同公钥）才可能被用户"确认替换"；
                // 其它解析错误说明 known_hosts 本身有问题，不该让用户点一下就绕过。
                if !matches!(&err, russh::keys::Error::KeyChanged { .. }) {
                    let message = format!("主机密钥校验失败：{target} — {err}");
                    if let Ok(mut slot) = self.reject.lock() {
                        *slot = Some(message);
                    }
                    return Ok(false);
                }

                let accepted = {
                    let _pause = self.handshake_budget.pause();
                    self.sink
                        .confirm_host_key(
                            &self.session_id,
                            &self.host,
                            self.port,
                            &fingerprint,
                            true,
                        )
                        .await
                };
                if accepted {
                    // 用户在看到新旧指纹、读完警告后明确确认过：替换旧记录再放行。
                    // 注意顺序是先删后写，否则 learn 会把新指纹追加成第二行，
                    // 下次连接时旧行仍会命中并再次报 KeyChanged。
                    let _guard = KNOWN_HOSTS_IO_LOCK.lock().await;
                    match forget_known_hosts(&self.host, self.port, &pk).and_then(|_| {
                        russh::keys::known_hosts::learn_known_hosts_path(
                            &self.host,
                            self.port,
                            &pk,
                            &known_hosts,
                        )
                        .map_err(Into::into)
                    }) {
                        Ok(()) => {
                            self.sink.status(
                                &self.session_id,
                                self.generation,
                                "connecting",
                                Some(format!(
                                    "已按用户确认替换 {target} 的主机指纹为 {fingerprint}"
                                )),
                            );
                            return Ok(true);
                        }
                        Err(e) => {
                            let message = format!(
                                "主机密钥校验失败：{target} 的密钥已变化，且更新 ~/.ssh/known_hosts 失败：{e}\n\
                                 旧记录可能已删除。请把下面这枚新指纹手动写入 ~/.ssh/known_hosts 后重连：{fingerprint}"
                            );
                            if let Ok(mut slot) = self.reject.lock() {
                                *slot = Some(message);
                            }
                            return Ok(false);
                        }
                    }
                }

                // 未确认：中止握手，把新指纹交给前端弹高危确认框。
                // 这里不放行也不自动改写 known_hosts——那正是中间人最想要的结果。
                if let Ok(mut slot) = self.reject.lock() {
                    *slot = Some("用户取消主机指纹变化确认；未建立连接".to_string());
                }
                self.closed.store(true, Ordering::SeqCst);
                Ok(false)
            }
        }
    }

    async fn data(
        &mut self,
        channel: ChannelId,
        data: &[u8],
        _session: &mut ClientSession,
    ) -> std::result::Result<(), Self::Error> {
        // 只把 shell 通道的输出推给 xterm；SFTP/exec 子通道由各自读取方消费
        if self.routing.is_terminal(channel) {
            self.push(data);
        }
        Ok(())
    }

    /// stderr 也并到终端输出（如 sshd 的提示信息），同样只限 shell 通道
    async fn extended_data(
        &mut self,
        channel: ChannelId,
        _ext: u32,
        data: &[u8],
        _session: &mut ClientSession,
    ) -> std::result::Result<(), Self::Error> {
        if self.routing.is_terminal(channel) {
            self.push(data);
        }
        Ok(())
    }

    async fn channel_eof(
        &mut self,
        channel: ChannelId,
        _session: &mut ClientSession,
    ) -> std::result::Result<(), Self::Error> {
        if self.routing.is_terminal_only_channel(channel) {
            mark_closed(&self.sink, &self.session_id, self.generation, &self.closed);
        }
        Ok(())
    }

    async fn channel_close(
        &mut self,
        channel: ChannelId,
        _session: &mut ClientSession,
    ) -> std::result::Result<(), Self::Error> {
        // SFTP/exec 子通道关闭是正常现象，不能当成整个 SSH 会话断开
        if self.routing.is_terminal_only_channel(channel) {
            mark_closed(&self.sink, &self.session_id, self.generation, &self.closed);
        }
        Ok(())
    }

    async fn disconnected(
        &mut self,
        _reason: russh::client::DisconnectReason<Self::Error>,
    ) -> std::result::Result<(), Self::Error> {
        mark_closed(&self.sink, &self.session_id, self.generation, &self.closed);
        Ok(())
    }
}

/// 逐个尝试 agent 里的公钥。AgentClient 实现了 russh::Signer，
/// 签名请求会转给 agent，私钥永远不会进入本进程。
async fn try_agent<S>(
    handle: &mut SessionHandle,
    user: &str,
    agent: &mut AgentClient<S>,
) -> Result<bool>
where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + Send,
    AgentClient<S>: russh::Signer,
{
    let identities = agent
        .request_identities()
        .await
        .map_err(|e| anyhow!("读取 agent 密钥失败: {}", e))?;
    for identity in identities {
        let key = match identity {
            AgentIdentity::PublicKey { key, .. } => key,
            AgentIdentity::Certificate { .. } => continue,
        };
        if let Ok(result) = handle
            .authenticate_publickey_with(user, key, None, agent)
            .await
            && result.success()
        {
            return Ok(true);
        }
    }
    Ok(false)
}

/// 按前端 authMethod 做认证。前端 demo 覆盖了四种方式。
async fn authenticate(handle: &mut SessionHandle, config: &SessionConfig) -> Result<()> {
    let user = config.username.clone();
    let success = match config.auth_method.as_str() {
        "password" => {
            // 密码只存在于内存：前端保存连接时把密码交给 secrets 模块加密，
            // 连接前再取回并随 config 传进来，因此这里拿不到就是真的没有。
            // Zeroizing<String> 的 Deref 得到 &String；russh 认证接口要 Into<String>，
            // 这里显式取 &str 交给它（russh 内部副本我们控制不到，但进程内的副本全程 Zeroizing）。
            let password = config.password.clone().unwrap_or_default();
            if password.is_empty() {
                bail!("该连接没有可用密码：请编辑这个连接重新输入密码");
            }
            handle
                .authenticate_password(&user, password.as_str())
                .await?
        }
        "privateKey" => {
            let raw = config.private_key_path.as_deref().unwrap_or("");
            if raw.trim().is_empty() {
                bail!("未配置私钥路径");
            }
            let path = expand_tilde(raw);
            let passphrase = config
                .key_passphrase
                .as_deref()
                .map(|value| value.as_str())
                .filter(|value| !value.is_empty());
            let key = load_secret_key(&path, passphrase).with_context(|| {
                if passphrase.is_some() {
                    format!(
                        "读取私钥失败: {}（私钥口令错误，或私钥格式不受支持）",
                        path.display()
                    )
                } else {
                    format!(
                        "读取私钥失败: {}（若私钥已加密，请在连接里填写私钥口令）",
                        path.display()
                    )
                }
            })?;
            // RSA key 需要告诉服务端支持哪种签名 hash
            let hash = handle.best_supported_rsa_hash().await?.flatten();
            handle
                .authenticate_publickey(&user, PrivateKeyWithHashAlg::new(Arc::new(key), hash))
                .await?
        }
        "agent" => {
            #[cfg(unix)]
            {
                if let Ok(mut agent) = AgentClient::connect_env().await {
                    if try_agent(handle, &user, &mut agent).await? {
                        return Ok(());
                    }
                }
            }
            #[cfg(windows)]
            {
                // Windows OpenSSH Agent 的命名管道
                if let Ok(mut agent) =
                    AgentClient::connect_named_pipe(r"\\.\pipe\openssh-ssh-agent").await
                    && try_agent(handle, &user, &mut agent).await?
                {
                    return Ok(());
                }
                // PuTTY Pageant 兜底
                if let Ok(mut agent) = AgentClient::connect_pageant().await
                    && try_agent(handle, &user, &mut agent).await?
                {
                    return Ok(());
                }
            }
            bail!("未找到可用的 SSH agent，或 agent 中没有匹配的密钥");
        }
        _ => handle.authenticate_none(&user).await?,
    };
    if !success.success() {
        bail!("认证失败（用户 {}），请检查密码或密钥", user);
    }
    Ok(())
}

/// 启动 POSIX 交互 shell 时注入一个只读的 PWD 上报钩子。
///
/// 提示符由用户配置决定，不能靠正则猜目录。这里在 bash/zsh/fish 的每次
/// prompt 前发送私有 OSC 6973；前端只接受服务端 shell 自己报告的路径。
const POSIX_SHELL_BOOTSTRAP: &str = r#"shell=${SHELL:-/bin/sh}
name=${shell##*/}
case "$name" in
bash)
  exec "$shell" --rcfile /dev/fd/3 -i 3<<'__MSSH_BASH__' </dev/tty
if [ -f "$HOME/.bashrc" ]; then . "$HOME/.bashrc"; fi
__mssh_report_cwd() {
  case "$PWD" in *$'\a'*|*$'\e'*|*$'\r'*|*$'\n'*) return ;; esac
  printf '\033]6973;MSSH_CWD;%s\007' "$PWD"
}
case "$(declare -p PROMPT_COMMAND 2>/dev/null)" in
  "declare -a"*) PROMPT_COMMAND=(__mssh_report_cwd "${PROMPT_COMMAND[@]}") ;;
  *) PROMPT_COMMAND="__mssh_report_cwd${PROMPT_COMMAND:+;$PROMPT_COMMAND}" ;;
esac
__MSSH_BASH__
  ;;
zsh)
  tmp=$(mktemp -d "${TMPDIR:-/tmp}/mssh-zsh.XXXXXX") || exec "$shell" -i </dev/tty
  export MSSH_ZSH_TMP="$tmp"
  export MSSH_ORIG_ZDOTDIR="${ZDOTDIR:-$HOME}"
  cat > "$tmp/.zshrc" <<'__MSSH_ZSH__'
export ZDOTDIR="$MSSH_ORIG_ZDOTDIR"
if [ -r "$ZDOTDIR/.zshrc" ]; then . "$ZDOTDIR/.zshrc"; fi
__mssh_report_cwd() {
  case "$PWD" in *$'\a'*|*$'\e'*|*$'\r'*|*$'\n'*) return ;; esac
  printf '\033]6973;MSSH_CWD;%s\007' "$PWD"
}
__mssh_cleanup() {
  rm -f "$MSSH_ZSH_TMP/.zshrc"
  rmdir "$MSSH_ZSH_TMP" 2>/dev/null
  precmd_functions=(${precmd_functions:#__mssh_cleanup})
  unfunction __mssh_cleanup 2>/dev/null
}
typeset -ga precmd_functions
precmd_functions+=(__mssh_report_cwd __mssh_cleanup)
__MSSH_ZSH__
  ZDOTDIR="$tmp" exec "$shell" -i </dev/tty
  ;;
fish)
  exec "$shell" -i --init-command='functions -q fish_prompt; and functions -c fish_prompt __mssh_orig_prompt; function fish_prompt; printf "\033]6973;MSSH_CWD;%s\007" "$PWD"; if functions -q __mssh_orig_prompt; __mssh_orig_prompt; end; end' </dev/tty
  ;;
*)
  exec "$shell" -i </dev/tty
  ;;
esac
"#;

fn bootstrap_command() -> String {
    format!(
        "printf %s '{}' | base64 -d | /bin/sh",
        B64.encode(POSIX_SHELL_BOOTSTRAP)
    )
}

/// 先用一次性 exec 通道确认服务器支持 POSIX sh 与 base64；Windows 或受限
/// 服务器不满足时保持普通 shell，连接不会因为注入失败而中断。
async fn supports_posix_bootstrap(handle: &mut SessionHandle) -> bool {
    let Ok(mut channel) = handle.channel_open_session().await else {
        return false;
    };
    if channel
        .exec(
            true,
            "command -v base64 >/dev/null 2>&1 && test -d /dev/fd && printf MSSH_POSIX_BOOTSTRAP",
        )
        .await
        .is_err()
    {
        return false;
    }
    timeout(CHANNEL_OP_TIMEOUT, async {
        let mut output = Vec::new();
        loop {
            match channel.wait().await {
                Some(russh::ChannelMsg::Data { data }) => {
                    output.extend_from_slice(&data);
                    if output
                        .windows(b"MSSH_POSIX_BOOTSTRAP".len())
                        .any(|part| part == b"MSSH_POSIX_BOOTSTRAP")
                    {
                        return true;
                    }
                }
                Some(russh::ChannelMsg::ExitStatus { .. })
                | Some(russh::ChannelMsg::Failure)
                | Some(russh::ChannelMsg::Close)
                | None => return false,
                Some(_) => {}
            }
        }
    })
    .await
    .unwrap_or(false)
}

/// `ssh_connect`：始终返回 Ok，失败通过 status(error) 告诉前端，
/// 避免前端 `void driver.connect()` 产生未处理的 Promise rejection。
pub async fn connect(sink: Sink, mut config: SessionConfig) -> Result<()> {
    let session_id = config.id.clone();
    if session_id.len() > 256 {
        bail!("会话 id 过长");
    }
    let host = config.host.clone();
    let port = config.port;
    let username = config.username.clone();
    let auth_method = config.auth_method.clone();
    // SSH 连接前 config.secret_id 指向持久化连接 id；认证结束后它会被清掉，
    // 这里先保存下来，供同一主机上的 FTP/FTPS 文件面板安全复用凭据。
    let secret_id = config
        .secret_id
        .clone()
        .unwrap_or_else(|| session_id.clone());
    let generation = if config.client_generation == 0 {
        NEXT_GENERATION.fetch_add(1, Ordering::SeqCst)
    } else {
        config.client_generation
    };
    let (cancel_tx, cancel_rx) = watch::channel(false);
    let old_handle = {
        let _lifecycle = LIFECYCLE_LOCK
            .lock()
            .map_err(|_| anyhow!("会话生命周期锁已损坏"))?;
        let mut latest = LATEST_GENERATIONS
            .lock()
            .map_err(|_| anyhow!("代次表已损坏"))?;
        if generation < *latest.get(&session_id).unwrap_or(&0) {
            return Ok(());
        }
        let cancelled_generation = DISCONNECTED_GENERATIONS
            .lock()
            .map_err(|_| anyhow!("取消代次表已损坏"))?
            .get(&session_id)
            .copied()
            .unwrap_or(0);
        if generation <= cancelled_generation {
            return Ok(());
        }
        if let Ok(mut disconnected) = DISCONNECTED_GENERATIONS.lock()
            && generation > cancelled_generation
        {
            disconnected.remove(&session_id);
        }
        if latest.len() >= 4096 {
            let stale = {
                let sessions = SESSIONS.lock().map_err(|_| anyhow!("会话表已损坏"))?;
                latest
                    .keys()
                    .find(|id| !sessions.contains_key(*id))
                    .cloned()
            };
            let Some(stale) = stale else {
                bail!("会话数量已达上限")
            };
            latest.remove(&stale);
        }
        latest.insert(session_id.clone(), generation);
        if let Some((_, old_cancel)) = PENDING_CONNECTIONS
            .lock()
            .map_err(|_| anyhow!("连接表已损坏"))?
            .remove(&session_id)
        {
            let _ = old_cancel.send(true);
        }

        {
            let mut sessions = SESSIONS.lock().map_err(|_| anyhow!("会话表已损坏"))?;
            let old = sessions.remove(&session_id).map(|old| {
                old.closed.store(true, Ordering::SeqCst);
                old.handle
            });
            drop(sessions);
            PENDING_CONNECTIONS
                .lock()
                .map_err(|_| anyhow!("连接表已损坏"))?
                .insert(session_id.clone(), (generation, cancel_tx.clone()));
            old
        }
    };
    sink.status(&session_id, generation, "connecting", None);
    if let Some(handle) = old_handle {
        tokio::spawn(async move {
            let _ = timeout(
                DISCONNECT_TIMEOUT,
                handle.disconnect(Disconnect::ByApplication, "", "English"),
            )
            .await;
        });
    }

    let closed = Arc::new(AtomicBool::new(false));
    let routing = RoutingState::default();
    let reject: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));
    let handshake_budget = Arc::new(HandshakeBudget::new());
    let handler = ClientHandler {
        sink: sink.clone(),
        session_id: session_id.clone(),
        closed: closed.clone(),
        routing: routing.clone(),
        generation,
        decoder: Arc::new(Mutex::new(Utf8Decoder::default())),
        connect_cancelled: cancel_rx.clone(),
        host: config.host.clone(),
        port: config.port,
        reject: reject.clone(),
        handshake_budget: handshake_budget.clone(),
    };
    // 禁用空闲超时并启用 keepalive，避免误杀长连接，同时及时发现半开连接。
    let client_config = Config {
        inactivity_timeout: None,
        keepalive_interval: Some(Duration::from_secs(20)),
        keepalive_max: 5,
        nodelay: true,
        ..Config::default()
    };

    let mut cancelled_rx = cancel_rx.clone();
    let connect_result = await_handshake(&handshake_budget, CONNECT_TIMEOUT, async {
        tokio::select! {
            biased;
            _ = cancelled_rx.changed() => Ok::<bool, anyhow::Error>(false),
            work = async {
                let mut handle = client::connect(
                    Arc::new(client_config),
                    (config.host.as_str(), config.port),
                    handler,
                )
                .await
                .with_context(|| format!("无法连接 {}:{}", config.host, config.port))?;

                authenticate(&mut handle, &config).await?;

                // 认证完成后明文密码就不再需要了：置 None 会 drop 掉 Zeroizing。
                config.password = None;
                config.key_passphrase = None;
                config.secret_id = None;

                let posix_bootstrap = supports_posix_bootstrap(&mut handle).await;
                let mut channel = handle.channel_open_session().await?;
                routing.set_terminal(channel.id());
                channel
                    .request_pty(false, "xterm-256color", 80, 24, 0, 0, &[])
                    .await?;
                if posix_bootstrap {
                    channel.exec(true, bootstrap_command()).await?;
                } else {
                    channel.request_shell(true).await?;
                }

                // request_shell 只是把请求放入发送队列；必须等服务器确认后才报告 connected。
                timeout(CHANNEL_OP_TIMEOUT, async {
                    loop {
                        match channel.wait().await {
                            Some(russh::ChannelMsg::Success) => return Ok::<(), anyhow::Error>(()),
                            Some(russh::ChannelMsg::Failure) => bail!("服务器拒绝 shell 请求"),
                            Some(russh::ChannelMsg::Close) | None => bail!("服务器关闭了 shell 通道"),
                            Some(_) => {}
                        }
                    }
                })
                .await
                .context("等待服务器确认 shell 超时")??;

                if *cancel_rx.borrow() || closed.load(Ordering::SeqCst) {
                    return Ok(false);
                }

                // russh 会先把每个数据包放进 channel 的有界 receiver，再调用 Handler。
                // 不排空这个 receiver，累计 100 条后就会堵住整个会话事件循环。
                let (mut reader, writer) = channel.split();
                tokio::spawn(async move {
                    while reader.wait().await.is_some() {}
                });

                let _lifecycle = LIFECYCLE_LOCK.lock().map_err(|_| anyhow!("会话生命周期锁已损坏"))?;
                if LATEST_GENERATIONS
                    .lock()
                    .map_err(|_| anyhow!("代次表已损坏"))?
                    .get(&config.id)
                    .copied()
                    != Some(generation)
                    || *cancel_rx.borrow()
                {
                    return Ok(false);
                }
                let mut sessions = SESSIONS.lock().map_err(|_| anyhow!("会话表已损坏"))?;
                if *cancel_rx.borrow() || closed.load(Ordering::SeqCst) {
                    return Ok(false);
                }
                sessions.insert(
                    config.id.clone(),
                    SshSession {
                        handle: Arc::new(handle),
                        channel: Arc::new(AsyncMutex::new(writer)),
                        closed: closed.clone(),
                        routing: routing.clone(),
                        generation,
                        sink: sink.clone(),
                        lock_scope: format!("{}|{}|{}", config.host.to_ascii_lowercase(), config.port, config.username),
                        host: host.clone(),
                        port,
                        username: username.clone(),
                        auth_method: auth_method.clone(),
                        secret_id: secret_id.clone(),
                    },
                );
                Ok::<bool, anyhow::Error>(true)
            } => work,
        }
    })
    .await;
    let result = match connect_result {
        Some(result) => result,
        None => Err(anyhow!(
            "连接 {}:{} 超时（{} 秒内未完成 SSH 握手、认证或 shell 启动）",
            host,
            port,
            CONNECT_TIMEOUT.as_secs()
        )),
    };

    let _lifecycle = LIFECYCLE_LOCK
        .lock()
        .map_err(|_| anyhow!("会话生命周期锁已损坏"))?;
    if let Ok(mut pending) = PENDING_CONNECTIONS.lock()
        && pending
            .get(&session_id)
            .is_some_and(|(id, _)| *id == generation)
    {
        pending.remove(&session_id);
    }

    if *cancel_rx.borrow() {
        return Ok(());
    }
    if closed.load(Ordering::SeqCst) && result.as_ref().ok() == Some(&false) {
        sink.status(
            &session_id,
            generation,
            "error",
            Some("服务器在 shell 启动完成前关闭了连接".into()),
        );
        sink.closed(&session_id, generation);
        return Ok(());
    }
    if let Err(err) = result {
        // 主机密钥校验失败时，russh 只会给一句笼统的错误，
        // 真正的差异说明放在 reject 里，优先用它
        let message = reject
            .lock()
            .ok()
            .and_then(|m| m.clone())
            .unwrap_or_else(|| format!("{err:#}"));
        sink.status(&session_id, generation, "error", Some(message));
        closed.store(true, Ordering::SeqCst);
    } else if result.unwrap_or(false) && !closed.load(Ordering::SeqCst) {
        // 与 disconnect 的取消/移除顺序串行化，避免先发 closed 再发 connected。
        if let Ok(sessions) = SESSIONS.lock()
            && !*cancel_rx.borrow()
            && sessions
                .get(&session_id)
                .is_some_and(|s| s.generation == generation)
        {
            sink.status(&session_id, generation, "connected", None);
        }
    }
    Ok(())
}

/// 退出程序 / 关窗时主动断开所有会话。
///
/// 进程直接退出会把 TCP 连接硬生生掐断，服务器侧要等超时才能回收；
/// 这里对每条会话发标准的 SSH disconnect，让远端立刻释放。
/// 事件走 QuietSink——窗口都要关了，没必要再往前端推状态。
pub async fn disconnect_all() {
    let mut ids: Vec<String> = match SESSIONS.lock() {
        Ok(sessions) => sessions.keys().cloned().collect(),
        Err(_) => return,
    };
    if let Ok(pending) = PENDING_CONNECTIONS.lock() {
        ids.extend(pending.keys().cloned());
    }
    ids.sort();
    ids.dedup();
    if ids.is_empty() {
        return;
    }
    let sink: Arc<dyn EventSink> = Arc::new(QuietSink);
    let tasks: Vec<_> = ids
        .into_iter()
        .map(|id| {
            let sink = sink.clone();
            tokio::spawn(async move { disconnect(&sink, &id).await })
        })
        .collect();
    let _ = timeout(DISCONNECT_TIMEOUT + Duration::from_secs(1), async {
        for task in tasks {
            let _ = task.await;
        }
    })
    .await;
}

/// 测试连接专用的静默事件口：不往前端发任何事件
struct QuietSink;
impl EventSink for QuietSink {
    fn status(&self, _session_id: &str, _generation: u64, _status: &str, _message: Option<String>) {
    }
    fn data(&self, _session_id: &str, _generation: u64, _data: &str) {}
    fn closed(&self, _session_id: &str, _generation: u64) {}
}

/// 真实测试连接：完成 TCP + SSH 握手 + 主机密钥校验 + 认证后立即断开。
/// 不写入会话表、不占用终端通道，因此不会影响正常连接。
/// 成功返回可读提示（含端口/认证方式），失败返回具体原因。
pub async fn test_connection(sink: Arc<dyn EventSink>, config: &SessionConfig) -> Result<String> {
    let (_, connect_cancelled) = watch::channel(false);
    let closed = Arc::new(AtomicBool::new(false));
    let routing = RoutingState::default();
    let reject: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));
    let handshake_budget = Arc::new(HandshakeBudget::new());
    let handler = ClientHandler {
        sink: sink.clone(),
        session_id: config.id.clone(),
        closed: closed.clone(),
        routing: routing.clone(),
        generation: NEXT_GENERATION.fetch_add(1, Ordering::SeqCst),
        decoder: Arc::new(Mutex::new(Utf8Decoder::default())),
        connect_cancelled,
        host: config.host.clone(),
        port: config.port,
        reject: reject.clone(),
        handshake_budget: handshake_budget.clone(),
    };
    let client_config = Config {
        inactivity_timeout: None,
        nodelay: true,
        ..Config::default()
    };

    let result = await_handshake(&handshake_budget, CONNECT_TIMEOUT, async {
        let mut handle = client::connect(
            Arc::new(client_config),
            (config.host.as_str(), config.port),
            handler,
        )
        .await
        .with_context(|| format!("无法连接 {}:{}", config.host, config.port))?;
        authenticate(&mut handle, config).await?;
        // 认证成功即断开（disconnect 失败无所谓，句柄 drop 会关闭底层连接）
        let _ = timeout(
            DISCONNECT_TIMEOUT,
            handle.disconnect(russh::Disconnect::ByApplication, "test ok", "en"),
        )
        .await;
        Ok::<(), anyhow::Error>(())
    })
    .await
    .ok_or_else(|| {
        anyhow!(
            "连接超时（{} 秒内未完成 SSH 握手或认证）",
            CONNECT_TIMEOUT.as_secs()
        )
    })?;

    match result {
        Ok(()) => Ok(format!(
            "连接成功：{}:{}（{} 认证通过）",
            config.host, config.port, config.auth_method
        )),
        Err(err) => {
            let message = reject
                .lock()
                .ok()
                .and_then(|m| m.clone())
                .unwrap_or_else(|| format!("{err:#}"));
            bail!(message)
        }
    }
}

pub async fn write(session_id: &str, data: String) -> Result<()> {
    write_generation(session_id, 0, data).await
}

pub async fn write_generation(
    session_id: &str,
    expected_generation: u64,
    data: String,
) -> Result<()> {
    // 之前会话不存在时静默返回 Ok，导致服务器重启/链路被判定断开后，
    // 前端界面看着还"连着"，打字全部石沉大海、没有提示也不会重连。
    // 现在明确报错，让前端能感知写入失败并触发自动重连。
    let (channel, closed, sink, generation) = {
        let sessions = SESSIONS.lock().map_err(|_| anyhow!("会话表已损坏"))?;
        let session = sessions
            .get(session_id)
            .ok_or_else(|| anyhow!("会话不存在或已断开"))?;
        (
            session.channel.clone(),
            session.closed.clone(),
            session.sink.clone(),
            session.generation,
        )
    };
    if expected_generation != 0 && expected_generation != generation {
        bail!("写入来自已过期的会话代次");
    }
    if closed.load(Ordering::SeqCst) {
        bail!("会话已断开");
    }
    let channel = match timeout(CHANNEL_OP_TIMEOUT, channel.lock()).await {
        Ok(channel) => channel,
        Err(_) => {
            mark_closed(&sink, session_id, generation, &closed);
            bail!("终端写入队列超时，连接已断开");
        }
    };
    if closed.load(Ordering::SeqCst) {
        bail!("会话已断开");
    }
    match timeout(CHANNEL_OP_TIMEOUT, channel.data_bytes(Bytes::from(data))).await {
        Ok(Ok(())) => Ok(()),
        Ok(Err(err)) => {
            mark_closed(&sink, session_id, generation, &closed);
            Err(err).context("终端写入失败")
        }
        Err(_) => {
            mark_closed(&sink, session_id, generation, &closed);
            bail!("终端写入超时，连接已断开");
        }
    }
}

pub async fn resize(session_id: &str, cols: u32, rows: u32) -> Result<()> {
    resize_generation(session_id, 0, cols, rows).await
}

pub async fn resize_generation(
    session_id: &str,
    expected_generation: u64,
    cols: u32,
    rows: u32,
) -> Result<()> {
    let session = {
        let sessions = SESSIONS.lock().map_err(|_| anyhow!("会话表已损坏"))?;
        sessions.get(session_id).map(|s| {
            (
                s.channel.clone(),
                s.closed.clone(),
                s.sink.clone(),
                s.generation,
            )
        })
    };
    let Some((channel, closed, sink, generation)) = session else {
        return Ok(());
    };
    if expected_generation != 0 && expected_generation != generation {
        bail!("缩放来自已过期的会话代次");
    }
    let channel = match timeout(CHANNEL_OP_TIMEOUT, channel.lock()).await {
        Ok(channel) => channel,
        Err(_) => {
            mark_closed(&sink, session_id, generation, &closed);
            bail!("终端缩放队列超时，连接已断开");
        }
    };
    match timeout(CHANNEL_OP_TIMEOUT, channel.window_change(cols, rows, 0, 0)).await {
        Ok(Ok(())) => Ok(()),
        Ok(Err(err)) => {
            mark_closed(&sink, session_id, generation, &closed);
            Err(err).context("终端缩放失败")
        }
        Err(_) => {
            mark_closed(&sink, session_id, generation, &closed);
            bail!("终端缩放超时，连接已断开");
        }
    }
}

pub async fn disconnect(sink: &Sink, session_id: &str) -> Result<()> {
    disconnect_generation(sink, session_id, 0).await
}

pub async fn disconnect_generation(
    sink: &Sink,
    session_id: &str,
    expected_generation: u64,
) -> Result<()> {
    let session = {
        let _lifecycle = LIFECYCLE_LOCK
            .lock()
            .map_err(|_| anyhow!("会话生命周期锁已损坏"))?;
        if expected_generation != 0 {
            let latest = LATEST_GENERATIONS
                .lock()
                .map_err(|_| anyhow!("代次表已损坏"))?
                .get(session_id)
                .copied();
            if latest.is_none_or(|current| expected_generation >= current) {
                record_disconnect_generation(session_id, expected_generation)?;
            }
            let current = SESSIONS
                .lock()
                .map_err(|_| anyhow!("会话表已损坏"))?
                .get(session_id)
                .is_some_and(|s| s.generation == expected_generation);
            let pending = PENDING_CONNECTIONS
                .lock()
                .map_err(|_| anyhow!("连接表已损坏"))?
                .get(session_id)
                .is_some_and(|(generation, _)| *generation == expected_generation);
            if latest != Some(expected_generation) || (!current && !pending) {
                return Ok(());
            }
        }
        if let Ok(mut pending) = PENDING_CONNECTIONS.lock()
            && let Some((generation, cancel)) = pending.remove(session_id)
            && (expected_generation == 0 || generation == expected_generation)
        {
            let _ = cancel.send(true);
        }
        let mut sessions = SESSIONS.lock().map_err(|_| anyhow!("会话表已损坏"))?;
        sessions.remove(session_id)
    };
    let Some(session) = session else {
        return Ok(());
    };
    // 先置位再关通道：旧 Handler 回调不能重复发 closed，也不能影响新连接。
    session.closed.store(true, Ordering::SeqCst);
    let generation = session.generation;
    let channel = session.channel.clone();
    let handle = session.handle.clone();
    let close = async move {
        if let Ok(channel) = timeout(DISCONNECT_TIMEOUT, channel.lock()).await {
            let _ = timeout(DISCONNECT_TIMEOUT, channel.close()).await;
        }
    };
    let disconnect = async move {
        let _ = timeout(
            DISCONNECT_TIMEOUT,
            handle.disconnect(Disconnect::ByApplication, "", "English"),
        )
        .await;
    };
    let _ = tokio::join!(close, disconnect);
    crate::monitor::forget(session_id);
    crate::process_watch::cancel_generation(session_id, generation);
    sink.closed(session_id, generation);
    sink.status(session_id, generation, "closed", None);
    Ok(())
}

pub fn session_lock_scope(session_id: &str) -> Result<String> {
    let sessions = SESSIONS.lock().map_err(|_| anyhow!("会话表已损坏"))?;
    let session = sessions
        .get(session_id)
        .ok_or_else(|| anyhow!("会话不存在或已断开"))?;
    if session.closed.load(Ordering::SeqCst) {
        bail!("会话已断开: {}", session_id);
    }
    Ok(session.lock_scope.clone())
}

/// 供 SFTP/监控模块使用：取出会话 handle 与路由状态。
/// handle 用 Arc 共享，channel_open_session 只需 &self，可安全跨 await。
pub fn session_handle(session_id: &str) -> Result<(Arc<SessionHandle>, RoutingState)> {
    session_handle_generation(session_id, 0)
}

pub fn session_handle_generation(
    session_id: &str,
    expected_generation: u64,
) -> Result<(Arc<SessionHandle>, RoutingState)> {
    let sessions = SESSIONS.lock().map_err(|_| anyhow!("会话表已损坏"))?;
    let s = sessions
        .get(session_id)
        .ok_or_else(|| anyhow!("会话不存在或已断开: {}", session_id))?;
    if expected_generation != 0 && expected_generation != s.generation {
        bail!("操作来自已过期的会话代次");
    }
    if s.closed.load(Ordering::SeqCst) {
        bail!("会话已断开: {}", session_id);
    }
    Ok((s.handle.clone(), s.routing.clone()))
}

/// 只对当前存活的 SSH 会话返回连接身份，供后端自行派生 FTP/FTPS 目标，
/// 前端不能借此指定任意主机或用户名。
pub fn companion_identity(session_id: &str) -> Result<CompanionIdentity> {
    let sessions = SESSIONS.lock().map_err(|_| anyhow!("会话表已损坏"))?;
    let session = sessions
        .get(session_id)
        .ok_or_else(|| anyhow!("SSH 会话不存在或已断开"))?;
    if session.closed.load(Ordering::SeqCst) {
        bail!("SSH 会话已断开");
    }
    Ok(CompanionIdentity {
        host: session.host.clone(),
        port: session.port,
        username: session.username.clone(),
        auth_method: session.auth_method.clone(),
        secret_id: session.secret_id.clone(),
    })
}

/// 开一个子通道并登记到路由（数据不会污染终端）。
/// 调用方负责用完后 release_subchannel。
pub async fn open_subchannel(
    handle: &SessionHandle,
    routing: &RoutingState,
) -> Result<Channel<Msg>> {
    let channel = timeout(CHANNEL_OP_TIMEOUT, handle.channel_open_session())
        .await
        .map_err(|_| anyhow!("打开 SSH 子通道超时"))??;
    routing.reserve(channel.id());
    Ok(channel)
}

pub fn release_subchannel(routing: &RoutingState, id: ChannelId) {
    routing.release(id);
}

/// 重新导出路由状态别名，供其他模块引用
pub use RoutingState as ChannelRouting;

/// 在子通道上执行一条远程命令并收集完整输出（stdout+stderr），带超时。
/// 供资源采集使用；子通道数据不会进入终端。
pub async fn exec_capture(session_id: &str, command: &str) -> Result<String> {
    exec_capture_generation(session_id, 0, command).await
}

pub async fn exec_capture_generation(
    session_id: &str,
    expected_generation: u64,
    command: &str,
) -> Result<String> {
    use tokio::time::{Duration, timeout};

    const MAX_EXEC_BYTES: usize = 1024 * 1024;
    let (handle, routing) = session_handle_generation(session_id, expected_generation)?;
    let mut channel = open_subchannel(&handle, &routing).await?;
    let id = channel.id();
    let result = match timeout(Duration::from_secs(12), async {
        timeout(CHANNEL_OP_TIMEOUT, channel.exec(true, command))
            .await
            .map_err(|_| anyhow!("远程命令启动超时: {}", command))??;
        let mut buf = Vec::new();
        let mut succeeded = false;
        loop {
            let message = channel
                .wait()
                .await
                .ok_or_else(|| anyhow!("远程命令通道提前关闭"))?;
            match message {
                russh::ChannelMsg::Success => succeeded = true,
                russh::ChannelMsg::Failure => bail!("服务器拒绝执行远程命令: {}", command),
                russh::ChannelMsg::Data { data } => {
                    if buf.len() + data.len() > MAX_EXEC_BYTES {
                        bail!("远程命令输出超过上限 {} MB", MAX_EXEC_BYTES / 1048576);
                    }
                    buf.extend_from_slice(&data);
                }
                russh::ChannelMsg::ExitStatus { exit_status } => {
                    if exit_status != 0 {
                        bail!("远程命令退出码 {exit_status}: {}", command);
                    }
                }
                russh::ChannelMsg::Eof | russh::ChannelMsg::Close => {
                    if !succeeded {
                        bail!("远程命令未获服务器确认: {}", command);
                    }
                    break;
                }
                _ => {}
            }
        }
        Ok::<Vec<u8>, anyhow::Error>(buf)
    })
    .await
    {
        Ok(result) => result,
        Err(_) => Err(anyhow!("远程命令超时: {}", command)),
    };
    routing.release(id);
    let buf = result?;

    Ok(String::from_utf8_lossy(&buf).into_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 固定公钥，用来拼 known_hosts 记录
    const KEY: &str =
        "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIJdD7y3aLq454yWBdwLWbieU1ebz9/cu7/QEXn9OIeZJ";

    /// 与 KEY 同一枚公钥（算法相同、公钥相同），用来验证按算法过滤的分支
    fn key() -> PublicKey {
        russh::keys::parse_public_key_base64(
            "AAAAC3NzaC1lZDI1NTE5AAAAIJdD7y3aLq454yWBdwLWbieU1ebz9/cu7/QEXn9OIeZJ",
        )
        .expect("测试公钥应能解析")
    }

    fn temp_path(tag: &str) -> PathBuf {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let mut p = std::env::temp_dir();
        p.push(format!("mssh-kh-{}-{nanos}-{tag}", std::process::id()));
        p
    }

    /// 只删命中主机的那几行：注释行与其它主机必须原样保留，
    /// 否则用户点一次"信任新指纹"就会把系统 known_hosts 里别的机器一起清掉。
    #[test]
    fn forget_known_hosts_removes_only_target_lines() {
        let path = temp_path("plain");
        let content = format!(
            "# 注释行不该被动\n\
             example.com {KEY}\n\
             192.168.1.9 {KEY}\n\
             localhost,alias.example {KEY}\n"
        );
        std::fs::write(&path, &content).unwrap();

        assert_eq!(
            forget_known_hosts_path("localhost", 22, &key(), &path).unwrap(),
            1
        );
        let after = std::fs::read_to_string(&path).unwrap();
        assert!(after.contains("# 注释行不该被动"), "注释行被误删: {after}");
        assert!(
            after.contains("example.com"),
            "其它主机的记录被误删: {after}"
        );
        assert!(!after.contains("localhost"), "目标行没被删掉: {after}");
        assert!(
            after.contains("alias.example"),
            "同一行的其它别名必须保留: {after}"
        );

        // 没有记录时不应改动文件
        assert_eq!(
            forget_known_hosts_path("nope.example", 22, &key(), &path).unwrap(),
            0
        );

        // 非 22 端口用 [host]:port 形式匹配
        let p2 = temp_path("port");
        std::fs::write(&p2, format!("[myhost]:2222 {KEY}\nother.example {KEY}\n")).unwrap();
        assert_eq!(
            forget_known_hosts_path("myhost", 2222, &key(), &p2).unwrap(),
            1
        );
        let after2 = std::fs::read_to_string(&p2).unwrap();
        assert!(after2.contains("other.example"), "其它主机被误删: {after2}");
        assert!(!after2.contains("myhost"), "目标行没被删掉: {after2}");

        let _ = std::fs::remove_file(&path);
        let _ = std::fs::remove_file(&p2);
    }

    #[test]
    fn revoked_host_key_is_never_relearned() {
        let path = temp_path("revoked");
        std::fs::write(&path, format!("@revoked localhost {KEY}\n")).unwrap();
        assert!(revoked_key_matches("localhost", 22, &key(), &path));
        assert!(!revoked_key_matches("other.example", 22, &key(), &path));
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn revoked_host_patterns_and_hashes_are_scoped() {
        assert!(host_field_matches("*.example.com", "prod.example.com"));
        assert!(host_field_matches("*.EXAMPLE.COM", "PROD.EXAMPLE.COM"));
        assert!(!host_field_matches("!*.example.com", "prod.other.com"));
        assert!(!host_field_matches("*.example.com", "prod.other.com"));
        assert!(host_field_matches(
            "*.example.com,!dev.example.com",
            "prod.example.com"
        ));
        assert!(!host_field_matches(
            "*.example.com,!dev.example.com",
            "dev.example.com"
        ));
        let mut mac = Hmac::<Sha1>::new_from_slice(b"salt").unwrap();
        mac.update(b"other.example");
        let hash = B64.encode(mac.finalize().into_bytes());
        let field = format!("|1|{}|{}", B64.encode(b"salt"), hash);
        assert!(host_field_matches(&field, "other.example"));
        assert!(host_field_matches(&field, "OTHER.EXAMPLE"));
        assert!(!host_field_matches(&field, "localhost"));
    }

    #[test]
    fn utf8_decoder_preserves_characters_split_across_packets() {
        let mut decoder = Utf8Decoder::default();
        assert_eq!(decoder.decode(&"你".as_bytes()[..1]), "");
        assert_eq!(decoder.decode(&"你".as_bytes()[1..]), "你");
        assert_eq!(decoder.decode("好".as_bytes()), "好");
        assert_eq!(decoder.decode(&[0xf0, 0x9f]), "");
        assert_eq!(decoder.decode(&[0x98, 0x80]), "😀");
    }

    #[test]
    fn utf8_decoder_replaces_invalid_bytes_without_losing_tail() {
        let mut decoder = Utf8Decoder::default();
        assert_eq!(decoder.decode(&[b'a', 0xff, b'b']), "a\u{FFFD}b");
        assert_eq!(decoder.decode(&[0xf0, 0x9f]), "");
        assert_eq!(decoder.decode(&[0x98, 0x80]), "😀");
    }

    #[test]
    fn shell_integration_reclaims_terminal_stdin_and_reports_real_pwd() {
        let exec_lines: Vec<&str> = POSIX_SHELL_BOOTSTRAP
            .lines()
            .filter(|line| line.contains("exec \"$shell\""))
            .collect();
        assert_eq!(exec_lines.len(), 5);
        for line in exec_lines {
            assert!(
                line.trim_end().ends_with("</dev/tty"),
                "交互 shell 必须从终端而不是 bootstrap 管道读取输入: {line}"
            );
        }
        assert_eq!(POSIX_SHELL_BOOTSTRAP.matches("]6973;MSSH_CWD;").count(), 3);
        assert!(bootstrap_command().contains(&B64.encode(POSIX_SHELL_BOOTSTRAP)));
    }

    #[tokio::test]
    async fn handshake_budget_excludes_host_key_confirmation_wait() {
        let budget = HandshakeBudget::new();
        tokio::time::sleep(Duration::from_millis(40)).await;
        {
            let _pause = budget.pause();
            // 模拟用户阅读指纹：这段时间不该计入 20 秒握手超时
            tokio::time::sleep(Duration::from_millis(140)).await;
        }
        let elapsed = budget.active_elapsed();
        assert!(
            elapsed >= Duration::from_millis(30),
            "正常握手时间不应被抹掉: {elapsed:?}"
        );
        assert!(
            elapsed < Duration::from_millis(130),
            "等待用户确认指纹的时间被计入了握手超时: {elapsed:?}"
        );
    }
}
