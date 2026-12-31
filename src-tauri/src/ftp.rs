//! 独立 FTP 会话与文件操作。
//!
//! FTP 与 SSH/SFTP 是两套协议：这里维护真实的 FTP 控制连接，文件面板通过
//! 同一组前端接口操作它。每条控制连接一次只执行一个命令，因此用异步互斥锁
//! 串行化目录读取和传输，避免数据连接互相踩踏。

use std::collections::HashMap;
use std::sync::{Arc, LazyLock};
use std::time::Duration;

use anyhow::{Context, Result, anyhow, bail};
use base64::Engine;
use base64::engine::general_purpose::STANDARD as B64;
use chrono::NaiveDateTime;
use suppaftp::tokio::{AsyncRustlsConnector, AsyncRustlsFtpStream as AsyncFtpStream};
use suppaftp::tokio_rustls::{TlsConnector, rustls};
use suppaftp::types::FileType;
use tokio::io::AsyncReadExt;
use tokio::sync::{Mutex, MutexGuard};
use tokio::time::timeout;

use crate::model::{FileContent, RemoteFileEntry, SessionConfig};
use crate::ssh::EventSink;

const CONNECT_TIMEOUT: Duration = Duration::from_secs(20);
const COMMAND_TIMEOUT: Duration = Duration::from_secs(20);
const TRANSFER_TIMEOUT: Duration = Duration::from_secs(120);
const MAX_FILE_BYTES: u64 = 64 * 1024 * 1024;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum FtpSecurity {
    Plain,
    ExplicitTls,
    ImplicitTls,
}

impl FtpSecurity {
    fn label(self) -> &'static str {
        match self {
            Self::Plain => "FTP",
            Self::ExplicitTls => "FTPS（显式 TLS）",
            Self::ImplicitTls => "FTPS（隐式 TLS）",
        }
    }
}

fn ftp_security(config: &SessionConfig) -> Result<FtpSecurity> {
    match config.protocol.as_deref().unwrap_or("ftp") {
        "ftp" => Ok(FtpSecurity::Plain),
        "ftps" => Ok(FtpSecurity::ExplicitTls),
        "ftps-implicit" => Ok(FtpSecurity::ImplicitTls),
        other => bail!("不支持的 FTP 协议模式: {other}"),
    }
}

#[derive(Clone)]
struct FtpSession {
    generation: u64,
    home: String,
    stream: Arc<Mutex<AsyncFtpStream>>,
}

static SESSIONS: LazyLock<Mutex<HashMap<String, FtpSession>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

#[derive(Default)]
struct Lifecycle {
    latest: HashMap<String, u64>,
    cancelled: HashMap<String, u64>,
}

/// 与 SSH 会话相同：只允许最新代次落库，已断开的代次即使连接稍后才完成也不能复活。
static LIFECYCLE: LazyLock<Mutex<Lifecycle>> = LazyLock::new(|| Mutex::new(Lifecycle::default()));

fn human_size(bytes: u64) -> String {
    const UNITS: &[&str] = &["B", "K", "M", "G", "T"];
    let mut value = bytes as f64;
    let mut unit = 0;
    while value >= 1024.0 && unit < UNITS.len() - 1 {
        value /= 1024.0;
        unit += 1;
    }
    if unit == 0 {
        format!("{bytes}B")
    } else if value >= 100.0 {
        format!("{value:.0}{}", UNITS[unit])
    } else {
        format!("{value:.1}{}", UNITS[unit])
    }
}

fn clean_path(path: &str) -> String {
    let mut parts = Vec::new();
    for part in path.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                parts.pop();
            }
            value => parts.push(value),
        }
    }
    if parts.is_empty() {
        "/".to_string()
    } else {
        format!("/{}", parts.join("/"))
    }
}

fn join_path(parent: &str, name: &str) -> String {
    if parent == "/" {
        format!("/{name}")
    } else {
        format!("{}/{}", parent.trim_end_matches('/'), name)
    }
}

fn parent_path(path: &str) -> &str {
    let trimmed = path.trim_end_matches('/');
    match trimmed.rfind('/') {
        Some(0) | None => "/",
        Some(index) => &trimmed[..index],
    }
}

fn resolve_path(input: &str, base: &str, home: &str) -> String {
    let value = input.trim();
    if value.is_empty() || value == "." {
        return clean_path(base);
    }
    if value == "~" {
        return clean_path(home);
    }
    if let Some(rest) = value.strip_prefix("~/") {
        return clean_path(&join_path(home, rest));
    }
    if value.starts_with('/') {
        clean_path(value)
    } else {
        clean_path(&join_path(base, value))
    }
}

fn format_modify(raw: &str) -> String {
    NaiveDateTime::parse_from_str(raw, "%Y%m%d%H%M%S")
        .map(|value| value.format("%Y-%m-%d %H:%M").to_string())
        .unwrap_or_else(|_| "—".to_string())
}

