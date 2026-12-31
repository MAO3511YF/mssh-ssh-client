//! 前端 drivers/tauri.ts 实际 invoke 的命令。
//! SSH 四命令参数名与前端一一对应：config / sessionId / data / cols / rows。
//! SFTP/监控命令为本次补齐的新接口。

use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter};

use crate::model::{
    ClosedPayload, DataPayload, DraftFile, FileContent, MonitorSnapshot, RemoteFileEntry,
    SessionConfig, StatusPayload,
};
use crate::ssh::EventSink;
use crate::{fs_local, ftp, local_terminal, monitor, sftp, ssh};

/// 面向用户的授权确认统一走应用内主题弹窗，不再使用系统 MessageBox。
struct PendingAppConfirm {
    sender: tokio::sync::oneshot::Sender<bool>,
}

static APP_CONFIRMS: LazyLock<Mutex<HashMap<String, PendingAppConfirm>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
const APP_CONFIRM_TIMEOUT: Duration = Duration::from_secs(180);

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct AppConfirmPayload {
    id: String,
    kind: String,
    title: String,
    message: String,
    detail: Option<String>,
    hint: Option<String>,
    tone: String,
    confirm_label: String,
    cancel_label: String,
}

#[derive(Clone, Serialize)]
struct AppConfirmDismissPayload {
    id: String,
}

fn next_app_confirm_id(kind: &str) -> String {
    static SEQ: AtomicU64 = AtomicU64::new(1);
    let seq = SEQ.fetch_add(1, Ordering::Relaxed);
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    format!("confirm-{kind}-{nanos:x}-{seq:x}")
}

/// 通知前端显示统一授权弹窗并异步等待选择；超时、连接取消或界面
/// 不可用时一律返回 false（失败关闭），不会静默同意敏感操作。
async fn ask_app_confirm(app: AppHandle, prompt: AppConfirmPayload) -> bool {
    let (sender, receiver) = tokio::sync::oneshot::channel::<bool>();
    match APP_CONFIRMS.lock() {
        Ok(mut prompts) => {
            prompts.insert(prompt.id.clone(), PendingAppConfirm { sender });
        }
        Err(_) => return false,
    }

    struct Cleanup {
        app: AppHandle,
        id: String,
    }
    impl Drop for Cleanup {
        fn drop(&mut self) {
            if let Ok(mut prompts) = APP_CONFIRMS.lock() {
                prompts.remove(&self.id);
            }
            let _ = self.app.emit(
                "app://confirm-dismiss",
                AppConfirmDismissPayload {
                    id: self.id.clone(),
                },
            );
        }
    }
    let _cleanup = Cleanup {
        app: app.clone(),
        id: prompt.id.clone(),
    };

    if app.emit("app://confirm-prompt", prompt).is_err() {
        return false;
    }
    match tokio::time::timeout(APP_CONFIRM_TIMEOUT, receiver).await {
        Ok(Ok(accept)) => accept,
        _ => false,
    }
}

/// 前端主题确认弹窗的「允许 / 取消」回传入口。
#[tauri::command]
pub fn app_confirm_respond(id: String, accept: bool) -> Result<(), String> {
    let pending = APP_CONFIRMS
        .lock()
        .map_err(|_| "授权确认队列已损坏".to_string())?
        .remove(&id);
    match pending {
        Some(pending) => {
            let _ = pending.sender.send(accept);
            Ok(())
        }
        None => Err("授权确认已失效（可能已超时或操作已取消）".to_string()),
    }
}

#[derive(Default, Serialize, Deserialize)]
struct CredentialApprovals {
    entries: HashSet<String>,
}

static CREDENTIAL_APPROVALS: LazyLock<Mutex<CredentialApprovals>> = LazyLock::new(|| {
    let path = dirs::config_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join("com.mssh.desktop")
        .join("key-approvals.dat");
    let approvals = std::fs::read_to_string(path)
        .ok()
        .and_then(|text| serde_json::from_str(&text).ok())
        .unwrap_or_default();
    Mutex::new(approvals)
});
static LOCAL_ACCESS_PROMPT_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
static DENIED_LOCAL_ACCESS: LazyLock<Mutex<HashSet<String>>> =
    LazyLock::new(|| Mutex::new(HashSet::new()));
/// 用户已在文件面板成功浏览过的本地目录。其直接子文件的上传读取 / 下载写入
/// 与点击文件选择器等价，不再逐文件弹原生授权框。重命名/删除仍保留确认。
static BROWSED_LOCAL_DIRS: LazyLock<Mutex<HashSet<String>>> =
    LazyLock::new(|| Mutex::new(HashSet::new()));

fn save_credential_approvals(approvals: &CredentialApprovals) -> Result<(), String> {
    let path = dirs::config_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join("com.mssh.desktop")
        .join("key-approvals.dat");
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let body = serde_json::to_vec(approvals).map_err(|e| e.to_string())?;
    std::fs::write(path, body).map_err(|e| e.to_string())
}

async fn ensure_credential_approval(
    app: &AppHandle,
    config: &SessionConfig,
) -> Result<Option<String>, String> {
    let is_private_key = config.auth_method.eq_ignore_ascii_case("key")
        || config.auth_method.eq_ignore_ascii_case("privateKey");
    let is_agent = config.auth_method.eq_ignore_ascii_case("agent");
    if !is_private_key && !is_agent {
        return Ok(None);
    }
    let credential = if is_private_key {
        let path = config
            .private_key_path
            .as_deref()
            .ok_or("私钥认证缺少私钥路径")?;
        let expanded = crate::ssh::expand_tilde(path);
        std::fs::canonicalize(&expanded)
            .unwrap_or(expanded)
            .to_string_lossy()
            .to_string()
    } else {
        "SSH agent".to_string()
    };
    let binding = format!(
        "{}|{}|{}|{}|{}",
        if is_private_key {
            "privateKey"
        } else {
            "agent"
        },
        config.host.to_ascii_lowercase(),
        config.port,
        config.username,
        credential
    );
    let approved = CREDENTIAL_APPROVALS
        .lock()
        .map_err(|_| "凭据授权表已损坏")?
        .entries
        .contains(&binding);
    if approved {
        return Ok(is_private_key.then_some(credential));
    }
    let accepted = ask_app_confirm(
        app.clone(),
        AppConfirmPayload {
            id: next_app_confirm_id("credential"),
            kind: "credential".into(),
            title: "SSH 凭据使用授权".into(),
            message: format!(
                "允许 MSSH 使用{}连接 {}@{}:{} 吗？",
                if is_private_key {
                    "此私钥"
                } else {
                    " SSH agent "
                },
                config.username,
                config.host,
                config.port,
            ),
            detail: Some(if is_private_key {
                credential.clone()
            } else {
                "SSH agent".to_string()
            }),
            hint: Some("此授权只对该主机、端口、用户和凭据生效。".into()),
            tone: "warning".into(),
            confirm_label: "允许使用".into(),
            cancel_label: "取消".into(),
        },
    )
    .await;
    if !accepted {
        return Err("用户取消私钥或 agent 使用授权".into());
    }
    let mut approvals = CREDENTIAL_APPROVALS
        .lock()
        .map_err(|_| "凭据授权表已损坏")?;
    if approvals.entries.len() >= 512 {
        return Err("凭据授权数量已达上限".into());
    }
    approvals.entries.insert(binding);
    save_credential_approvals(&approvals)?;
    Ok(is_private_key.then_some(credential))
}

