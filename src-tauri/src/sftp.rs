//! SFTP 子系统：在已有 SSH 会话上开子通道，完成目录/文件操作。
//!
//! 每次调用建立临时 SftpSession，操作完成后关闭并释放子通道。
//! 子通道数据经过 russh 的通道 receiver 直接交给 SftpSession，
//! 不会进入终端（ssh.rs 的 RoutingState 已按通道过滤 Handler 回调）。

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, Mutex, Weak};
use std::time::UNIX_EPOCH;

use anyhow::{Context, Result};
use base64::Engine;
use base64::engine::general_purpose::STANDARD as B64;
use chrono::DateTime;
use russh_sftp::client::{RawSftpSession, SftpSession};
use russh_sftp::protocol::{FileAttributes, OpenFlags};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::time::{Duration, timeout};

use crate::model::{FileContent, RemoteFileEntry};
use crate::ssh;

/// 人类可读文件大小
fn human_size(bytes: u64) -> String {
    const UNITS: &[&str] = &["B", "K", "M", "G", "T"];
    let mut v = bytes as f64;
    let mut i = 0;
    while v >= 1024.0 && i < UNITS.len() - 1 {
        v /= 1024.0;
        i += 1;
    }
    if i == 0 {
        format!("{}B", bytes)
    } else if v >= 100.0 {
        format!("{:.0}{}", v, UNITS[i])
    } else {
        format!("{:.1}{}", v, UNITS[i])
    }
}

fn format_modified(secs: Option<u64>) -> String {
    match secs {
        Some(s) if s > 0 => DateTime::from_timestamp(s as i64, 0)
            .map(|d| d.format("%Y-%m-%d %H:%M").to_string())
            .unwrap_or_else(|| "—".into()),
        _ => "—".into(),
    }
}

/// 判断是否为可安全当作文本打开的文件：按扩展名 + 前 8KB 是否含 NUL。
fn looks_like_text(path: &str, data: &[u8]) -> bool {
    let text_ext = [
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
    let ext = path.rsplit('.').next().unwrap_or("").to_ascii_lowercase();
    if text_ext.contains(&ext.as_str())
        || path.ends_with("Makefile")
        || path.ends_with("Dockerfile")
    {
        return true;
    }
    let probe = &data[..data.len().min(8192)];
    !probe.contains(&0u8)
}

/// 打开一个临时 SFTP session，执行闭包后自动关闭子通道。
async fn with_sftp<F, T>(session_id: &str, expected_generation: u64, op: F) -> Result<T>
where
    F: for<'a> FnOnce(
            &'a SftpSession,
        ) -> std::pin::Pin<
            Box<dyn std::future::Future<Output = Result<T>> + Send + 'a>,
        > + Send,
{
    let (handle, routing) = ssh::session_handle_generation(session_id, expected_generation)?;
    let channel = ssh::open_subchannel(&handle, &routing).await?;
    let id = channel.id();

    // 建连与操作全部放进内部 async 块，保证任何一步失败都还能走到下面的
    // release_subchannel——否则失败的子通道 id 会永久留在路由表里（内存泄漏）
    let result = async {
        // 必须显式请求 sftp 子系统，否则服务端不会启动 SFTP 协议处理
        let sftp = timeout(Duration::from_secs(20), async {
            channel.request_subsystem(true, "sftp").await?;
            SftpSession::new(channel.into_stream())
                .await
                .with_context(|| "启动 SFTP 子系统失败（服务端可能未启用 sftp）")
        })
        .await
        .context("启动 SFTP 子系统超时")??;
        sftp.set_timeout(20);

        let out = op(&sftp).await;
        let _ = sftp.close().await;
        out
    }
    .await;

    ssh::release_subchannel(&routing, id);
    result
}