fn parse_mlsd_line(line: &str, parent: &str) -> Option<RemoteFileEntry> {
    let line = line.trim_end_matches('\r');
    let mut cursor = 0usize;
    let (name, facts_end) = loop {
        let rest = &line[cursor..];
        let equals = rest.find('=')?;
        let key = &rest[..equals];
        if key.is_empty()
            || !key
                .chars()
                .all(|ch| ch.is_ascii_alphanumeric() || ch == '-')
        {
            return None;
        }
        let semicolon = rest.find(';')?;
        let facts_end = cursor + semicolon + 1;
        cursor = facts_end;
        let after = &line[cursor..];
        let trimmed = after.trim_start_matches(|ch| ch == ' ' || ch == '\t');
        let spaces = after.len() - trimmed.len();
        let next_is_fact = trimmed
            .find('=')
            .zip(trimmed.find(';'))
            .is_some_and(|(eq, end)| {
                eq > 0
                    && eq < end
                    && trimmed[..eq]
                        .chars()
                        .all(|ch| ch.is_ascii_alphanumeric() || ch == '-')
            });
        if next_is_fact {
            cursor += spaces;
            continue;
        }
        break (trimmed, facts_end);
    };
    if name.is_empty() || name == "." || name == ".." {
        return None;
    }
    let mut kind = "file";
    let mut size = None;
    let mut modified = None;
    for fact in line[..facts_end].split(';') {
        let Some((key, value)) = fact.split_once('=') else {
            continue;
        };
        match key.to_ascii_lowercase().as_str() {
            "type" => {
                let lower = value.to_ascii_lowercase();
                kind = if lower == "dir" || lower == "cdir" || lower == "pdir" {
                    "dir"
                } else {
                    "file"
                };
            }
            "size" => size = value.parse::<u64>().ok(),
            "modify" => modified = Some(format_modify(value)),
            _ => {}
        }
    }
    Some(RemoteFileEntry {
        name: name.to_string(),
        size: if kind == "dir" {
            "—".to_string()
        } else {
            size.map(human_size).unwrap_or_else(|| "—".to_string())
        },
        modified: modified.unwrap_or_else(|| "—".to_string()),
        kind: kind.to_string(),
        path: join_path(parent, name),
        content: None,
    })
}

fn parse_list_line(line: &str, parent: &str) -> Option<RemoteFileEntry> {
    let line = line.trim_end_matches('\r');
    if line.trim().is_empty() || line.starts_with("total ") {
        return None;
    }

    // Unix `ls -l` style: mode links owner group size month day time/year name
    let fields: Vec<&str> = line.split_whitespace().collect();
    if fields.len() >= 9 {
        let mode = fields[0];
        if mode.starts_with('-')
            || mode.starts_with('d')
            || mode.starts_with('l')
            || mode.starts_with('b')
            || mode.starts_with('c')
        {
            let size = fields[4].parse::<u64>().ok();
            let kind = if mode.starts_with('d') { "dir" } else { "file" };
            let mut name = fields[8..].join(" ");
            if mode.starts_with('l')
                && let Some((link, _)) = name.rsplit_once(" -> ")
            {
                name = link.to_string();
            }
            if name == "." || name == ".." || name.is_empty() {
                return None;
            }
            return Some(RemoteFileEntry {
                name: name.clone(),
                size: if kind == "dir" {
                    "—".to_string()
                } else {
                    size.map(human_size).unwrap_or_else(|| "—".to_string())
                },
                modified: format!("{} {}", fields[5], fields[6]),
                kind: kind.to_string(),
                path: join_path(parent, &name),
                content: None,
            });
        }
    }

    // Windows/IIS FTP listing: MM-DD-YY hh:mmAM <DIR> name
    if fields.len() >= 4 {
        let marker = fields
            .iter()
            .position(|value| value.eq_ignore_ascii_case("<DIR>"));
        let kind = if marker.is_some() { "dir" } else { "file" };
        let name_start = match marker {
            Some(index) => index + 1,
            None if fields.len() >= 4 && fields[1].contains(':') => 3,
            _ => return None,
        };
        let name = fields[name_start..].join(" ");
        if name.is_empty() || name == "." || name == ".." {
            return None;
        }
        return Some(RemoteFileEntry {
            name: name.clone(),
            size: if kind == "dir" {
                "—".to_string()
            } else {
                fields
                    .get(2)
                    .and_then(|value| value.parse::<u64>().ok())
                    .map(human_size)
                    .unwrap_or_else(|| "—".to_string())
            },
            modified: if fields.len() >= 2 {
                format!("{} {}", fields[0], fields[1])
            } else {
                "—".to_string()
            },
            kind: kind.to_string(),
            path: join_path(parent, &name),
            content: None,
        });
    }
    None
}