fn lexical_absolute(path: PathBuf) -> PathBuf {
    let mut normalized = PathBuf::new();
    for component in path.components() {
        match component {
            std::path::Component::CurDir => {}
            std::path::Component::ParentDir => {
                if normalized.file_name().is_some() {
                    normalized.pop();
                }
            }
            other => normalized.push(other.as_os_str()),
        }
    }
    normalized
}

fn normalized_local_path(path: &str, follow_final: bool) -> Result<PathBuf, String> {
    let mut absolute = lexical_absolute(fs_local::expand(path));
    if !absolute.is_absolute() {
        absolute = lexical_absolute(
            std::env::current_dir()
                .map_err(|e| e.to_string())?
                .join(absolute),
        );
    }
    if follow_final {
        match std::fs::canonicalize(&absolute) {
            Ok(real) => return Ok(real),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(format!("无法解析本地路径 {}: {error}", absolute.display())),
        }
    }

    // Mutations must name the directory entry itself. Canonicalizing an existing
    // final symlink here would turn rename/delete of the link into an operation
    // on its referent. Resolve only the parent and append the exact basename.
    if absolute.file_name().is_none() {
        return std::fs::canonicalize(&absolute)
            .map_err(|error| format!("无法解析本地路径 {}: {error}", absolute.display()));
    }
    let mut ancestor = absolute.parent().unwrap_or(&absolute).to_path_buf();
    loop {
        match std::fs::canonicalize(&ancestor) {
            Ok(real) => {
                let relative = absolute
                    .strip_prefix(&ancestor)
                    .unwrap_or(std::path::Path::new(""));
                return Ok(real.join(relative));
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound && ancestor.pop() => {}
            Err(error) => {
                return Err(format!(
                    "无法解析本地路径父目录 {}: {error}",
                    ancestor.display()
                ));
            }
        }
    }
}

fn local_grant_matches(path: &Path, granted: &str) -> bool {
    // 旧版授权记录可能带有 Windows 扩展路径前缀（\\?\），统一规范化后再比对，
    // 老用户升级后不需要重新逐个授权。
    friendly_local_path(path) == friendly_local_path(Path::new(granted))
}

fn local_approval_matches(entry: &str, operation: &str, path: &Path, identity: &str) -> bool {
    let Some(rest) = entry.strip_prefix("local-root|") else {
        return false;
    };
    let Some((granted_operation, rest)) = rest.split_once('|') else {
        return false;
    };
    let Some((granted_identity, root)) = rest.split_once('|') else {
        return false;
    };
    granted_operation == operation
        && granted_identity == identity
        && local_grant_matches(path, root)
}

#[derive(Debug)]
struct LocalAccess {
    path: PathBuf,
    /// Identity captured before showing the approval dialog. The filesystem
    /// layer rechecks the opened handle against this value, so a final-component
    /// swap cannot make an approved object into a different opened object.
    identity: Option<fs_local::FileIdentity>,
}

fn local_access_binding(operation: &str, path: &Path, identity: &str) -> String {
    format!(
        "local-root|{operation}|{identity}|{}",
        friendly_local_path(path)
    )
}

/// 对外展示/持久化/回传前端的本地路径一律去掉 `\\?\` 扩展前缀；
/// 实际文件操作仍用规范化后的原始路径（长路径、符号链接判定保持原语义）。
pub(crate) fn friendly_local_path(path: &Path) -> String {
    let text = path.to_string_lossy();
    #[cfg(windows)]
    {
        if let Some(rest) = text.strip_prefix(r"\\?\UNC\") {
            return format!(r"\\{rest}");
        }
        if let Some(rest) = text.strip_prefix(r"\\?\") {
            return rest.to_string();
        }
    }
    text.into_owned()
}

fn friendly_local_key(path: &Path) -> String {
    let text = friendly_local_path(path);
    if cfg!(windows) {
        text.to_lowercase()
    } else {
        text
    }
}

fn canonical_friendly_key(path: &Path) -> String {
    let real = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    friendly_local_key(&real)
}

fn remember_browsed_dir(path: &Path) {
    let key = canonical_friendly_key(path);
    if let Ok(mut dirs) = BROWSED_LOCAL_DIRS.lock() {
        if dirs.len() >= 512 && !dirs.contains(&key)
            && let Some(stale) = dirs.iter().next().cloned()
        {
            dirs.remove(&stale);
        }
        dirs.insert(key);
    }
}

fn is_browsed_parent(path: &Path) -> bool {
    let Some(parent) = path.parent() else {
        return false;
    };
    let key = canonical_friendly_key(parent);
    BROWSED_LOCAL_DIRS
        .lock()
        .is_ok_and(|dirs| dirs.contains(&key))
}

fn local_access_approved(operation: &str, path: &Path, identity: &str) -> Result<bool, String> {
    Ok(CREDENTIAL_APPROVALS
        .lock()
        .map_err(|_| "本地访问授权表已损坏")?
        .entries
        .iter()
        .any(|entry| local_approval_matches(entry, operation, path, identity)))
}

enum LocalAccessState {
    Ready(LocalAccess),
    NeedsPrompt(LocalAccess, String),
}

/// 只做同步的授权状态检查；需要用户确认时返回待确认项，由 async 命令发主题弹窗。
fn local_access_state(path: &str, operation: &str) -> Result<LocalAccessState, String> {
    let follow_final = matches!(operation, "读取" | "浏览");
    let absolute = normalized_local_path(path, follow_final)?;
    let identity = fs_local::path_identity(&absolute).map_err(|error| error.to_string())?;
    if operation == "浏览" {
        return Ok(LocalAccessState::Ready(LocalAccess {
            path: absolute,
            identity,
        }));
    }
    let identity_key = identity
        .as_ref()
        .map(fs_local::FileIdentity::approval_key)
        .unwrap_or_else(|| "missing".into());
    let binding = local_access_binding(operation, &absolute, &identity_key);
    if DENIED_LOCAL_ACCESS
        .lock()
        .map_err(|_| "本地授权拒绝表已损坏")?
        .contains(&binding)
    {
        return Err("用户已取消该路径的本地文件访问授权".into());
    }
    // 上传读取 / 下载写入 / 面板内新建，只要目标位于用户已成功浏览过的目录，
    // 就视为用户已在界面中点选确认，不再逐文件弹授权框。
    // 文件身份仍在后续 fs_local 层强校验，防止授权后被替换。
    if matches!(operation, "读取" | "写入") && is_browsed_parent(&absolute) {
        return Ok(LocalAccessState::Ready(LocalAccess {
            path: absolute,
            identity,
        }));
    }
    if local_access_approved(operation, &absolute, &identity_key)? {
        return Ok(LocalAccessState::Ready(LocalAccess {
            path: absolute,
            identity,
        }));
    }
    Ok(LocalAccessState::NeedsPrompt(
        LocalAccess {
            path: absolute,
            identity,
        },
        binding,
    ))
}

async fn ensure_local_access(
    app: &AppHandle,
    path: &str,
    operation: &str,
) -> Result<LocalAccess, String> {
    if let LocalAccessState::Ready(access) = local_access_state(path, operation)? {
        return Ok(access);
    }
    // 授权弹窗必须串行：第一个确认写入授权表后，等待中的同路径请求
    // 会在下面重新检查时直接通过，不会再弹第二次。
    let _prompt_guard = LOCAL_ACCESS_PROMPT_LOCK.lock().await;
    let (access, binding) = match local_access_state(path, operation)? {
        LocalAccessState::Ready(access) => return Ok(access),
        LocalAccessState::NeedsPrompt(access, binding) => (access, binding),
    };
    let display_path = friendly_local_path(&access.path);
    let read_only = operation == "读取";
    let confirm_label = match operation {
        "读取" => "允许读取",
        "写入" => "允许写入",
        "重命名" => "允许重命名",
        "删除" => "允许删除",
        _ => "允许",
    };
    let accepted = ask_app_confirm(
        app.clone(),
        AppConfirmPayload {
            id: next_app_confirm_id("local"),
            kind: "local-access".into(),
            title: "本地文件访问授权".into(),
            message: format!("允许 MSSH 对以下路径执行{operation}操作吗？"),
            detail: Some(display_path),
            hint: Some("确认后 MSSH 会记住本次授权；取消后不会对该路径执行此操作。".into()),
            tone: if read_only { "info" } else { "warning" }.into(),
            confirm_label: confirm_label.into(),
            cancel_label: "取消".into(),
        },
    )
    .await;
    if !accepted {
        let mut denied = DENIED_LOCAL_ACCESS
            .lock()
            .map_err(|_| "本地授权拒绝表已损坏")?;
        if denied.len() >= 512
            && let Some(stale) = denied.iter().next().cloned()
        {
            denied.remove(&stale);
        }
        denied.insert(binding);
        return Err("用户取消本地文件访问授权".into());
    }
    let mut approvals = CREDENTIAL_APPROVALS
        .lock()
        .map_err(|_| "本地访问授权表已损坏")?;
    if approvals.entries.len() >= 512 {
        return Err("本地访问授权数量已达上限".into());
    }
    approvals.entries.insert(binding.clone());
    save_credential_approvals(&approvals)?;
    if let Ok(mut denied) = DENIED_LOCAL_ACCESS.lock() {
        denied.remove(&binding);
    }
    Ok(access)
}

fn clear_local_denial_unlocked(path: &str, operation: &str) -> Result<(), String> {
    if !matches!(operation, "浏览" | "读取" | "写入" | "重命名" | "删除") {
        return Err("未知的本地文件操作".into());
    }
    let absolute = normalized_local_path(path, matches!(operation, "浏览" | "读取"))?;
    let path = friendly_local_path(&absolute);
    if let Ok(mut denied) = DENIED_LOCAL_ACCESS.lock() {
        denied.retain(|entry| {
            let Some(rest) = entry.strip_prefix("local-root|") else {
                return true;
            };
            let Some((granted_operation, rest)) = rest.split_once('|') else {
                return true;
            };
            let Some((_, root)) = rest.split_once('|') else {
                return true;
            };
            granted_operation != operation
                || friendly_local_path(Path::new(root)) != path
        });
    }
    Ok(())
}

/// 把 SSH 事件转成 Tauri event 发给前端
struct TauriSink(AppHandle);

impl EventSink for TauriSink {
    fn status(&self, session_id: &str, generation: u64, status: &str, message: Option<String>) {
        let _ = self.0.emit(
            "ssh://status",
            StatusPayload {
                session_id: session_id.to_string(),
                generation,
                status: status.to_string(),
                message,
            },
        );
    }

    fn data(&self, session_id: &str, generation: u64, data: &str) {
        let _ = self.0.emit(
            "ssh://data",
            DataPayload {
                session_id: session_id.to_string(),
                generation,
                data: data.to_string(),
            },
        );
    }

    fn closed(&self, session_id: &str, generation: u64) {
        let _ = self.0.emit(
            "ssh://closed",
            ClosedPayload {
                session_id: session_id.to_string(),
                generation,
            },
        );
    }

    fn host_key_prompt_available(&self) -> bool {
        true
    }

    fn confirm_host_key<'a>(
        &'a self,
        session_id: &'a str,
        host: &'a str,
        port: u16,
        fingerprint: &'a str,
        changed: bool,
    ) -> Pin<Box<dyn Future<Output = bool> + Send + 'a>> {
        confirm_host_key_future(
            self.0.clone(),
            session_id,
            host,
            port,
            fingerprint,
            changed,
        )
    }
}