async fn with_raw_sftp<F, T>(session_id: &str, expected_generation: u64, op: F) -> Result<T>
where
    F: for<'a> FnOnce(
            &'a RawSftpSession,
            &'a HashMap<String, String>,
        ) -> std::pin::Pin<
            Box<dyn std::future::Future<Output = Result<T>> + Send + 'a>,
        > + Send,
{
    let (handle, routing) = ssh::session_handle_generation(session_id, expected_generation)?;
    let channel = ssh::open_subchannel(&handle, &routing).await?;
    let id = channel.id();
    let result = async {
        let (sftp, extensions) = timeout(Duration::from_secs(20), async {
            channel.request_subsystem(true, "sftp").await?;
            let sftp = RawSftpSession::new(channel.into_stream());
            let version = sftp.init().await?;
            Ok::<(RawSftpSession, HashMap<String, String>), anyhow::Error>((
                sftp,
                version.extensions,
            ))
        })
        .await
        .context("启动 SFTP 子系统超时")??;
        sftp.set_timeout(20);
        timeout(Duration::from_secs(20), op(&sftp, &extensions))
            .await
            .context("SFTP 目录读取超时")?
    }
    .await;
    ssh::release_subchannel(&routing, id);
    result
}

fn require_expanded_path(path: &str, expanded: Option<String>) -> Result<String> {
    expanded.ok_or_else(|| anyhow::anyhow!("服务器不支持展开路径: {}", path))
}

/// 把远端路径解析成服务器上的真实绝对路径（展开 ~、相对段、..、符号链接）。
/// 注意：SFTP 的 realpath 并不认识 "~"，含 ~ 的路径必须走 OpenSSH 的
/// expand-path@openssh.com 扩展，否则会把 ~ 当普通相对路径解析到根目录。
/// 不存在或非目录时由服务器返回错误——cd 跟随据此判断命令是否真的成功。
pub async fn canonicalize(
    session_id: &str,
    expected_generation: u64,
    path: &str,
) -> Result<String> {
    let path = if path.trim().is_empty() {
        ".".to_string()
    } else {
        path.to_string()
    };
    with_sftp(session_id, expected_generation, move |sftp| {
        let path = path.clone();
        Box::pin(async move {
            let real = if path == "~" || path.starts_with("~/") || path.starts_with("~\\") {
                // A tilde path is accepted only from the server's explicit
                // expand-path reply. In particular, never guess '/' from a
                // failed expansion or a generic realpath fallback.
                require_expanded_path(&path, sftp.expand_path(&path).await?)?
            } else {
                sftp.canonicalize(&path)
                    .await
                    .with_context(|| format!("路径不存在或不可访问: {}", path))?
            };
            if !real.starts_with('/')
                && !(real.len() >= 3
                    && real.as_bytes()[1] == b':'
                    && matches!(real.as_bytes()[2], b'/' | b'\\'))
            {
                anyhow::bail!("服务器返回了非绝对路径: {}", real);
            }
            Ok(real)
        })
    })
    .await
}

