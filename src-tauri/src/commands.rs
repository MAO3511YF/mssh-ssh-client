//! 前端 drivers/tauri.ts 实际 invoke 的命令。
//! SSH 四命令参数名与前端一一对应：config / sessionId / data / cols / rows。
//! SFTP/监控命令为本次补齐的新接口。

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter};

use crate::model::{
    ClosedPayload, DataPayload, DraftFile, FileContent, MonitorSnapshot, RemoteFileEntry,
    SessionConfig, StatusPayload,
};
use crate::ssh::EventSink;
use crate::{fs_local, monitor, sftp, ssh};

#[cfg(windows)]
fn native_confirm_owned(owner: *mut std::ffi::c_void, title: &str, message: &str) -> bool {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        IDOK, MB_ICONWARNING, MB_OKCANCEL, MB_SETFOREGROUND, MB_TOPMOST, MessageBoxW,
    };
    fn wide(value: &str) -> Vec<u16> {
        std::ffi::OsStr::new(value)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect()
    }
    let title = wide(title);
    let message = wide(message);
    let result = unsafe {
        MessageBoxW(
            owner,
            message.as_ptr(),
            title.as_ptr(),
            // 连接确认来自 Rust 后台线程：必须挂到主窗口并强制置顶/抢前台，
            // 否则弹窗会落在主窗口后面，前台看着就是一直「连接中」。
            MB_OKCANCEL | MB_ICONWARNING | MB_SETFOREGROUND | MB_TOPMOST,
        )
    };
    result == IDOK
}

#[cfg(windows)]
fn native_confirm(title: &str, message: &str) -> bool {
    native_confirm_owned(std::ptr::null_mut(), title, message)
}

/// 主窗口句柄：作为原生弹窗的 owner，弹窗才会压在主窗口上方并阻止误操作。
/// webview 还没创建或平台不支持时退回无 owner。
#[cfg(windows)]
fn app_owner_hwnd(app: &AppHandle) -> *mut std::ffi::c_void {
    use tauri::Manager;
    app.get_webview_window("main")
        .and_then(|window| window.hwnd().ok())
        .map(|hwnd| hwnd.0)
        .unwrap_or(std::ptr::null_mut())
}

#[cfg(not(windows))]
fn native_confirm(_title: &str, _message: &str) -> bool {
    false
}