/// 主机指纹确认：后端只在握手需要用户核对指纹时发起请求并等待结果，
/// 前端渲染层只能对已存在的请求回答 yes/no，不能直接要求信任任意主机。
struct PendingHostKeyPrompt {
    sender: tokio::sync::oneshot::Sender<bool>,
}

static HOST_KEY_PROMPTS: LazyLock<Mutex<HashMap<String, PendingHostKeyPrompt>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

/// 用户长时间不处理（例如窗口最小化）时自动取消，避免握手任务永久挂起。
const HOST_KEY_PROMPT_TIMEOUT: Duration = Duration::from_secs(180);

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct HostKeyPromptPayload {
    id: String,
    session_id: String,
    host: String,
    port: u16,
    fingerprint: String,
    changed: bool,
}

#[derive(Clone, Serialize)]
struct HostKeyDismissPayload {
    id: String,
}

fn next_host_key_prompt_id() -> String {
    static SEQ: AtomicU64 = AtomicU64::new(1);
    let seq = SEQ.fetch_add(1, Ordering::Relaxed);
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    format!("hostkey-{nanos:x}-{seq:x}")
}

/// 通知前端弹应用内确认框并等待用户选择；等待期间不阻塞运行时线程。
async fn await_host_key_prompt(app: AppHandle, prompt: HostKeyPromptPayload) -> bool {
    let (sender, receiver) = tokio::sync::oneshot::channel::<bool>();
    match HOST_KEY_PROMPTS.lock() {
        Ok(mut prompts) => {
            prompts.insert(prompt.id.clone(), PendingHostKeyPrompt { sender });
        }
        Err(_) => return false,
    }

    /// 正常回答、超时、连接被取消（future 被 drop）都会走到这里：
    /// 清掉未回答的挂起项，并通知界面收起对应确认框（已收起时前端忽略）。
    struct Cleanup {
        app: AppHandle,
        id: String,
    }
    impl Drop for Cleanup {
        fn drop(&mut self) {
            if let Ok(mut prompts) = HOST_KEY_PROMPTS.lock() {
                prompts.remove(&self.id);
            }
            let _ = self.app.emit(
                "ssh://hostkey-dismiss",
                HostKeyDismissPayload {
                    id: self.id.clone(),
                },
            );
        }
    }
    let _cleanup = Cleanup {
        app: app.clone(),
        id: prompt.id.clone(),
    };

    if app.emit("ssh://hostkey-prompt", prompt).is_err() {
        return false;
    }
    match tokio::time::timeout(HOST_KEY_PROMPT_TIMEOUT, receiver).await {
        Ok(Ok(accept)) => accept,
        _ => false,
    }
}

fn confirm_host_key_future(
    app: AppHandle,
    session_id: &str,
    host: &str,
    port: u16,
    fingerprint: &str,
    changed: bool,
) -> Pin<Box<dyn Future<Output = bool> + Send + 'static>> {
    let prompt = HostKeyPromptPayload {
        id: next_host_key_prompt_id(),
        session_id: session_id.to_string(),
        host: host.to_string(),
        port,
        fingerprint: fingerprint.to_string(),
        changed,
    };
    Box::pin(async move { await_host_key_prompt(app, prompt).await })
}

/// 前端应用内指纹确认框的「信任 / 取消」回传入口。
#[tauri::command]
pub fn hostkey_respond(id: String, accept: bool) -> Result<(), String> {
    let pending = HOST_KEY_PROMPTS
        .lock()
        .map_err(|_| "主机指纹确认队列已损坏".to_string())?
        .remove(&id);
    match pending {
        Some(pending) => {
            let _ = pending.sender.send(accept);
            Ok(())
        }
        None => Err("主机指纹确认已失效（可能已超时或连接已取消）".to_string()),
    }
}