/// 列出远端目录（逐页读取，收到上限立即停止，避免恶意服务器撑爆内存）
pub async fn list(
    session_id: &str,
    expected_generation: u64,
    path: &str,
) -> Result<Vec<RemoteFileEntry>> {
    let path = if path.trim().is_empty() {
        ".".to_string()
    } else {
        path.to_string()
    };
    with_raw_sftp(session_id, expected_generation, move |sftp, _extensions| {
        let path = path.clone();
        Box::pin(async move {
            let handle = sftp
                .opendir(&path)
                .await
                .with_context(|| format!("读取目录失败: {}", path))?
                .handle;
            let result = async {
                let mut out = Vec::new();
                let mut raw_entries = 0usize;
                let mut pages = 0usize;
                loop {
                    pages += 1;
                    if pages > MAX_DIR_PAGES {
                        anyhow::bail!("目录读取页数超过上限 {}", MAX_DIR_PAGES);
                    }
                    let page = match sftp.readdir(handle.as_str()).await {
                        Ok(page) => page,
                        // 客户端错误枚举未公开，EOF 状态的标准显示前缀是 Eof:
                        Err(err) if err.to_string().starts_with("Eof:") => {
                            break;
                        }
                        Err(err) => return Err(err).context("读取目录失败"),
                    };
                    raw_entries += page.files.len();
                    if raw_entries > MAX_DIR_ENTRIES {
                        anyhow::bail!("目录项超过上限 {} 条，停止读取", MAX_DIR_ENTRIES);
                    }
                    if page.files.is_empty() {
                        break;
                    }
                    for file in page.files {
                        let name = file.filename;
                        if name == "." || name == ".." {
                            continue;
                        }
                        if out.len() >= MAX_DIR_ENTRIES {
                            anyhow::bail!("目录项超过上限 {} 条，停止读取", MAX_DIR_ENTRIES);
                        }
                        let meta = file.attrs;
                        let kind = if meta.is_dir() { "dir" } else { "file" };
                        let full = if path == "/" {
                            format!("/{name}")
                        } else {
                            format!("{}/{}", path.trim_end_matches('/'), name)
                        };
                        out.push(RemoteFileEntry {
                            modified: format_modified(meta.modified().ok().map(|t| {
                                t.duration_since(UNIX_EPOCH)
                                    .map(|d| d.as_secs())
                                    .unwrap_or(0)
                            })),
                            name,
                            size: if kind == "dir" {
                                "—".into()
                            } else {
                                human_size(meta.len())
                            },
                            kind: kind.to_string(),
                            path: full,
                            content: None,
                        });
                    }
                }
                out.sort_by(|a, b| {
                    let ak = if a.kind == "dir" { 0 } else { 1 };
                    let bk = if b.kind == "dir" { 0 } else { 1 };
                    ak.cmp(&bk).then_with(|| {
                        a.name
                            .to_ascii_lowercase()
                            .cmp(&b.name.to_ascii_lowercase())
                    })
                });
                Ok(out)
            }
            .await;
            let _ = sftp.close(handle).await;
            result
        })
    })
    .await
}

/// 读取远端文件（base64 编码，避免二进制损坏）
/// 单次读取上限：编辑器/预览把整个文件读进内存，几十 MB 的日志会直接拖垮界面。
/// 超限时在真正 read 之前就拒绝，避免先分配再报错。
const MAX_READ_BYTES: u64 = 4 * 1024 * 1024;
const MAX_WRITE_BYTES: u64 = 64 * 1024 * 1024;
const MAX_DIR_ENTRIES: usize = 10_000;
const MAX_DIR_PAGES: usize = 1_000;

async fn read_with_limit(
    session_id: &str,
    expected_generation: u64,
    path: &str,
    max_bytes: u64,
) -> Result<FileContent> {
    let path = path.to_string();
    let lock_scope = ssh::session_lock_scope(session_id)?;
    with_sftp(session_id, expected_generation, move |sftp| {
        let path = path.clone();
        Box::pin(async move {
            // Never fall back to the lexical path after canonicalization fails:
            // the editor must retain the exact target that was actually opened.
            let target = sftp
                .canonicalize(&path)
                .await
                .with_context(|| format!("无法解析远程文件路径: {}", path))?;
            let lock = remote_file_lock(&lock_scope, &target);
            let _file_lock = lock.lock().await;
            let mut file = sftp
                .open(&target)
                .await
                .with_context(|| format!("读取文件失败: {}", path))?;
            let expected_len = match file.metadata().await {
                Ok(meta) => {
                    if let Some(length) = meta.size {
                        if length > max_bytes {
                            anyhow::bail!(
                                "文件 {} MB，超过上限 {} MB，不打开（可下载后本地查看）",
                                length / 1048576,
                                max_bytes / 1048576
                            );
                        }
                        Some(length)
                    } else {
                        // SFTP v3 attributes may omit size. In that case the
                        // EOF-bounded read below is the explicit unknown-length path.
                        None
                    }
                }
                Err(_) => None,
            };
            let mut data = Vec::new();
            (&mut file)
                .take(max_bytes + 1)
                .read_to_end(&mut data)
                .await
                .with_context(|| format!("读取文件失败: {}", path))?;
            if data.len() as u64 > max_bytes {
                anyhow::bail!(
                    "文件超过上限 {} MB，不打开（可下载后本地查看）",
                    max_bytes / 1048576
                );
            }
            if let Some(length) = expected_len
                && (data.len() as u64) < length
            {
                anyhow::bail!(
                    "远程文件短读：元数据声明 {} 字节，实际仅读取 {} 字节（{}）",
                    length,
                    data.len(),
                    path
                );
            }
            let _ = file.close().await;
            let is_text = looks_like_text(&target, &data);
            Ok(FileContent {
                size: data.len() as u64,
                path: target,
                content_base64: B64.encode(&data),
                is_text,
            })
        })
    })
    .await
}