fn parse_listing(lines: &[String], parent: &str, machine: bool) -> Vec<RemoteFileEntry> {
    let mut entries: Vec<RemoteFileEntry> = lines
        .iter()
        .filter_map(|line| {
            if machine {
                parse_mlsd_line(line, parent)
            } else {
                parse_list_line(line, parent)
            }
        })
        .collect();
    entries.sort_by(|left, right| {
        let left_dir = left.kind == "dir";
        let right_dir = right.kind == "dir";
        right_dir
            .cmp(&left_dir)
            .then_with(|| left.name.to_lowercase().cmp(&right.name.to_lowercase()))
    });
    entries
}

async fn session(session_id: &str, generation: u64) -> Result<FtpSession> {
    let sessions = SESSIONS.lock().await;
    let session = sessions
        .get(session_id)
        .cloned()
        .ok_or_else(|| anyhow!("FTP 会话不存在或已断开"))?;
    if session.generation != generation {
        bail!("FTP 会话代次已失效，请重新连接");
    }
    Ok(session)
}

async fn command<'a>(
    session: &'a FtpSession,
    description: &str,
) -> Result<MutexGuard<'a, AsyncFtpStream>> {
    let guard = timeout(COMMAND_TIMEOUT, session.stream.lock())
        .await
        .map_err(|_| anyhow!("等待 FTP 控制连接超时（{description}）"))?;
    Ok(guard)
}