/// 测试连接专用：事件静默，但主机指纹确认与正式连接共用同一套应用内确认框。
struct TestSink(AppHandle);

impl EventSink for TestSink {
    fn status(&self, _session_id: &str, _generation: u64, _status: &str, _message: Option<String>) {
    }
    fn data(&self, _session_id: &str, _generation: u64, _data: &str) {}
    fn closed(&self, _session_id: &str, _generation: u64) {}
    fn host_key_prompt_available(&self) -> bool {
        true
    }
    fn confirm_host_key<'a>(
        &'a self,
        session_id: &'a str,
        host: &'a str,
        port: u16,
        fingerprint: &'a str,
        changed: bool,
    ) -> Pin<Box<dyn Future<Output = bool> + Send + 'a>> {
        confirm_host_key_future(
            self.0.clone(),
            session_id,
            host,
            port,
            fingerprint,
            changed,
        )
    }
}

fn require_generation(generation: u64) -> Result<(), String> {
    if generation == 0 {
        Err("缺少有效的会话代次".into())
    } else {
        Ok(())
    }
}

/// 若本次连接缺少密码且使用密码认证，从凭据库取回并校验 host/port/username 绑定。
/// 返回 Ok(()) 表示可以继续；Err(message) 是应展示给用户的错误。
/// 安全要点：凭据与保存时的连接参数绑定，渲染层即使被注入也无法把某连接的密码
/// 送到另一台服务器；解密结果留在 Rust 进程内，绝不回传 WebView。
fn fill_stored_password(config: &mut SessionConfig) -> std::result::Result<(), String> {
    if config.auth_method != "password" {
        return Ok(());
    }
    let password_missing = config
        .password
        .as_ref()
        .map(|p| p.is_empty())
        .unwrap_or(true);
    if !password_missing {
        return Ok(());
    }
    let credential_id = config.secret_id.as_deref().unwrap_or(&config.id);
    match crate::secrets::get(credential_id) {
        Ok(Some(cred)) => {
            let binding = cred.binding;
            if !binding.is_bound() {
                return Err(format!(
                    "连接「{}」的密码由旧版本保存，缺少主机绑定保护。请编辑该连接重新输入密码后保存。",
                    config.name
                ));
            }
            if !config.host.eq_ignore_ascii_case(&binding.host)
                || config.port != binding.port
                || config.username != binding.username
            {
                return Err(format!(
                    "拒绝连接：已保存密码仅可用于 {}@{}:{}，本次请求却是 {}@{}:{}。\
                     若确实要改目标地址，请编辑连接重新输入密码。",
                    binding.username,
                    binding.host,
                    binding.port,
                    config.username,
                    config.host,
                    config.port
                ));
            }
            config.password = Some(cred.password);
            Ok(())
        }
        Ok(None) => Ok(()), // 交给后续认证统一报「没有可用密码」
        Err(e) => Err(format!("读取已保存密码失败: {e:#}")),
    }
}

const KEY_PASSPHRASE_NAMESPACE: &str = "\u{1f}key-passphrase";

fn key_passphrase_secret_id(id: &str) -> String {
    format!("{id}{KEY_PASSPHRASE_NAMESPACE}")
}

/// 加密私钥口令与连接密码使用同一套 DPAPI 凭据库，但放在独立命名空间里，
/// 避免覆盖同名连接的登录密码。前端只能写入、查询是否存在，无法取回明文。
fn fill_stored_key_passphrase(config: &mut SessionConfig) -> std::result::Result<(), String> {
    if config.auth_method != "privateKey" {
        return Ok(());
    }
    let missing = config
        .key_passphrase
        .as_ref()
        .map(|value| value.is_empty())
        .unwrap_or(true);
    if !missing {
        return Ok(());
    }
    let credential_id = config.secret_id.as_deref().unwrap_or(&config.id);
    match crate::secrets::get(&key_passphrase_secret_id(credential_id)) {
        Ok(Some(credential)) => {
            let binding = credential.binding;
            if !binding.is_bound() {
                return Err(format!(
                    "连接「{}」的私钥口令由旧版本保存，缺少主机绑定保护。请编辑该连接重新输入私钥口令。",
                    config.name
                ));
            }
            if !config.host.eq_ignore_ascii_case(&binding.host)
                || config.port != binding.port
                || config.username != binding.username
            {
                return Err(format!(
                    "拒绝使用已保存的私钥口令：它仅绑定 {}@{}:{}，本次连接是 {}@{}:{}。",
                    binding.username,
                    binding.host,
                    binding.port,
                    config.username,
                    config.host,
                    config.port
                ));
            }
            config.key_passphrase = Some(credential.password);
            Ok(())
        }
        Ok(None) => Ok(()),
        Err(error) => Err(format!("读取已保存的私钥口令失败: {error:#}")),
    }
}

#[tauri::command]
pub async fn ssh_connect(app: AppHandle, mut config: SessionConfig) -> Result<(), String> {
    let sink = Arc::new(TauriSink(app.clone()));

    fill_stored_password(&mut config)?;
    fill_stored_key_passphrase(&mut config)?;
    if let Some(path) = ensure_credential_approval(&app, &config).await? {
        config.private_key_path = Some(path);
    }
    ssh::connect(sink, config)
        .await
        .map_err(|e| format!("{e:#}"))
}

/// 测试连接：真实建连 + 认证后立即断开，返回可读结果（不写入会话表）。
#[tauri::command]
pub async fn ssh_test(app: AppHandle, mut config: SessionConfig) -> Result<String, String> {
    // 测试的是表单当前值；密码为空时同样支持从凭据库取回（带绑定校验）
    fill_stored_password(&mut config)?;
    fill_stored_key_passphrase(&mut config)?;
    if let Some(path) = ensure_credential_approval(&app, &config).await? {
        config.private_key_path = Some(path);
    }
    let sink: Arc<dyn EventSink> = Arc::new(TestSink(app));
    ssh::test_connection(sink, &config)
        .await
        .map_err(|e| format!("{e:#}"))
}

#[tauri::command]
pub async fn ssh_write(session_id: String, generation: u64, data: String) -> Result<(), String> {
    require_generation(generation)?;
    ssh::write_generation(&session_id, generation, data)
        .await
        .map_err(|e| format!("{e:#}"))
}

#[tauri::command]
pub async fn ssh_resize(
    session_id: String,
    generation: u64,
    cols: u32,
    rows: u32,
) -> Result<(), String> {
    require_generation(generation)?;
    ssh::resize_generation(&session_id, generation, cols, rows)
        .await
        .map_err(|e| format!("{e:#}"))
}

#[tauri::command]
pub async fn ssh_disconnect(
    app: AppHandle,
    session_id: String,
    generation: u64,
) -> Result<(), String> {
    require_generation(generation)?;
    let sink: Arc<dyn EventSink> = Arc::new(TauriSink(app));
    ssh::disconnect_generation(&sink, &session_id, generation)
        .await
        .map_err(|e| format!("{e:#}"))
}

// ===== 本地 PowerShell / CMD =====

#[tauri::command]
pub async fn local_pty_connect(app: AppHandle, config: SessionConfig) -> Result<(), String> {
    let sink: Arc<dyn EventSink> = Arc::new(TauriSink(app));
    local_terminal::connect(sink, config).map_err(|error| format!("{error:#}"))
}