pub async fn read(session_id: &str, expected_generation: u64, path: &str) -> Result<FileContent> {
    read_with_limit(session_id, expected_generation, path, MAX_READ_BYTES).await
}

pub async fn read_transfer(
    session_id: &str,
    expected_generation: u64,
    path: &str,
) -> Result<FileContent> {
    read_with_limit(session_id, expected_generation, path, MAX_WRITE_BYTES).await
}

static TEMP_SEQUENCE: AtomicU64 = AtomicU64::new(1);
static FILE_LOCKS: LazyLock<Mutex<HashMap<String, Weak<tokio::sync::Mutex<()>>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

fn remote_file_lock(session_id: &str, path: &str) -> Arc<tokio::sync::Mutex<()>> {
    let normalized = if path.as_bytes().get(1) == Some(&b':') {
        path.replace('/', "\\").to_ascii_lowercase()
    } else {
        path.to_string()
    };
    let key = format!("{session_id}\0{normalized}");
    let mut locks = FILE_LOCKS.lock().unwrap();
    locks.retain(|_, lock| lock.strong_count() > 0);
    if let Some(lock) = locks.get(&key).and_then(Weak::upgrade) {
        return lock;
    }
    let lock = Arc::new(tokio::sync::Mutex::new(()));
    locks.insert(key, Arc::downgrade(&lock));
    lock
}

fn is_sftp_not_found(error: &russh_sftp::client::error::Error) -> bool {
    let message = error.to_string().to_ascii_lowercase();
    message.contains("no such file") || message.contains("not found")
}

fn temporary_remote_path(path: &str) -> String {
    format!(
        "{}.mssh-tmp-{}-{}",
        path,
        std::process::id(),
        TEMP_SEQUENCE.fetch_add(1, Ordering::SeqCst)
    )
}

fn split_remote_parent(path: &str) -> (&str, &str) {
    let split = path.rfind('/').max(path.rfind('\\'));
    match split {
        Some(2) if path.as_bytes().get(1) == Some(&b':') => (&path[..3], &path[3..]),
        Some(index) if index > 0 => (&path[..index], &path[index + 1..]),
        Some(0) => ("/", &path[1..]),
        _ => (".", path),
    }
}

trait CanonicalizingSftp {
    async fn canonicalize_path(
        &self,
        path: &str,
    ) -> Result<String, russh_sftp::client::error::Error>;
}

impl CanonicalizingSftp for SftpSession {
    async fn canonicalize_path(
        &self,
        path: &str,
    ) -> Result<String, russh_sftp::client::error::Error> {
        self.canonicalize(path).await
    }
}

impl CanonicalizingSftp for RawSftpSession {
    async fn canonicalize_path(
        &self,
        path: &str,
    ) -> Result<String, russh_sftp::client::error::Error> {
        let name = self.realpath(path).await?;
        name.files
            .into_iter()
            .next()
            .map(|file| file.filename)
            .ok_or(russh_sftp::client::error::Error::UnexpectedBehavior(
                "SFTP realpath returned no filename".into(),
            ))
    }
}