#[cfg(not(windows))]
fn app_owner_hwnd(_app: &AppHandle) -> *mut std::ffi::c_void {
    std::ptr::null_mut()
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
static LOCAL_ACCESS_PROMPT_LOCK: Mutex<()> = Mutex::new(());
static DENIED_LOCAL_ACCESS: LazyLock<Mutex<HashSet<String>>> =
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

fn ensure_credential_approval(config: &SessionConfig) -> Result<Option<String>, String> {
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
    let message = format!(
        "允许 MSSH 使用{}连接 {}@{}:{} 吗？\n\n此授权只对该主机、端口、用户和凭据生效。",
        if is_private_key {
            format!("私钥 {credential}")
        } else {
            "SSH agent".to_string()
        },
        config.username,
        config.host,
        config.port,
    );
    if !native_confirm("SSH 凭据使用授权", &message) {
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
    path == Path::new(granted)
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
        path.to_string_lossy()
    )
}

fn friendly_local_path(path: &Path) -> String {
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

fn local_access_approved(operation: &str, path: &Path, identity: &str) -> Result<bool, String> {
    Ok(CREDENTIAL_APPROVALS
        .lock()
        .map_err(|_| "本地访问授权表已损坏")?
        .entries
        .iter()
        .any(|entry| local_approval_matches(entry, operation, path, identity)))
}

fn ensure_local_access(path: &str, operation: &str) -> Result<LocalAccess, String> {
    let follow_final = matches!(operation, "读取" | "浏览");
    let absolute = normalized_local_path(path, follow_final)?;
    let identity = fs_local::path_identity(&absolute).map_err(|error| error.to_string())?;
    if operation == "浏览" {
        return Ok(LocalAccess {
            path: absolute,
            identity,
        });
    }
    let identity_key = identity
        .as_ref()
        .map(fs_local::FileIdentity::approval_key)
        .unwrap_or_else(|| "missing".into());
    let binding = local_access_binding(operation, &absolute, &identity_key);
    let _prompt_guard = LOCAL_ACCESS_PROMPT_LOCK
        .lock()
        .map_err(|_| "本地授权队列已损坏")?;
    if DENIED_LOCAL_ACCESS
        .lock()
        .map_err(|_| "本地授权拒绝表已损坏")?
        .contains(&binding)
    {
        return Err("用户已取消该路径的本地文件访问授权".into());
    }
    if local_access_approved(operation, &absolute, &identity_key)? {
        return Ok(LocalAccess {
            path: absolute,
            identity,
        });
    }
    if !native_confirm(
        "本地文件访问授权",
        &format!(
            "允许 MSSH 对以下路径执行{operation}操作吗？\n\n{}",
            friendly_local_path(&absolute)
        ),
    ) {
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
    Ok(LocalAccess {
        path: absolute,
        identity,
    })
}

pub fn clear_local_denial(path: &str, operation: &str) -> Result<(), String> {
    if !matches!(operation, "浏览" | "读取" | "写入" | "重命名" | "删除") {
        return Err("未知的本地文件操作".into());
    }
    let absolute = normalized_local_path(path, matches!(operation, "浏览" | "读取"))?;
    let _prompt_guard = LOCAL_ACCESS_PROMPT_LOCK
        .lock()
        .map_err(|_| "本地授权队列已损坏")?;
    let path = absolute.to_string_lossy();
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
            granted_operation != operation || root != path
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

    fn confirm_host_key(&self, host: &str, port: u16, fingerprint: &str, changed: bool) -> bool {
        confirm_host_key_dialog(&self.0, host, port, fingerprint, changed)
    }
}

/// 主机指纹确认弹窗（正式连接与测试连接共用）。弹窗挂在主窗口上并强制置顶，
/// 避免确认框落在主窗口后面让用户以为连接卡死。
fn confirm_host_key_dialog(
    app: &AppHandle,
    host: &str,
    port: u16,
    fingerprint: &str,
    changed: bool,
) -> bool {
    let title = if changed {
        "SSH 主机密钥已变化"
    } else {
        "首次连接 SSH 主机"
    };
    let message = if changed {
        format!(
            "{host}:{port} 的主机密钥与 known_hosts 记录不一致。\n新指纹：{fingerprint}\n\n这可能表示服务器重装，也可能是中间人攻击。仍要信任并继续吗？"
        )
    } else {
        format!(
            "首次连接 {host}:{port}。\n主机指纹：{fingerprint}\n\n请核对指纹后决定是否信任。"
        )
    };
    native_confirm_owned(app_owner_hwnd(app), title, &message)
}

/// 测试连接专用：事件静默，但主机指纹确认走与正式连接相同的原生弹窗，
/// 避免首次测试新主机时只能得到「当前流程不显示确认对话框」而无从下手。
struct TestSink(AppHandle);

impl EventSink for TestSink {
    fn status(&self, _session_id: &str, _generation: u64, _status: &str, _message: Option<String>) {
    }
    fn data(&self, _session_id: &str, _generation: u64, _data: &str) {}
    fn closed(&self, _session_id: &str, _generation: u64) {}
    fn host_key_prompt_available(&self) -> bool {
        true
    }
    fn confirm_host_key(&self, host: &str, port: u16, fingerprint: &str, changed: bool) -> bool {
        confirm_host_key_dialog(&self.0, host, port, fingerprint, changed)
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

#[tauri::command]
pub async fn ssh_connect(app: AppHandle, mut config: SessionConfig) -> Result<(), String> {
    let sink = Arc::new(TauriSink(app));

    fill_stored_password(&mut config)?;
    if let Some(path) = ensure_credential_approval(&config)? {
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
    if let Some(path) = ensure_credential_approval(&config)? {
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

// ===== 本地文件系统 =====

async fn run_local_access<T, F>(path: &str, operation: &str, action: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce(LocalAccess) -> Result<T, String> + Send + 'static,
{
    let path = path.to_string();
    let operation = operation.to_string();
    tauri::async_runtime::spawn_blocking(move || {
        let access = ensure_local_access(&path, &operation)?;
        action(access)
    })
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
    tauri::async_runtime::spawn_blocking(move || clear_local_denial(&path, &operation))
        .await
        .map_err(|error| format!("本地授权任务失败: {error}"))?
}

#[tauri::command]
pub async fn fs_exists(path: String) -> Result<bool, String> {
    run_local_access(&path, "浏览", |access| {
        Ok(fs_local::exists_bound(
            access.path.to_string_lossy().as_ref(),
            access.identity.as_ref(),
        ))
    })
    .await
}

#[tauri::command]
pub async fn fs_list(path: String) -> Result<Vec<RemoteFileEntry>, String> {
    run_local_access(&path, "浏览", |access| {
        fs_local::list_bound(
            access.path.to_string_lossy().as_ref(),
            access.identity.as_ref(),
        )
        .map_err(|e| format!("{e:#}"))
    })
    .await
}

#[tauri::command]
pub async fn fs_read(path: String) -> Result<FileContent, String> {
    run_local_access(&path, "读取", |access| {
        fs_local::read_bound(
            access.path.to_string_lossy().as_ref(),
            access.identity.as_ref(),
        )
        .map_err(|e| format!("{e:#}"))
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
pub async fn fs_write(path: String, data: String, create_new: Option<bool>) -> Result<u64, String> {
    run_local_access(&path, "写入", move |access| {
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
pub async fn fs_rename(from: String, to: String, overwrite: Option<bool>) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let from = ensure_local_access(&from, "重命名")
            .map_err(|error| format!("重命名源授权失败: {error}"))?;
        let to = ensure_local_access(&to, "写入")
            .map_err(|error| format!("重命名目标授权失败: {error}"))?;
        fs_local::rename_bound(
            from.path.to_string_lossy().as_ref(),
            to.path.to_string_lossy().as_ref(),
            from.identity.as_ref(),
            to.identity.as_ref(),
            overwrite.unwrap_or(false),
        )
        .map_err(|e| format!("{e:#}"))
    })
    .await
    .map_err(|error| format!("本地重命名任务失败: {error}"))?
}

#[tauri::command]
pub async fn fs_remove(path: String, is_dir: bool) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let access = ensure_local_access(&path, "删除")?;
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
pub async fn fs_create(path: String, is_dir: bool) -> Result<(), String> {
    run_local_access(&path, "写入", move |access| {
        fs_local::create_bound(
            access.path.to_string_lossy().as_ref(),
            is_dir,
            access.identity.as_ref(),
        )
        .map_err(|e| format!("{e:#}"))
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
    if !native_confirm(
        "剪贴板读取授权",
        "允许 MSSH 本次读取系统剪贴板文本用于粘贴吗？",
    ) {
        return Err("用户取消本次剪贴板读取".into());
    }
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
    }

    #[test]
    fn local_directory_browse_is_allowed_without_prompting() {
        let root = std::env::temp_dir().join(format!("mssh-browse-{}", std::process::id()));
        std::fs::create_dir_all(&root).unwrap();
        let access = ensure_local_access(root.to_str().unwrap(), "浏览").unwrap();
        assert!(access.path.is_dir());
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

        let error = ensure_local_access(root.to_str().unwrap(), "读取").unwrap_err();
        assert!(error.contains("已取消"), "拒绝后不应再次弹窗: {error}");

        clear_local_denial(root.to_str().unwrap(), "写入").unwrap();
        assert!(
            DENIED_LOCAL_ACCESS.lock().unwrap().contains(&binding),
            " clearing a different operation must not clear this denial"
        );
        clear_local_denial(root.to_str().unwrap(), "读取").unwrap();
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
}