#[tauri::command]
pub async fn local_pty_write(
    session_id: String,
    generation: u64,
    data: String,
) -> Result<(), String> {
    require_generation(generation)?;
    local_terminal::write(&session_id, generation, &data).map_err(|error| format!("{error:#}"))
}

#[tauri::command]
pub async fn local_pty_resize(
    session_id: String,
    generation: u64,
    cols: u32,
    rows: u32,
) -> Result<(), String> {
    require_generation(generation)?;
    local_terminal::resize(&session_id, generation, cols, rows)
        .map_err(|error| format!("{error:#}"))
}

#[tauri::command]
pub async fn local_pty_disconnect(
    app: AppHandle,
    session_id: String,
    generation: u64,
) -> Result<(), String> {
    require_generation(generation)?;
    let sink: Arc<dyn EventSink> = Arc::new(TauriSink(app));
    local_terminal::disconnect(&sink, &session_id, generation).map_err(|error| format!("{error:#}"))
}

// ===== 独立 FTP =====

fn companion_ftp_port(protocol: &str) -> Result<u16, String> {
    match protocol {
        "ftp" | "ftps" => Ok(21),
        "ftps-implicit" => Ok(990),
        _ => Err(format!("不支持的 FTP/FTPS 协议模式: {protocol}")),
    }
}

#[tauri::command]
pub async fn ftp_connect(app: AppHandle, mut config: SessionConfig) -> Result<(), String> {
    fill_stored_password(&mut config)?;
    let sink: Arc<dyn EventSink> = Arc::new(TauriSink(app));
    ftp::connect(sink, config)
        .await
        .map_err(|error| format!("{error:#}"))
}

#[tauri::command]
pub async fn ftp_test(mut config: SessionConfig) -> Result<String, String> {
    fill_stored_password(&mut config)?;
    ftp::test_connection(&config)
        .await
        .map_err(|error| format!("{error:#}"))
}

/// 从已连接的 SSH 会话派生同一主机上的 FTP/FTPS 文件会话。
///
/// 目标主机与用户名完全取自后端当前存活的 SSH 会话；密码只从 DPAPI 凭据库
/// 取出并在 Rust 进程内使用，不经过 WebView。这样可以删掉独立的“新建文件传输”
/// 入口，同时保持凭据不能被前端重定向到其它主机。
#[tauri::command]
pub async fn ftp_connect_companion(
    app: AppHandle,
    ssh_session_id: String,
    protocol: String,
    generation: u64,
) -> Result<(), String> {
    require_generation(generation)?;
    let port = companion_ftp_port(&protocol)?;
    let identity = ssh::companion_identity(&ssh_session_id).map_err(|error| format!("{error:#}"))?;
    if !identity.auth_method.eq_ignore_ascii_case("password") {
        return Err("当前 SSH 使用私钥或 agent 认证，没有可复用的 FTP/FTPS 登录密码。请改用密码认证的 SSH 连接，或在旧版文件传输连接中配置。".into());
    }
    let credential = crate::secrets::get(&identity.secret_id)
        .map_err(|error| format!("读取已保存密码失败: {error:#}"))?
        .ok_or_else(|| "当前 SSH 连接没有已保存的登录密码，无法连接 FTP/FTPS".to_string())?;
    let binding = credential.binding;
    if !binding.is_bound()
        || !identity.host.eq_ignore_ascii_case(&binding.host)
        || identity.port != binding.port
        || identity.username != binding.username
    {
        return Err(
            "SSH 连接保存的密码绑定与当前会话不一致，已拒绝复用到 FTP/FTPS".into(),
        );
    }
    let config = SessionConfig {
        id: format!("{ssh_session_id}::ftp"),
        client_generation: generation,
        kind: "transfer".into(),
        name: "SSH 内置文件面板".into(),
        host: identity.host,
        port,
        username: identity.username,
        directory: String::new(),
        auth_method: "password".into(),
        password: Some(credential.password),
        key_passphrase: None,
        secret_id: None,
        private_key_path: None,
        protocol: Some(protocol),
        local_shell: None,
        color: None,
        created_at: 0,
        trust_new_host_key: false,
        trust_changed_host_key: false,
    };
    let sink: Arc<dyn EventSink> = Arc::new(TauriSink(app));
    ftp::connect(sink, config)
        .await
        .map_err(|error| format!("{error:#}"))
}

#[tauri::command]
pub async fn ftp_disconnect(
    app: AppHandle,
    session_id: String,
    generation: u64,
) -> Result<(), String> {
    require_generation(generation)?;
    let sink: Arc<dyn EventSink> = Arc::new(TauriSink(app));
    ftp::disconnect(sink, &session_id, generation)
        .await
        .map_err(|error| format!("{error:#}"))
}

#[tauri::command]
pub async fn ftp_canonicalize(
    session_id: String,
    generation: u64,
    path: String,
) -> Result<String, String> {
    require_generation(generation)?;
    ftp::canonicalize(&session_id, generation, &path)
        .await
        .map_err(|error| format!("{error:#}"))
}

#[tauri::command]
pub async fn ftp_list(
    session_id: String,
    generation: u64,
    path: String,
) -> Result<Vec<RemoteFileEntry>, String> {
    require_generation(generation)?;
    ftp::list(&session_id, generation, &path)
        .await
        .map_err(|error| format!("{error:#}"))
}

#[tauri::command]
pub async fn ftp_read(
    session_id: String,
    generation: u64,
    path: String,
) -> Result<FileContent, String> {
    require_generation(generation)?;
    ftp::read(&session_id, generation, &path)
        .await
        .map_err(|error| format!("{error:#}"))
}

#[tauri::command]
pub async fn ftp_read_transfer(
    session_id: String,
    generation: u64,
    path: String,
) -> Result<FileContent, String> {
    require_generation(generation)?;
    ftp::read_transfer(&session_id, generation, &path)
        .await
        .map_err(|error| format!("{error:#}"))
}

#[tauri::command]
pub async fn ftp_write(
    session_id: String,
    generation: u64,
    path: String,
    data: String,
) -> Result<u64, String> {
    require_generation(generation)?;
    ftp::write(&session_id, generation, &path, &data)
        .await
        .map_err(|error| format!("{error:#}"))
}

#[tauri::command]
pub async fn ftp_write_new(
    session_id: String,
    generation: u64,
    path: String,
    data: String,
) -> Result<u64, String> {
    require_generation(generation)?;
    ftp::write_new(&session_id, generation, &path, &data)
        .await
        .map_err(|error| format!("{error:#}"))
}

#[tauri::command]
pub async fn ftp_rename(
    session_id: String,
    generation: u64,
    from: String,
    to: String,
    overwrite: Option<bool>,
) -> Result<(), String> {
    require_generation(generation)?;
    ftp::rename(
        &session_id,
        generation,
        &from,
        &to,
        overwrite.unwrap_or(false),
    )
    .await
    .map_err(|error| format!("{error:#}"))
}

#[tauri::command]
pub async fn ftp_remove(
    session_id: String,
    generation: u64,
    path: String,
    is_dir: bool,
) -> Result<(), String> {
    require_generation(generation)?;
    ftp::remove(&session_id, generation, &path, is_dir)
        .await
        .map_err(|error| format!("{error:#}"))
}

#[tauri::command]
pub async fn ftp_create(
    session_id: String,
    generation: u64,
    path: String,
    is_dir: bool,
) -> Result<(), String> {
    require_generation(generation)?;
    ftp::create(&session_id, generation, &path, is_dir)
        .await
        .map_err(|error| format!("{error:#}"))
}