async fn resolve_link_path<S: CanonicalizingSftp>(sftp: &S, path: &str) -> Result<String> {
    let drive_root = path.len() >= 3
        && path.as_bytes()[0].is_ascii_alphabetic()
        && path.as_bytes()[1] == b':'
        && matches!(path.as_bytes()[2], b'/' | b'\\')
        && path.as_bytes()[3..]
            .iter()
            .all(|separator| matches!(separator, b'/' | b'\\'));
    if path == "/" || drive_root {
        return sftp
            .canonicalize_path(path)
            .await
            .with_context(|| format!("无法解析路径: {}", path));
    }
    let (parent, name) = split_remote_parent(path);
    let parent = sftp
        .canonicalize_path(parent)
        .await
        .with_context(|| format!("无法解析父目录: {}", parent))?;
    let separator = if parent.len() >= 3 && parent.as_bytes()[1] == b':' {
        '\\'
    } else {
        '/'
    };
    let target = format!(
        "{}{}{}",
        parent.trim_end_matches(['/', '\\']),
        separator,
        name
    );
    if !target.starts_with('/')
        && !(target.len() >= 3
            && target.as_bytes()[1] == b':'
            && matches!(target.as_bytes()[2], b'/' | b'\\'))
    {
        anyhow::bail!("服务器返回了非绝对路径: {}", target);
    }
    Ok(target)
}

async fn resolve_remote_target<S: CanonicalizingSftp>(sftp: &S, path: &str) -> Result<String> {
    let target = match sftp.canonicalize_path(path).await {
        Ok(path) => path,
        Err(_) => {
            let (parent, name) = split_remote_parent(path);
            let parent = sftp
                .canonicalize_path(parent)
                .await
                .with_context(|| format!("无法解析目标目录: {}", parent))?;
            let separator = if parent.len() >= 3 && parent.as_bytes()[1] == b':' {
                '\\'
            } else {
                '/'
            };
            format!(
                "{}{}{}",
                parent.trim_end_matches(['/', '\\']),
                separator,
                name
            )
        }
    };
    if !target.starts_with('/')
        && !(target.len() >= 3
            && target.as_bytes()[1] == b':'
            && matches!(target.as_bytes()[2], b'/' | b'\\'))
    {
        anyhow::bail!("服务器返回了非绝对路径: {}", target);
    }
    Ok(target)
}

fn replacement_metadata(original: Option<FileAttributes>, len: u64) -> FileAttributes {
    let mut metadata = original.unwrap_or_else(|| FileAttributes {
        permissions: Some(0o600),
        ..FileAttributes::default()
    });
    metadata.size = Some(len);
    // Replacing content must not roll the modification time back to the old
    // value. Preserve ownership and mode only; atime/mtime stay omitted.
    metadata.atime = None;
    metadata.mtime = None;
    metadata
}