#[allow(deprecated)]
fn tls_connector(extra_roots: Option<rustls::RootCertStore>) -> Result<AsyncRustlsConnector> {
    let mut roots =
        rustls::RootCertStore::from_iter(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
    if let Some(extra) = extra_roots {
        roots.extend(extra.roots);
    }
    let config = rustls::ClientConfig::builder_with_provider(Arc::new(
        rustls::crypto::ring::default_provider(),
    ))
    .with_safe_default_protocol_versions()
    .context("初始化 FTPS TLS 协议版本失败")?
    .with_root_certificates(roots)
    .with_no_client_auth();
    Ok(AsyncRustlsConnector::from(TlsConnector::from(Arc::new(
        config,
    ))))
}

async fn open_stream_with_roots(
    config: &SessionConfig,
    extra_roots: Option<rustls::RootCertStore>,
) -> Result<(AsyncFtpStream, String)> {
    let security = ftp_security(config)?;
    let label = security.label();
    let address = (config.host.as_str(), config.port);
    let mut stream = match security {
        FtpSecurity::Plain => timeout(CONNECT_TIMEOUT, AsyncFtpStream::connect(address))
            .await
            .context("连接 FTP 超时")?
            .with_context(|| format!("无法连接 FTP {}:{}", config.host, config.port))?,
        FtpSecurity::ExplicitTls => {
            let stream = timeout(CONNECT_TIMEOUT, AsyncFtpStream::connect(address))
                .await
                .context("连接 FTPS 超时")?
                .with_context(|| format!("无法连接 FTPS {}:{}", config.host, config.port))?;
            let connector = tls_connector(extra_roots)?;
            timeout(
                COMMAND_TIMEOUT,
                stream.into_secure(connector, config.host.trim()),
            )
            .await
            .context("等待 FTPS 显式 TLS 握手超时")?
            .with_context(|| {
                format!(
                    "FTPS 显式 TLS 握手失败（{}:{}，请检查服务器证书与主机名）",
                    config.host, config.port
                )
            })?
        }
        FtpSecurity::ImplicitTls => {
            let connector = tls_connector(extra_roots)?;
            timeout(
                CONNECT_TIMEOUT,
                AsyncFtpStream::connect_secure_implicit(address, connector, config.host.trim()),
            )
            .await
            .context("连接 FTPS（隐式 TLS）超时")?
            .with_context(|| {
                format!(
                    "FTPS 隐式 TLS 握手失败（{}:{}，请检查端口、服务器证书与主机名）",
                    config.host, config.port
                )
            })?
        }
    };
    let user = if config.username.trim().is_empty() {
        "anonymous"
    } else {
        config.username.as_str()
    };
    let password = config
        .password
        .as_ref()
        .map(|value| value.as_str())
        .unwrap_or("");
    timeout(COMMAND_TIMEOUT, stream.login(user, password))
        .await
        .with_context(|| format!("等待 {label} 登录超时"))?
        .with_context(|| format!("{label} 登录失败（用户 {user}）"))?;
    timeout(COMMAND_TIMEOUT, stream.transfer_type(FileType::Binary))
        .await
        .with_context(|| format!("设置 {label} 二进制传输模式超时"))?
        .with_context(|| format!("{label} 服务器拒绝二进制传输模式"))?;
    let home = timeout(COMMAND_TIMEOUT, stream.pwd())
        .await
        .with_context(|| format!("读取 {label} 初始目录超时"))?
        .unwrap_or_else(|_| "/".to_string());
    Ok((stream, clean_path(&home)))
}

async fn open_stream(config: &SessionConfig) -> Result<(AsyncFtpStream, String)> {
    open_stream_with_roots(config, None).await
}

async fn connect_with_roots(
    sink: Arc<dyn EventSink>,
    config: SessionConfig,
    extra_roots: Option<rustls::RootCertStore>,
) -> Result<()> {
    let session_id = config.id.clone();
    if session_id.len() > 256 {
        bail!("会话 id 过长");
    }
    let generation = if config.client_generation == 0 {
        1
    } else {
        config.client_generation
    };
    {
        let mut lifecycle = LIFECYCLE.lock().await;
        if generation < lifecycle.latest.get(&session_id).copied().unwrap_or(0)
            || generation <= lifecycle.cancelled.get(&session_id).copied().unwrap_or(0)
        {
            return Ok(());
        }
        lifecycle.latest.insert(session_id.clone(), generation);
    }
    sink.status(&session_id, generation, "connecting", None);
    let result = open_stream_with_roots(&config, extra_roots).await;
    match result {
        Ok((mut stream, home)) => {
            let lifecycle = LIFECYCLE.lock().await;
            if lifecycle.latest.get(&session_id).copied() != Some(generation)
                || generation <= lifecycle.cancelled.get(&session_id).copied().unwrap_or(0)
            {
                drop(lifecycle);
                let _ = timeout(COMMAND_TIMEOUT, stream.quit()).await;
                return Ok(());
            }
            let previous = {
                let mut sessions = SESSIONS.lock().await;
                sessions.insert(
                    session_id.clone(),
                    FtpSession {
                        generation,
                        home,
                        stream: Arc::new(Mutex::new(stream)),
                    },
                )
            };
            sink.status(&session_id, generation, "connected", None);
            drop(lifecycle);
            if let Some(previous) = previous {
                let _ = timeout(COMMAND_TIMEOUT, async {
                    let _ = previous.stream.lock().await.quit().await;
                })
                .await;
            }
            Ok(())
        }
        Err(error) => {
            let lifecycle = LIFECYCLE.lock().await;
            if lifecycle.latest.get(&session_id).copied() != Some(generation)
                || generation <= lifecycle.cancelled.get(&session_id).copied().unwrap_or(0)
            {
                return Ok(());
            }
            sink.status(&session_id, generation, "error", Some(format!("{error:#}")));
            Err(error)
        }
    }
}

pub async fn connect(sink: Arc<dyn EventSink>, config: SessionConfig) -> Result<()> {
    connect_with_roots(sink, config, None).await
}

pub async fn test_connection(config: &SessionConfig) -> Result<String> {
    let (mut stream, home) = open_stream(config).await?;
    let _ = stream.quit().await;
    Ok(format!(
        "{} 连接成功：{}@{}:{}，初始目录 {}",
        ftp_security(config)?.label(),
        config.username,
        config.host,
        config.port,
        home
    ))
}

pub async fn disconnect(sink: Arc<dyn EventSink>, session_id: &str, generation: u64) -> Result<()> {
    let removed = {
        let mut lifecycle = LIFECYCLE.lock().await;
        let cancelled = lifecycle
            .cancelled
            .entry(session_id.to_string())
            .or_default();
        *cancelled = (*cancelled).max(generation);
        let mut sessions = SESSIONS.lock().await;
        if sessions
            .get(session_id)
            .is_some_and(|session| session.generation == generation)
        {
            sessions.remove(session_id)
        } else {
            None
        }
    };
    if let Some(session) = removed {
        let _ = timeout(COMMAND_TIMEOUT, async {
            let mut stream = session.stream.lock().await;
            let _ = stream.quit().await;
        })
        .await;
    }
    sink.closed(session_id, generation);
    Ok(())
}

pub async fn canonicalize(
    session_id: &str,
    expected_generation: u64,
    path: &str,
) -> Result<String> {
    let session = session(session_id, expected_generation).await?;
    let mut stream = command(&session, "校验目录").await?;
    let target = resolve_path(path, &session.home, &session.home);
    if target == clean_path(&session.home) {
        return Ok(target);
    }
    let original = timeout(COMMAND_TIMEOUT, stream.pwd())
        .await
        .context("读取 FTP 当前目录超时")??;
    timeout(COMMAND_TIMEOUT, stream.cwd(&target))
        .await
        .context("切换 FTP 目录超时")?
        .with_context(|| format!("目录不存在或不可访问: {path}"))?;
    let real = timeout(COMMAND_TIMEOUT, stream.pwd())
        .await
        .context("读取 FTP 真实目录超时")?
        .unwrap_or_else(|_| target.clone());
    let _ = timeout(COMMAND_TIMEOUT, stream.cwd(&original)).await;
    Ok(clean_path(&real))
}

pub async fn list(
    session_id: &str,
    expected_generation: u64,
    path: &str,
) -> Result<Vec<RemoteFileEntry>> {
    let session = session(session_id, expected_generation).await?;
    let mut stream = command(&session, "读取目录").await?;
    let target = resolve_path(path, &session.home, &session.home);
    if let Ok(lines) = timeout(COMMAND_TIMEOUT, stream.mlsd(Some(target.as_str())))
        .await
        .context("FTP 目录读取超时")?
    {
        return Ok(parse_listing(&lines, &target, true));
    }
    let lines = timeout(COMMAND_TIMEOUT, stream.list(Some(target.as_str())))
        .await
        .context("FTP 目录读取超时")?
        .with_context(|| format!("无法读取 FTP 目录: {path}"))?;
    Ok(parse_listing(&lines, &target, false))
}

async fn read_limited(stream: &mut AsyncFtpStream, path: &str) -> Result<Vec<u8>> {
    let mut transfer = timeout(COMMAND_TIMEOUT, stream.retr_as_stream(path))
        .await
        .context("FTP 下载启动超时")?
        .with_context(|| format!("无法读取 FTP 文件: {path}"))?;
    let mut data = Vec::new();
    timeout(
        TRANSFER_TIMEOUT,
        (&mut transfer)
            .take(MAX_FILE_BYTES + 1)
            .read_to_end(&mut data),
    )
    .await
    .context("FTP 文件读取超时")?
    .with_context(|| format!("FTP 文件读取失败: {path}"))?;
    timeout(COMMAND_TIMEOUT, transfer.finish())
        .await
        .context("等待 FTP 下载完成超时")?
        .with_context(|| format!("FTP 下载未正常完成: {path}"))?;
    if data.len() as u64 > MAX_FILE_BYTES {
        bail!(
            "文件超过上限 {} MB，不打开（可下载后本地查看）",
            MAX_FILE_BYTES / 1048576
        );
    }
    Ok(data)
}

fn looks_like_text(path: &str, data: &[u8]) -> bool {
    let extension = path.rsplit('.').next().unwrap_or("").to_ascii_lowercase();
    let text_extensions = [
        "txt",
        "md",
        "rs",
        "js",
        "ts",
        "tsx",
        "jsx",
        "json",
        "yaml",
        "yml",
        "toml",
        "ini",
        "conf",
        "cfg",
        "sh",
        "bash",
        "py",
        "go",
        "java",
        "c",
        "h",
        "cpp",
        "hpp",
        "css",
        "html",
        "xml",
        "sql",
        "log",
        "csv",
        "env",
        "gitignore",
        "properties",
        "lock",
    ];
    text_extensions.contains(&extension.as_str())
        || path.ends_with("Makefile")
        || path.ends_with("Dockerfile")
        || !data[..data.len().min(8192)].contains(&0)
}

pub async fn read(session_id: &str, expected_generation: u64, path: &str) -> Result<FileContent> {
    let session = session(session_id, expected_generation).await?;
    let mut stream = command(&session, "读取文件").await?;
    let target = resolve_path(path, &session.home, &session.home);
    let data = read_limited(&mut stream, &target).await?;
    Ok(FileContent {
        path: target.clone(),
        content_base64: B64.encode(&data),
        is_text: looks_like_text(&target, &data),
        size: data.len() as u64,
    })
}

pub async fn read_transfer(
    session_id: &str,
    expected_generation: u64,
    path: &str,
) -> Result<FileContent> {
    read(session_id, expected_generation, path).await
}

async fn exists(stream: &mut AsyncFtpStream, path: &str) -> bool {
    let parent = if path == "/" {
        "/".to_string()
    } else {
        clean_path(parent_path(path))
    };
    let Some(name) = path.trim_end_matches('/').rsplit('/').next() else {
        return false;
    };
    if let Ok(Ok(lines)) = timeout(COMMAND_TIMEOUT, stream.mlsd(Some(parent.as_str()))).await {
        return parse_listing(&lines, &parent, true)
            .iter()
            .any(|entry| entry.name == name);
    }
    if let Ok(Ok(lines)) = timeout(COMMAND_TIMEOUT, stream.list(Some(parent.as_str()))).await {
        return parse_listing(&lines, &parent, false)
            .iter()
            .any(|entry| entry.name == name);
    }
    matches!(timeout(COMMAND_TIMEOUT, stream.size(path)).await, Ok(Ok(_)))
}

fn decode_upload(data_base64: &str) -> Result<Vec<u8>> {
    let max_encoded = MAX_FILE_BYTES.div_ceil(3) * 4;
    if data_base64.len() as u64 > max_encoded {
        bail!("文件超过上限 {} MB，不上传", MAX_FILE_BYTES / 1048576);
    }
    let bytes = B64
        .decode(data_base64)
        .map_err(|error| anyhow!("文件内容 base64 解码失败: {error}"))?;
    if bytes.len() as u64 > MAX_FILE_BYTES {
        bail!("文件超过上限 {} MB，不上传", MAX_FILE_BYTES / 1048576);
    }
    Ok(bytes)
}

async fn store(stream: &mut AsyncFtpStream, path: &str, bytes: &[u8]) -> Result<u64> {
    let length = bytes.len() as u64;
    let mut reader = std::io::Cursor::new(bytes);
    timeout(TRANSFER_TIMEOUT, stream.put_file(path, &mut reader))
        .await
        .context("FTP 上传超时")?
        .with_context(|| format!("FTP 写入失败: {path}"))?;
    Ok(length)
}

pub async fn write(
    session_id: &str,
    expected_generation: u64,
    path: &str,
    data_base64: &str,
) -> Result<u64> {
    let bytes = decode_upload(data_base64)?;
    let session = session(session_id, expected_generation).await?;
    let mut stream = command(&session, "上传文件").await?;
    let target = resolve_path(path, &session.home, &session.home);
    store(&mut stream, &target, &bytes).await
}

pub async fn write_new(
    session_id: &str,
    expected_generation: u64,
    path: &str,
    data_base64: &str,
) -> Result<u64> {
    let bytes = decode_upload(data_base64)?;
    let session = session(session_id, expected_generation).await?;
    let mut stream = command(&session, "上传新文件").await?;
    let target = resolve_path(path, &session.home, &session.home);
    if exists(&mut stream, &target).await {
        bail!("远端文件已存在，默认上传拒绝覆盖: {path}");
    }
    store(&mut stream, &target, &bytes).await
}

pub async fn rename(
    session_id: &str,
    expected_generation: u64,
    from: &str,
    to: &str,
    overwrite: bool,
) -> Result<()> {
    let session = session(session_id, expected_generation).await?;
    let mut stream = command(&session, "重命名").await?;
    let source = resolve_path(from, &session.home, &session.home);
    let target_path = resolve_path(to, &session.home, &session.home);
    if source == target_path {
        return Ok(());
    }
    if exists(&mut stream, &target_path).await {
        if !overwrite {
            bail!("重命名目标已存在: {to}");
        }
        let parent = clean_path(parent_path(&target_path));
        let name = target_path.rsplit('/').next().unwrap_or("");
        let is_dir = timeout(COMMAND_TIMEOUT, stream.mlsd(Some(parent.as_str())))
            .await
            .ok()
            .and_then(|result| result.ok())
            .map(|lines| parse_listing(&lines, &parent, true))
            .and_then(|entries| entries.into_iter().find(|entry| entry.name == name))
            .is_some_and(|entry| entry.kind == "dir");
        if is_dir {
            timeout(COMMAND_TIMEOUT, stream.rmdir(&target_path))
                .await
                .context("覆盖 FTP 目录超时")?
                .with_context(|| format!("覆盖 FTP 目录失败: {to}"))?;
        } else {
            timeout(COMMAND_TIMEOUT, stream.rm(&target_path))
                .await
                .context("覆盖 FTP 文件超时")?
                .with_context(|| format!("覆盖 FTP 文件失败: {to}"))?;
        }
    }
    timeout(COMMAND_TIMEOUT, stream.rename(&source, &target_path))
        .await
        .context("FTP 重命名超时")?
        .with_context(|| format!("FTP 重命名失败: {from} → {to}"))?;
    Ok(())
}

pub async fn remove(
    session_id: &str,
    expected_generation: u64,
    path: &str,
    is_dir: bool,
) -> Result<()> {
    let session = session(session_id, expected_generation).await?;
    let mut stream = command(&session, "删除").await?;
    let target = resolve_path(path, &session.home, &session.home);
    let result = if is_dir {
        timeout(COMMAND_TIMEOUT, stream.rmdir(&target)).await
    } else {
        timeout(COMMAND_TIMEOUT, stream.rm(&target)).await
    };
    result
        .context("FTP 删除超时")?
        .with_context(|| format!("删除失败: {path}"))
}

pub async fn create(
    session_id: &str,
    expected_generation: u64,
    path: &str,
    is_dir: bool,
) -> Result<()> {
    let session = session(session_id, expected_generation).await?;
    let mut stream = command(&session, "新建文件或目录").await?;
    let target = resolve_path(path, &session.home, &session.home);
    if exists(&mut stream, &target).await {
        bail!("目标已存在: {path}");
    }
    if is_dir {
        timeout(COMMAND_TIMEOUT, stream.mkdir(&target))
            .await
            .context("新建 FTP 目录超时")?
            .with_context(|| format!("新建目录失败: {path}"))?;
    } else {
        store(&mut stream, &target, &[]).await?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ssh::EventSink;

    struct TestSink;

    impl EventSink for TestSink {
        fn status(
            &self,
            _session_id: &str,
            _generation: u64,
            _status: &str,
            _message: Option<String>,
        ) {
        }
        fn data(&self, _session_id: &str, _generation: u64, _data: &str) {}
        fn closed(&self, _session_id: &str, _generation: u64) {}
    }

    fn test_session_config(protocol: &str) -> SessionConfig {
        SessionConfig {
            id: "ftp-mode-test".into(),
            client_generation: 1,
            kind: "transfer".into(),
            name: "FTP mode test".into(),
            host: "localhost".into(),
            port: 21,
            username: "test".into(),
            directory: "test".into(),
            auth_method: "password".into(),
            password: Some(zeroize::Zeroizing::new("secret".into())),
            key_passphrase: None,
            secret_id: None,
            private_key_path: None,
            protocol: Some(protocol.into()),
            local_shell: None,
            color: None,
            created_at: 0,
            trust_new_host_key: false,
            trust_changed_host_key: false,
        }
    }

    fn load_test_roots(path: &std::path::Path) -> Result<rustls::RootCertStore> {
        let file = std::fs::File::open(path)
            .with_context(|| format!("无法打开 FTPS 测试 CA 证书: {}", path.display()))?;
        let mut reader = std::io::BufReader::new(file);
        let mut roots = rustls::RootCertStore::empty();
        let mut count = 0usize;
        for cert in rustls_pemfile::certs(&mut reader) {
            roots.add(cert.context("解析 FTPS 测试 CA 证书失败")?)?;
            count += 1;
        }
        if count == 0 {
            bail!("FTPS 测试 CA 文件里没有 PEM 证书");
        }
        Ok(roots)
    }

    #[test]
    fn recognizes_ftp_and_ftps_modes() {
        let mut config = test_session_config("ftp");
        assert_eq!(ftp_security(&config).unwrap(), FtpSecurity::Plain);

        config.protocol = Some("ftps".into());
        assert_eq!(ftp_security(&config).unwrap(), FtpSecurity::ExplicitTls);

        config.protocol = Some("ftps-implicit".into());
        assert_eq!(ftp_security(&config).unwrap(), FtpSecurity::ImplicitTls);

        config.protocol = None;
        assert_eq!(ftp_security(&config).unwrap(), FtpSecurity::Plain);

        config.protocol = Some("sftp".into());
        assert!(ftp_security(&config).is_err());
        assert!(tls_connector(None).is_ok());
    }

    #[test]
    fn resolves_ftp_paths_lexically() {
        assert_eq!(resolve_path("", "/home/user", "/home/user"), "/home/user");
        assert_eq!(resolve_path("~", "/", "/home/user"), "/home/user");
        assert_eq!(
            resolve_path("~/web/../app", "/", "/home/user"),
            "/home/user/app"
        );
        assert_eq!(resolve_path("../etc", "/var/log", "/home/user"), "/var/etc");
        assert_eq!(resolve_path("/../../tmp", "/", "/home/user"), "/tmp");
        assert_eq!(join_path("/", "name"), "/name");
        assert_eq!(parent_path("/home/user/file"), "/home/user");
    }

    #[test]
    fn parses_mlsd_listing() {
        let lines = vec![
            "type=dir;modify=20261224123045; size=0; logs".to_string(),
            "type=file;size=1536;modify=20261224123045; app.conf".to_string(),
        ];
        let entries = parse_listing(&lines, "/srv", true);
        assert_eq!(entries[0].name, "logs");
        assert_eq!(entries[0].kind, "dir");
        assert_eq!(entries[1].path, "/srv/app.conf");
        assert_eq!(entries[1].size, "1.5K");
        assert_eq!(entries[1].modified, "2026-12-24 12:30");
    }

    #[test]
    fn parses_unix_and_dos_listings() {
        let unix = vec![
            "-rw-r--r-- 1 root root 42 Dec 24 12:30 hello world.txt".to_string(),
            "drwxr-xr-x 2 root root 4096 Dec 24 2026 logs".to_string(),
        ];
        let entries = parse_listing(&unix, "/srv", false);
        assert_eq!(entries[0].name, "logs");
        assert_eq!(entries[1].name, "hello world.txt");

        let dos = vec!["12-24-26  12:30PM       <DIR>          logs".to_string()];
        let entries = parse_listing(&dos, "/srv", false);
        assert_eq!(entries[0].name, "logs");
        assert_eq!(entries[0].kind, "dir");
    }

    #[tokio::test]
    #[ignore = "需要可写的真实 FTP/FTPS 服务：设置 MSSH_FTP_E2E_HOST/PORT/USER/PASSWORD；可选 PROTOCOL/CA_PEM"]
    async fn live_ftp_roundtrip() {
        async fn path_exists(session_id: &str, expected_generation: u64, path: &str) -> bool {
            let session = session(session_id, expected_generation).await.unwrap();
            let mut stream = command(&session, "test").await.unwrap();
            exists(&mut stream, path).await
        }

        let host = std::env::var("MSSH_FTP_E2E_HOST").unwrap();
        let port = std::env::var("MSSH_FTP_E2E_PORT").unwrap().parse().unwrap();
        let username = std::env::var("MSSH_FTP_E2E_USER").unwrap();
        let password = std::env::var("MSSH_FTP_E2E_PASSWORD").unwrap();
        let protocol = std::env::var("MSSH_FTP_E2E_PROTOCOL").unwrap_or_else(|_| "ftp".into());
        let extra_roots = std::env::var_os("MSSH_FTP_E2E_CA_PEM")
            .map(std::path::PathBuf::from)
            .map(|path| load_test_roots(&path))
            .transpose()
            .unwrap();
        let config = SessionConfig {
            id: "ftp-e2e".into(),
            client_generation: 7,
            kind: "transfer".into(),
            name: "FTP e2e".into(),
            host,
            port,
            username,
            directory: "test".into(),
            auth_method: "password".into(),
            password: Some(zeroize::Zeroizing::new(password)),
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
        let sink: Arc<dyn EventSink> = Arc::new(TestSink);
        connect_with_roots(sink.clone(), config.clone(), extra_roots.clone())
            .await
            .unwrap();
        let generation = config.client_generation;
        let home = canonicalize(&config.id, generation, "~").await.unwrap();
        assert!(home.starts_with('/'));

        let dir = format!(
            "{}/mssh-e2e-{}",
            home.trim_end_matches('/'),
            std::process::id()
        );
        create(&config.id, generation, &dir, true).await.unwrap();
        assert!(
            canonicalize(&config.id, generation, &dir)
                .await
                .unwrap()
                .ends_with(&format!("mssh-e2e-{}", std::process::id()))
        );
        let file = format!("{dir}/hello.txt");
        let original = b"hello from MSSH FTP\x00\xffbinary";
        let written = write_new(&config.id, generation, &file, &B64.encode(original))
            .await
            .unwrap();
        assert_eq!(written, original.len() as u64);
        assert!(
            write_new(&config.id, generation, &file, &B64.encode(b"no overwrite"))
                .await
                .is_err()
        );
        let entries = list(&config.id, generation, &dir).await.unwrap();
        let entry = entries
            .iter()
            .find(|entry| entry.name == "hello.txt")
            .unwrap();
        assert_eq!(entry.kind, "file");
        assert_eq!(entry.path, file);

        let fetched = read_transfer(&config.id, generation, &file).await.unwrap();
        assert_eq!(B64.decode(fetched.content_base64).unwrap(), original);
        let replacement = b"replaced";
        write(&config.id, generation, &file, &B64.encode(replacement))
            .await
            .unwrap();
        assert_eq!(
            B64.decode(
                read(&config.id, generation, &file)
                    .await
                    .unwrap()
                    .content_base64
            )
            .unwrap(),
            replacement
        );

        let second = format!("{dir}/second.txt");
        create(&config.id, generation, &second, false)
            .await
            .unwrap();
        assert!(
            create(&config.id, generation, &second, false)
                .await
                .is_err()
        );
        assert!(
            rename(&config.id, generation, &second, &file, false)
                .await
                .is_err()
        );
        assert!(path_exists(&config.id, generation, &file).await);
        rename(&config.id, generation, &second, &file, true)
            .await
            .unwrap();
        assert!(!path_exists(&config.id, generation, &second).await);
        assert_eq!(
            B64.decode(
                read(&config.id, generation, &file)
                    .await
                    .unwrap()
                    .content_base64
            )
            .unwrap(),
            b""
        );
        write(&config.id, generation, &file, &B64.encode(replacement))
            .await
            .unwrap();
        let renamed = format!("{dir}/renamed.txt");
        rename(&config.id, generation, &file, &renamed, false)
            .await
            .unwrap();
        assert_eq!(
            B64.decode(
                read(&config.id, generation, &renamed)
                    .await
                    .unwrap()
                    .content_base64
            )
            .unwrap(),
            replacement
        );

        remove(&config.id, generation, &renamed, false)
            .await
            .unwrap();
        assert!(!path_exists(&config.id, generation, &renamed).await);
        remove(&config.id, generation, &dir, true).await.unwrap();
        let mut newer = config.clone();
        newer.client_generation = generation + 1;
        connect_with_roots(sink.clone(), newer, extra_roots)
            .await
            .unwrap();
        assert!(
            list(&config.id, generation, &home).await.is_err(),
            "旧代次不能继续操作已经替换的 FTP 会话"
        );
        assert!(list(&config.id, generation + 1, &home).await.is_ok());
        disconnect(sink, &config.id, generation + 1).await.unwrap();
        assert!(list(&config.id, generation + 1, &home).await.is_err());
    }
}