// ===== SFTP =====

#[tauri::command]
pub async fn sftp_canonicalize(
    session_id: String,
    generation: u64,
    path: String,
) -> Result<String, String> {
    require_generation(generation)?;
    sftp::canonicalize(&session_id, generation, &path)
        .await
        .map_err(|e| format!("{e:#}"))
}

#[tauri::command]
pub async fn sftp_list(
    session_id: String,
    generation: u64,
    path: String,
) -> Result<Vec<RemoteFileEntry>, String> {
    require_generation(generation)?;
    sftp::list(&session_id, generation, &path)
        .await
        .map_err(|e| format!("{e:#}"))
}

#[tauri::command]
pub async fn sftp_read(
    session_id: String,
    generation: u64,
    path: String,
) -> Result<FileContent, String> {
    require_generation(generation)?;
    sftp::read(&session_id, generation, &path)
        .await
        .map_err(|e| format!("{e:#}"))
}

#[tauri::command]
pub async fn sftp_read_transfer(
    session_id: String,
    generation: u64,
    path: String,
) -> Result<FileContent, String> {
    require_generation(generation)?;
    sftp::read_transfer(&session_id, generation, &path)
        .await
        .map_err(|e| format!("{e:#}"))
}

#[tauri::command]
pub async fn sftp_write(
    session_id: String,
    generation: u64,
    path: String,
    data: String,
) -> Result<u64, String> {
    require_generation(generation)?;
    sftp::write(&session_id, generation, &path, &data)
        .await
        .map_err(|e| format!("{e:#}"))
}

#[tauri::command]
pub async fn sftp_write_new(
    session_id: String,
    generation: u64,
    path: String,
    data: String,
) -> Result<u64, String> {
    require_generation(generation)?;
    sftp::write_new(&session_id, generation, &path, &data)
        .await
        .map_err(|e| format!("{e:#}"))
}

#[tauri::command]
pub async fn sftp_rename(
    session_id: String,
    generation: u64,
    from: String,
    to: String,
    overwrite: Option<bool>,
) -> Result<(), String> {
    require_generation(generation)?;
    sftp::rename(
        &session_id,
        generation,
        &from,
        &to,
        overwrite.unwrap_or(false),
    )
    .await
    .map_err(|e| format!("{e:#}"))
}

#[tauri::command]
pub async fn sftp_remove(
    session_id: String,
    generation: u64,
    path: String,
    is_dir: bool,
) -> Result<(), String> {
    require_generation(generation)?;
    sftp::remove(&session_id, generation, &path, is_dir)
        .await
        .map_err(|e| format!("{e:#}"))
}

#[tauri::command]
pub async fn sftp_create(
    session_id: String,
    generation: u64,
    path: String,
    is_dir: bool,
) -> Result<(), String> {
    require_generation(generation)?;
    sftp::create(&session_id, generation, &path, is_dir)
        .await
        .map_err(|e| format!("{e:#}"))
}

// ===== 资源监控 =====

#[tauri::command]
pub async fn monitor_collect(
    session_id: String,
    generation: u64,
) -> Result<MonitorSnapshot, String> {
    require_generation(generation)?;
    monitor::collect_generation(&session_id, generation)
        .await
        .map_err(|e| format!("{e:#}"))
}

// ===== 进程结束监控 =====

#[tauri::command]
pub fn process_watch_add(
    app: AppHandle,
    session_id: String,
    generation: u64,
    pid: String,
    label: String,
) -> Result<String, String> {
    require_generation(generation)?;
    crate::process_watch::add(app, session_id, generation, pid, label)
        .map_err(|e| format!("{e:#}"))
}

#[tauri::command]
pub fn process_watch_remove(id: String) -> Result<(), String> {
    crate::process_watch::remove(&id).map_err(|e| format!("{e:#}"))
}

#[tauri::command]
pub fn process_watch_list() -> Result<Vec<crate::process_watch::WatchStatus>, String> {
    crate::process_watch::list().map_err(|e| format!("{e:#}"))
}

// ===== 本地文件系统 =====

async fn run_local_access<T, F>(
    app: &AppHandle,
    path: &str,
    operation: &str,
    action: F,
) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce(LocalAccess) -> Result<T, String> + Send + 'static,
{
    let access = ensure_local_access(app, path, operation).await?;
    tauri::async_runtime::spawn_blocking(move || action(access))
    .await
    .map_err(|error| format!("本地文件任务失败: {error}"))?
}

// ===== 编辑器本地草稿（应用自有数据，默认落在私有目录，不弹文件授权） =====

/// 默认草稿目录：%APPDATA%\com.mssh.desktop\drafts（非 Windows 为 config_dir 下同名目录）。
/// 与密码库 secrets.dat 同级，属于应用私有数据，无需逐次文件授权。
fn draft_default_dir() -> PathBuf {
    dirs::config_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join("com.mssh.desktop")
        .join("drafts")
}

/// 解析草稿目录：空串用默认私有目录；自定义必须是绝对路径，避免相对路径落到不可预料的位置。
fn draft_resolve_dir(dir: &str) -> Result<PathBuf, String> {
    let trimmed = dir.trim();
    if trimmed.is_empty() {
        return Ok(draft_default_dir());
    }
    let path = PathBuf::from(trimmed);
    if !path.is_absolute() {
        return Err("草稿目录必须是绝对路径".into());
    }
    Ok(path)
}

#[tauri::command]
pub fn draft_dir_default() -> String {
    draft_default_dir().to_string_lossy().to_string()
}

#[tauri::command]
pub fn draft_load(dir: String) -> Result<Vec<DraftFile>, String> {
    let base = draft_resolve_dir(&dir)?;
    let path = base.join("drafts.json");
    let Ok(raw) = std::fs::read_to_string(&path) else {
        return Ok(Vec::new());
    };
    serde_json::from_str::<Vec<DraftFile>>(&raw).map_err(|e| format!("草稿文件损坏: {e}"))
}

#[tauri::command]
pub fn draft_save(dir: String, files: Vec<DraftFile>) -> Result<(), String> {
    let base = draft_resolve_dir(&dir)?;
    std::fs::create_dir_all(&base).map_err(|e| format!("创建草稿目录失败: {e}"))?;
    let path = base.join("drafts.json");
    let body = serde_json::to_string_pretty(&files).map_err(|e| e.to_string())?;
    // 原子写：避免写一半断电留下损坏的草稿库
    let tmp = path.with_extension("tmp");
    std::fs::write(&tmp, body.as_bytes()).map_err(|e| format!("写入草稿失败: {e}"))?;
    std::fs::rename(&tmp, &path).map_err(|e| format!("保存草稿失败: {e}"))?;
    Ok(())
}

#[tauri::command]
pub fn fs_home() -> String {
    fs_local::home()
}

/// 当前用户桌面目录（本地文件面板默认落点）
#[tauri::command]
pub fn fs_desktop() -> String {
    fs_local::desktop()
}

#[tauri::command]
pub async fn fs_clear_local_denial(path: String, operation: String) -> Result<(), String> {
    let _prompt_guard = LOCAL_ACCESS_PROMPT_LOCK.lock().await;
    clear_local_denial_unlocked(&path, &operation)
}

#[tauri::command]
pub async fn fs_exists(app: AppHandle, path: String) -> Result<bool, String> {
    run_local_access(&app, &path, "浏览", |access| {
        Ok(fs_local::exists_bound(
            access.path.to_string_lossy().as_ref(),
            access.identity.as_ref(),
        ))
    })
    .await
}