/// 写入远端文件（前端上传/编辑器保存都走这里）
///
/// 不能直接用 `SftpSession::write`：它内部只带 `OpenFlags::WRITE`，既不会创建新文件
/// （保存新脚本时必然 NoSuchFile），也不会截断旧内容（改短的文件尾部会残留旧字节）。
pub async fn write(
    session_id: &str,
    expected_generation: u64,
    path: &str,
    data_b64: &str,
) -> Result<u64> {
    let path = path.to_string();
    let lock_scope = ssh::session_lock_scope(session_id)?;
    let max_encoded = MAX_WRITE_BYTES.div_ceil(3) * 4;
    if data_b64.len() as u64 > max_encoded {
        anyhow::bail!("文件超过上限 {} MB，不上传", MAX_WRITE_BYTES / 1048576);
    }
    let bytes = B64
        .decode(data_b64)
        .map_err(|e| anyhow::anyhow!("文件内容 base64 解码失败: {}", e))?;
    if bytes.len() as u64 > MAX_WRITE_BYTES {
        anyhow::bail!("文件超过上限 {} MB，不上传", MAX_WRITE_BYTES / 1048576);
    }
    let len = bytes.len() as u64;
    with_sftp(session_id, expected_generation, move |sftp| {
        let path = path.clone();
        let bytes = bytes.clone();
        Box::pin(async move {
            // Name the final directory entry, not whatever a final symlink
            // currently references. The editor passes the canonical target it
            // opened; a retargeted original link therefore cannot redirect save.
            let target = resolve_link_path(sftp, &path).await?;
            let lock = remote_file_lock(&lock_scope, &target);
            let _file_lock = lock.lock().await;
            let metadata = match sftp.symlink_metadata(&target).await {
                Ok(metadata) => {
                    if metadata.is_symlink() {
                        anyhow::bail!(
                            "远端目标是符号链接，拒绝通过编辑器或覆盖上传改写: {}",
                            target
                        );
                    }
                    if metadata.permissions.is_some() && !metadata.is_regular() {
                        anyhow::bail!("远端目标不是常规文件，拒绝写入: {}", target);
                    }
                    Some(metadata)
                }
                Err(error) if is_sftp_not_found(&error) => None,
                Err(error) => {
                    return Err(error).with_context(|| format!("无法检查远端目标: {}", target));
                }
            };
            let tmp = temporary_remote_path(&target);
            let mut file = sftp
                .open_with_flags(
                    &tmp,
                    OpenFlags::WRITE | OpenFlags::CREATE | OpenFlags::EXCLUDE,
                )
                .await
                .with_context(|| format!("无法创建临时文件 {}（目录不存在或没有写权限）", tmp))?;
            let result = async {
                // SFTP v3 OPEN cannot carry a creation mode. Restrict the
                // already-exclusive temp handle before writing any content.
                file.set_metadata(FileAttributes {
                    permissions: Some(0o600),
                    ..FileAttributes::default()
                })
                .await
                .with_context(|| format!("无法将远端临时文件设为仅所有者可读写: {}", tmp))?;
                file.write_all(&bytes)
                    .await
                    .with_context(|| format!("写入文件失败: {}", path))?;
                // Apply preserved mode/ownership through the still-open temp
                // handle, not a second path lookup. Timestamps stay omitted.
                file.set_metadata(replacement_metadata(metadata, len))
                    .await
                    .with_context(|| format!("保留文件权限/所有权失败: {}", path))?;
                file.close()
                    .await
                    .with_context(|| format!("关闭文件失败: {}", path))?;
                sftp.rename(&tmp, &target)
                    .await
                    .with_context(|| format!("替换文件失败: {}", path))?;
                Ok::<(), anyhow::Error>(())
            }
            .await;
            if result.is_err() {
                let _ = sftp.remove_file(&tmp).await;
            }
            result?;
            Ok(len)
        })
    })
    .await
}

pub async fn write_new(
    session_id: &str,
    expected_generation: u64,
    path: &str,
    data_b64: &str,
) -> Result<u64> {
    let path = path.to_string();
    let lock_scope = ssh::session_lock_scope(session_id)?;
    let max_encoded = MAX_WRITE_BYTES.div_ceil(3) * 4;
    if data_b64.len() as u64 > max_encoded {
        anyhow::bail!("文件超过上限 {} MB，不上传", MAX_WRITE_BYTES / 1048576);
    }
    let bytes = B64
        .decode(data_b64)
        .map_err(|e| anyhow::anyhow!("文件内容 base64 解码失败: {}", e))?;
    if bytes.len() as u64 > MAX_WRITE_BYTES {
        anyhow::bail!("文件超过上限 {} MB，不上传", MAX_WRITE_BYTES / 1048576);
    }
    let len = bytes.len() as u64;
    with_sftp(session_id, expected_generation, move |sftp| {
        let path = path.clone();
        let bytes = bytes.clone();
        Box::pin(async move {
            let target = resolve_link_path(sftp, &path).await?;
            let lock = remote_file_lock(&lock_scope, &target);
            let _file_lock = lock.lock().await;
            let mut file = match sftp
                .open_with_flags(
                    &target,
                    OpenFlags::WRITE | OpenFlags::CREATE | OpenFlags::EXCLUDE,
                )
                .await
            {
                Ok(file) => file,
                Err(error) => {
                    if sftp.symlink_metadata(&target).await.is_ok() {
                        anyhow::bail!("远端文件已存在，默认上传拒绝覆盖: {}", path);
                    }
                    return Err(error).with_context(|| format!("文件无法新建: {}", path));
                }
            };
            let result = async {
                file.set_metadata(FileAttributes {
                    permissions: Some(0o600),
                    ..FileAttributes::default()
                })
                .await
                .with_context(|| format!("无法将新建远端文件设为仅所有者可读写: {}", path))?;
                file.write_all(&bytes)
                    .await
                    .with_context(|| format!("写入文件失败: {}", path))?;
                file.close()
                    .await
                    .with_context(|| format!("关闭文件失败: {}", path))?;
                Ok::<(), anyhow::Error>(())
            }
            .await;
            if result.is_err() {
                let _ = sftp.remove_file(&target).await;
            }
            result?;
            Ok(len)
        })
    })
    .await
}

/// 重命名 / 移动。默认拒绝已有目标；只有显式 overwrite 才允许替换常规目录项。
pub async fn rename(
    session_id: &str,
    expected_generation: u64,
    from: &str,
    to: &str,
    overwrite: bool,
) -> Result<()> {
    let (from, to) = (from.to_string(), to.to_string());
    let lock_scope = ssh::session_lock_scope(session_id)?;
    with_raw_sftp(session_id, expected_generation, move |sftp, extensions| {
        let (from, to) = (from.clone(), to.clone());
        Box::pin(async move {
            let from_link = resolve_link_path(sftp, &from).await?;
            let to_link = resolve_link_path(sftp, &to).await?;
            if from_link == to_link {
                return Ok(());
            }
            let mut lock_paths = vec![from_link.clone(), to_link.clone()];
            if let Ok(target) = resolve_remote_target(sftp, &from_link).await {
                lock_paths.push(target);
            }
            if let Ok(target) = resolve_remote_target(sftp, &to_link).await {
                lock_paths.push(target);
            }
            lock_paths.sort_by_key(|path| path.replace('/', "\\").to_ascii_lowercase());
            lock_paths.dedup();
            let locks: Vec<_> = lock_paths
                .iter()
                .map(|path| remote_file_lock(&lock_scope, path))
                .collect();
            let mut _guards = Vec::new();
            for lock in &locks {
                _guards.push(lock.lock().await);
            }

            match sftp.lstat(&to_link).await {
                Ok(metadata) => {
                    if metadata.attrs.is_symlink() {
                        anyhow::bail!("重命名目标是符号链接，拒绝覆盖: {}", to_link);
                    }
                    if !overwrite {
                        anyhow::bail!("重命名目标已存在，默认拒绝覆盖: {}", to_link);
                    }
                }
                Err(error) if is_sftp_not_found(&error) => {}
                Err(error) => {
                    return Err(error).with_context(|| format!("无法检查重命名目标: {}", to_link));
                }
            }

            if !overwrite && extensions.contains_key("posix-rename@openssh.com") {
                // OpenSSH's extension performs a server-side no-replace rename,
                // closing the race between the lstat above and SSH_FXP_RENAME.
                let payload = russh_sftp::ser::to_bytes(&(&from_link, &to_link))?;
                match sftp
                    .extended("posix-rename@openssh.com", payload.to_vec())
                    .await?
                {
                    russh_sftp::protocol::Packet::Status(status)
                        if status.status_code == russh_sftp::protocol::StatusCode::Ok =>
                    {
                        return Ok(());
                    }
                    russh_sftp::protocol::Packet::Status(status) => {
                        anyhow::bail!("远端无覆盖重命名失败: {}", status.error_message);
                    }
                    _ => anyhow::bail!("服务器返回了无效的无覆盖重命名响应"),
                }
            }

            // Servers without posix-rename get the conservative lstat guard
            // above; standard SFTP has no atomic no-replace rename primitive.
            sftp.rename(&from_link, &to_link)
                .await
                .with_context(|| format!("重命名失败: {} → {}", from, to))?;
            Ok(())
        })
    })
    .await
}