#[tauri::command]
pub async fn fs_list(app: AppHandle, path: String) -> Result<Vec<RemoteFileEntry>, String> {
    run_local_access(&app, &path, "浏览", |access| {
        let list = fs_local::list_bound(
            access.path.to_string_lossy().as_ref(),
            access.identity.as_ref(),
        )
        .map_err(|e| format!("{e:#}"))?;
        remember_browsed_dir(&access.path);
        Ok(list
            .into_iter()
            .map(|mut entry| {
                entry.path = friendly_local_path(Path::new(&entry.path));
                entry
            })
            .collect())
    })
    .await
}

#[tauri::command]
pub async fn fs_read(app: AppHandle, path: String) -> Result<FileContent, String> {
    run_local_access(&app, &path, "读取", |access| {
        let mut content = fs_local::read_bound(
            access.path.to_string_lossy().as_ref(),
            access.identity.as_ref(),
        )
        .map_err(|e| format!("{e:#}"))?;
        content.path = friendly_local_path(Path::new(&content.path));
        Ok(content)
    })
    .await
}

#[tauri::command]
pub async fn fs_validate_upload(name: String, data: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        fs_local::validate_upload(&name, &data).map_err(|e| format!("{e:#}"))
    })
    .await
    .map_err(|error| format!("本地上传校验任务失败: {error}"))?
}

#[tauri::command]
pub async fn fs_write(
    app: AppHandle,
    path: String,
    data: String,
    create_new: Option<bool>,
) -> Result<u64, String> {
    run_local_access(&app, &path, "写入", move |access| {
        let result = if create_new.unwrap_or(false) || access.identity.is_none() {
            fs_local::write_new(access.path.to_string_lossy().as_ref(), &data)
        } else {
            fs_local::write_bound(
                access.path.to_string_lossy().as_ref(),
                &data,
                access.identity.as_ref(),
            )
        };
        result.map_err(|e| format!("{e:#}"))
    })
    .await
}

#[tauri::command]
pub async fn fs_rename(
    app: AppHandle,
    from: String,
    to: String,
    overwrite: Option<bool>,
) -> Result<(), String> {
    let from_access = ensure_local_access(&app, &from, "重命名")
        .await
        .map_err(|error| format!("重命名源授权失败: {error}"))?;
    let to_access = ensure_local_access(&app, &to, "写入")
        .await
        .map_err(|error| format!("重命名目标授权失败: {error}"))?;
    tauri::async_runtime::spawn_blocking(move || {
        fs_local::rename_bound(
            from_access.path.to_string_lossy().as_ref(),
            to_access.path.to_string_lossy().as_ref(),
            from_access.identity.as_ref(),
            to_access.identity.as_ref(),
            overwrite.unwrap_or(false),
        )
        .map_err(|e| format!("{e:#}"))
    })
    .await
    .map_err(|error| format!("本地重命名任务失败: {error}"))?
}

#[tauri::command]
pub async fn fs_remove(app: AppHandle, path: String, is_dir: bool) -> Result<(), String> {
    let access = ensure_local_access(&app, &path, "删除").await?;
    tauri::async_runtime::spawn_blocking(move || {
        fs_local::remove_bound(
            access.path.to_string_lossy().as_ref(),
            is_dir,
            access.identity.as_ref(),
        )
        .map_err(|error| format!("{error:#}"))
    })
    .await
    .map_err(|error| format!("本地删除任务失败: {error}"))?
}

#[tauri::command]
pub async fn fs_create(app: AppHandle, path: String, is_dir: bool) -> Result<(), String> {
    run_local_access(&app, &path, "写入", move |access| {
        fs_local::create_bound(
            access.path.to_string_lossy().as_ref(),
            is_dir,
            access.identity.as_ref(),
        )
        .map_err(|e| format!("{e:#}"))?;
        // 用户已明确创建这个目录，后续往该目录直接写入下载文件属于同一意图，
        // 与在文件面板浏览过的目录等价，不再逐文件重复授权。
        if is_dir {
            remember_browsed_dir(&access.path);
        }
        Ok(())
    })
    .await
}

// ===== 凭据（密码加密存储）=====
// 密码不再进入 localStorage，改由这里用 DPAPI 加密后单独落盘

#[tauri::command]
pub fn quit_app(app: AppHandle) {
    app.exit(0);
}

#[tauri::command]
pub async fn clipboard_read_text(app: AppHandle) -> Result<String, String> {
    // 粘贴属于用户主动触发的操作，直接读取系统剪贴板即可；弹确认框只会打断输入。
    // 这里读到的文本不会自动发往远端，仍需用户在终端里确认提交命令。
    use tauri_plugin_clipboard_manager::ClipboardExt;
    app.clipboard().read_text().map_err(|e| e.to_string())
}

#[tauri::command]
pub fn secret_set(
    id: String,
    password: String,
    host: String,
    port: u16,
    username: String,
) -> Result<(), String> {
    let binding = crate::secrets::SecretBinding {
        host,
        port,
        username,
    };
    crate::secrets::set(&id, &password, binding).map_err(|e| format!("{e:#}"))
}

// 故意不提供 secret_get：密码只在 ssh_connect 内部由后端取用，
// 前端拿不到明文，即使渲染层被注入脚本也无法批量导出已保存密码。

#[tauri::command]
pub fn secret_remove(id: String) -> Result<(), String> {
    crate::secrets::remove(&id).map_err(|e| format!("{e:#}"))
}

#[tauri::command]
pub fn secret_has(id: String) -> bool {
    crate::secrets::has(&id)
}

#[tauri::command]
pub fn key_passphrase_set(
    id: String,
    passphrase: String,
    host: String,
    port: u16,
    username: String,
) -> Result<(), String> {
    let binding = crate::secrets::SecretBinding {
        host,
        port,
        username,
    };
    crate::secrets::set(&key_passphrase_secret_id(&id), &passphrase, binding)
        .map_err(|error| format!("{error:#}"))
}

#[tauri::command]
pub fn key_passphrase_remove(id: String) -> Result<(), String> {
    crate::secrets::remove(&key_passphrase_secret_id(&id)).map_err(|error| format!("{error:#}"))
}