/// 删除文件或空目录
pub async fn remove(
    session_id: &str,
    expected_generation: u64,
    path: &str,
    is_dir: bool,
) -> Result<()> {
    let path = path.to_string();
    let lock_scope = ssh::session_lock_scope(session_id)?;
    with_sftp(session_id, expected_generation, move |sftp| {
        let path = path.clone();
        Box::pin(async move {
            let link = resolve_link_path(sftp, &path).await?;
            let mut lock_paths = vec![link.clone()];
            if let Ok(target) = resolve_remote_target(sftp, &link).await {
                lock_paths.push(target);
            }
            lock_paths.sort_by_key(|path| path.replace('/', "\\").to_ascii_lowercase());
            lock_paths.dedup();
            let locks: Vec<_> = lock_paths
                .iter()
                .map(|path| remote_file_lock(&lock_scope, path))
                .collect();
            let mut _guards = Vec::new();
            for lock in &locks {
                _guards.push(lock.lock().await);
            }
            let result = if is_dir {
                sftp.remove_dir(&link).await
            } else {
                sftp.remove_file(&link).await
            };
            result.with_context(|| format!("删除失败: {}", path))?;
            Ok(())
        })
    })
    .await
}

/// 新建文件（空内容）或目录
pub async fn create(
    session_id: &str,
    expected_generation: u64,
    path: &str,
    is_dir: bool,
) -> Result<()> {
    let path = path.to_string();
    let lock_scope = ssh::session_lock_scope(session_id)?;
    with_sftp(session_id, expected_generation, move |sftp| {
        let path = path.clone();
        Box::pin(async move {
            let target = resolve_link_path(sftp, &path).await?;
            let lock = remote_file_lock(&lock_scope, &target);
            let _file_lock = lock.lock().await;
            if is_dir {
                sftp.create_dir(&target)
                    .await
                    .with_context(|| format!("新建目录失败: {}", path))?;
            } else {
                let mut file = sftp
                    .open_with_flags(
                        &target,
                        OpenFlags::CREATE | OpenFlags::EXCLUDE | OpenFlags::WRITE,
                    )
                    .await
                    .with_context(|| format!("新建文件失败: {}", path))?;
                let _ = file.shutdown().await;
            }
            Ok(())
        })
    })
    .await
}

/// 创建空文件（保留给未来扩展，当前 create 已覆盖）
#[allow(dead_code)]
fn _assert_send() {
    fn assert_send<T: Send>() {}
    assert_send::<RemoteFileEntry>();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn chrooted_home_requires_an_explicit_expand_path_reply() {
        assert_eq!(require_expanded_path("~", Some("/".into())).unwrap(), "/");
        assert!(require_expanded_path("~", None).is_err());
    }

    #[test]
    fn windows_drive_root_children_keep_the_root_separator() {
        assert_eq!(split_remote_parent(r"C:\file.txt"), (r"C:\", "file.txt"));
        assert_eq!(split_remote_parent("C:/file.txt"), ("C:/", "file.txt"));
        assert_eq!(split_remote_parent("/file.txt"), ("/", "file.txt"));
        assert_eq!(
            split_remote_parent("/srv/app/file.txt"),
            ("/srv/app", "file.txt")
        );
    }

    #[test]
    fn replacement_preserves_mode_and_owner_but_not_timestamps() {
        let original = FileAttributes {
            size: Some(99),
            uid: Some(1234),
            user: Some("alice".into()),
            gid: Some(2345),
            group: Some("staff".into()),
            permissions: Some(0o100640),
            atime: Some(10),
            mtime: Some(20),
        };
        let preserved = replacement_metadata(Some(original), 7);
        assert_eq!(preserved.size, Some(7));
        assert_eq!(preserved.uid, Some(1234));
        assert_eq!(preserved.user.as_deref(), Some("alice"));
        assert_eq!(preserved.gid, Some(2345));
        assert_eq!(preserved.group.as_deref(), Some("staff"));
        assert_eq!(preserved.permissions, Some(0o100640));
        assert_eq!(preserved.atime, None);
        assert_eq!(preserved.mtime, None);
    }

    #[test]
    fn new_replacement_temp_defaults_to_owner_only_permissions() {
        let metadata = replacement_metadata(None, 0);
        assert_eq!(metadata.permissions, Some(0o600));
        assert_eq!(metadata.atime, None);
        assert_eq!(metadata.mtime, None);
    }
}