#[tauri::command]
pub fn key_passphrase_has(id: String) -> bool {
    crate::secrets::has(&key_passphrase_secret_id(&id))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn local_authorization_normalizes_missing_parent_segments() {
        let root = std::env::temp_dir().join(format!("mssh-auth-{}", std::process::id()));
        let requested = root
            .join("new")
            .join("missing")
            .join("..")
            .join("..")
            .join("..")
            .join("outside");
        let normalized = normalized_local_path(requested.to_str().unwrap(), false).unwrap();
        assert!(
            !normalized
                .components()
                .any(|component| component == std::path::Component::ParentDir)
        );
        assert_eq!(
            normalized,
            std::fs::canonicalize(std::env::temp_dir())
                .unwrap()
                .join("outside")
        );
    }

    #[test]
    fn local_grant_does_not_cover_descendants_or_prefix_siblings() {
        let root = Path::new(r"C:\Users\alice");
        assert!(local_grant_matches(root, r"C:\Users\alice"));
        assert!(!local_grant_matches(
            &root.join("Downloads"),
            r"C:\Users\alice"
        ));
        assert!(!local_grant_matches(
            Path::new(r"C:\Users\alice-other"),
            r"C:\Users\alice"
        ));
    }

    #[test]
    fn local_approval_is_bound_to_operation_and_file_identity() {
        let path = Path::new(r"C:\Users\alice\file.txt");
        let entry = r"local-root|写入|windows:1:2|C:\Users\alice\file.txt";
        assert!(local_approval_matches(entry, "写入", path, "windows:1:2"));
        assert!(!local_approval_matches(entry, "删除", path, "windows:1:2"));
        assert!(!local_approval_matches(entry, "写入", path, "windows:1:3"));
        assert!(!local_approval_matches(
            entry,
            "写入",
            &path.join("child"),
            "windows:1:2"
        ));
        assert!(!local_approval_matches(
            r"local-root|写入|C:\Users\alice\file.txt",
            "写入",
            path,
            "windows:1:2"
        ));
    }

    #[cfg(windows)]
    #[test]
    fn authorization_prompt_hides_windows_verbatim_prefix() {
        assert_eq!(friendly_local_path(Path::new(r"\\?\D:\")), r"D:\");
        assert_eq!(
            friendly_local_path(Path::new(r"\\?\UNC\server\share")),
            r"\\server\share"
        );
        // 旧授权记录里带的扩展前缀仍能匹配新格式
        assert!(local_grant_matches(
            Path::new(r"D:\Desktop\data.csv"),
            r"\\?\D:\Desktop\data.csv"
        ));
    }

    #[test]
    fn browsed_dir_authorizes_direct_children_only() {
        let root = std::env::temp_dir().join(format!("mssh-browsed-{}", std::process::id()));
        let nested = root.join("sub");
        std::fs::create_dir_all(&nested).unwrap();
        let canonical = std::fs::canonicalize(&root).unwrap();
        remember_browsed_dir(&canonical);
        assert!(is_browsed_parent(&canonical.join("run_info.csv")));
        assert!(is_browsed_parent(&canonical.join("new-file.txt")));
        assert!(!is_browsed_parent(&canonical.join("sub").join("deep.csv")));
        BROWSED_LOCAL_DIRS.lock().unwrap().clear();
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn local_directory_browse_is_allowed_without_prompting() {
        let root = std::env::temp_dir().join(format!("mssh-browse-{}", std::process::id()));
        std::fs::create_dir_all(&root).unwrap();
        let LocalAccessState::Ready(access) =
            local_access_state(root.to_str().unwrap(), "浏览").unwrap()
        else {
            panic!("浏览目录不应需要授权确认");
        };
        assert!(access.path.is_dir());
        let _ = std::fs::remove_dir(root);
    }

    #[test]
    fn local_mutation_needs_confirmation_with_a_stable_binding() {
        let root = std::env::temp_dir().join(format!("mssh-prompt-{}", std::process::id()));
        std::fs::create_dir_all(&root).unwrap();
        let file = root.join("report.txt");
        std::fs::write(&file, b"report").unwrap();
        let binding = match local_access_state(file.to_str().unwrap(), "删除").unwrap() {
            LocalAccessState::NeedsPrompt(access, binding) => {
                assert_eq!(access.path, normalized_local_path(file.to_str().unwrap(), false).unwrap());
                binding
            }
            LocalAccessState::Ready(_) => panic!("未浏览目录内的删除操作必须经过授权确认"),
        };
        assert!(binding.starts_with("local-root|删除|"));
        assert!(binding.ends_with("report.txt"));
        let _ = std::fs::remove_file(file);
        let _ = std::fs::remove_dir(root);
    }

    #[test]
    fn denied_local_access_is_cached_and_explicit_retry_clears_it() {
        let root = std::env::temp_dir().join(format!("mssh-denied-{}", std::process::id()));
        std::fs::create_dir_all(&root).unwrap();
        let absolute = normalized_local_path(root.to_str().unwrap(), true).unwrap();
        let identity = fs_local::path_identity(&absolute).unwrap().unwrap();
        let binding = local_access_binding("读取", &absolute, &identity.approval_key());
        DENIED_LOCAL_ACCESS.lock().unwrap().insert(binding.clone());

        let error = match local_access_state(root.to_str().unwrap(), "读取") {
            Err(error) => error,
            Ok(_) => panic!("已拒绝的路径不应再次进入授权确认"),
        };
        assert!(error.contains("已取消"), "拒绝后不应再次弹窗: {error}");

        clear_local_denial_unlocked(root.to_str().unwrap(), "写入").unwrap();
        assert!(
            DENIED_LOCAL_ACCESS.lock().unwrap().contains(&binding),
            " clearing a different operation must not clear this denial"
        );
        clear_local_denial_unlocked(root.to_str().unwrap(), "读取").unwrap();
        assert!(!DENIED_LOCAL_ACCESS.lock().unwrap().contains(&binding));
        let _ = std::fs::remove_dir(root);
    }

    #[cfg(unix)]
    #[test]
    fn mutation_normalization_keeps_the_final_symlink() {
        use std::os::unix::fs::symlink;
        let root = std::env::temp_dir().join(format!("mssh-link-path-{}", std::process::id()));
        std::fs::create_dir_all(&root).unwrap();
        let target = root.join("target.txt");
        let link = root.join("link.txt");
        std::fs::write(&target, b"target").unwrap();
        symlink(&target, &link).unwrap();

        let mutation = normalized_local_path(link.to_str().unwrap(), false).unwrap();
        assert_eq!(
            mutation,
            std::fs::canonicalize(&root).unwrap().join("link.txt")
        );
        assert_eq!(
            normalized_local_path(link.to_str().unwrap(), true).unwrap(),
            std::fs::canonicalize(&target).unwrap()
        );
        let _ = std::fs::remove_file(link);
        let _ = std::fs::remove_file(target);
        let _ = std::fs::remove_dir(root);
    }

    #[test]
    fn draft_dir_rejects_relative_and_accepts_absolute() {
        assert!(draft_resolve_dir("").is_ok()); // 空串 -> 应用默认私有目录
        assert!(draft_resolve_dir("  ").is_ok());
        assert!(draft_resolve_dir("drafts").is_err()); // 相对路径必须拒绝
        // 绝对路径的判定随平台不同：Windows 要带盘符，Unix 以 / 开头
        #[cfg(windows)]
        assert!(draft_resolve_dir(r"C:\some\drafts").is_ok());
        #[cfg(not(windows))]
        assert!(draft_resolve_dir("/tmp/mssh-drafts").is_ok());
    }

    #[test]
    fn draft_save_then_load_round_trip() {
        let root = std::env::temp_dir().join(format!("mssh-draft-test-{}", std::process::id()));
        let dir = root.to_string_lossy().to_string();
        let files = vec![DraftFile {
            id: "f-1".into(),
            name: "script.sh".into(),
            language: "Shell".into(),
            content: "#!/bin/bash\necho hi\n".into(),
        }];
        draft_save(dir.clone(), files.clone()).unwrap();
        let loaded = draft_load(dir.clone()).unwrap();
        assert_eq!(loaded.len(), 1);
        assert_eq!(loaded[0].id, "f-1");
        assert_eq!(loaded[0].content, files[0].content);
        // 覆盖写：再存一份，不应残留旧草稿
        draft_save(dir.clone(), vec![]).unwrap();
        assert!(draft_load(dir.clone()).unwrap().is_empty());
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn companion_ftp_uses_standard_ports_and_rejects_other_protocols() {
        assert_eq!(companion_ftp_port("ftps").unwrap(), 21);
        assert_eq!(companion_ftp_port("ftp").unwrap(), 21);
        assert_eq!(companion_ftp_port("ftps-implicit").unwrap(), 990);
        assert!(companion_ftp_port("sftp").is_err());
        assert!(companion_ftp_port("http").is_err());
    }
}
