//! 本地文件系统访问：供文件传输面板的"本地"侧列目录、读写、重命名、删除。
//! Rust 侧直接用 std::fs/系统文件 API，不需要 @tauri-apps/plugin-fs 的前端权限。
//! 路径支持 "~" 展开为本机用户目录（Windows/Linux/macOS 通用）。

#[cfg(unix)]
use std::fs::OpenOptions;
use std::fs::{self, File};
use std::io::{self, Read, Seek, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::UNIX_EPOCH;

use anyhow::{Context, Result, bail};
use base64::Engine;
use base64::engine::general_purpose::STANDARD as B64;
use chrono::DateTime;

use crate::model::{FileContent, RemoteFileEntry};

const MAX_FILE_BYTES: u64 = 64 * 1024 * 1024;
const MAX_DIR_ENTRIES: usize = 10_000;
const MAX_DELETE_ENTRIES: usize = 10_000;
const MAX_DELETE_DEPTH: usize = 64;
const MAX_DELETE_SCAN_BYTES: u64 = 64 * 1024 * 1024;
const MAX_CREATE_DEPTH: usize = 128;
static TEMP_SEQUENCE: AtomicU64 = AtomicU64::new(1);

/// Platform file identity captured before a local-access approval is displayed.
/// Handles opened by the filesystem layer must still identify this same object.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct FileIdentity {
    #[cfg(unix)]
    dev: u64,
    #[cfg(unix)]
    ino: u64,
    #[cfg(windows)]
    volume_serial_number: u32,
    #[cfg(windows)]
    file_index: u64,
}

impl FileIdentity {
    #[cfg(unix)]
    fn from_metadata(metadata: &fs::Metadata) -> Self {
        use std::os::unix::fs::MetadataExt;
        Self {
            dev: metadata.dev(),
            ino: metadata.ino(),
        }
    }

    #[cfg(windows)]
    fn from_handle_information(
        information: &windows_sys::Win32::Storage::FileSystem::BY_HANDLE_FILE_INFORMATION,
    ) -> Self {
        Self {
            volume_serial_number: information.dwVolumeSerialNumber,
            file_index: ((information.nFileIndexHigh as u64) << 32)
                | information.nFileIndexLow as u64,
        }
    }

    pub fn approval_key(&self) -> String {
        #[cfg(unix)]
        {
            format!("unix:{}:{}", self.dev, self.ino)
        }
        #[cfg(windows)]
        {
            format!("windows:{}:{}", self.volume_serial_number, self.file_index)
        }
    }
}

#[cfg(windows)]
pub fn path_identity(path: &Path) -> Result<Option<FileIdentity>> {
    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::Storage::FileSystem::{
        BY_HANDLE_FILE_INFORMATION, CreateFileW, FILE_FLAG_BACKUP_SEMANTICS,
        FILE_FLAG_OPEN_REPARSE_POINT, FILE_READ_ATTRIBUTES, FILE_SHARE_DELETE, FILE_SHARE_READ,
        FILE_SHARE_WRITE, GetFileInformationByHandle, OPEN_EXISTING,
    };
    reject_windows_special_path(path)?;
    let filename = wide(path);
    let handle: HANDLE = unsafe {
        CreateFileW(
            filename.as_ptr(),
            FILE_READ_ATTRIBUTES,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
            std::ptr::null(),
            OPEN_EXISTING,
            FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS,
            std::ptr::null_mut(),
        )
    };
    if handle == INVALID_HANDLE_VALUE {
        let error = io::Error::last_os_error();
        if error.kind() == io::ErrorKind::NotFound {
            return Ok(None);
        }
        return Err(error).with_context(|| format!("无法检查本地路径: {}", path.display()));
    }
    let mut information = BY_HANDLE_FILE_INFORMATION::default();
    let opened = unsafe { GetFileInformationByHandle(handle, &mut information) } != 0;
    let error = io::Error::last_os_error();
    unsafe { CloseHandle(handle) };
    if !opened {
        return Err(error).with_context(|| format!("无法读取本地路径身份: {}", path.display()));
    }
    Ok(Some(FileIdentity::from_handle_information(&information)))
}

#[cfg(unix)]
pub fn path_identity(path: &Path) -> Result<Option<FileIdentity>> {
    match fs::symlink_metadata(path) {
        Ok(metadata) => Ok(Some(FileIdentity::from_metadata(&metadata))),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error).with_context(|| format!("无法检查本地路径: {}", path.display())),
    }
}

fn verify_identity(
    path: &Path,
    actual: Option<FileIdentity>,
    expected: Option<&FileIdentity>,
) -> Result<()> {
    if let Some(expected) = expected
        && actual != Some(*expected)
    {
        bail!("本地路径在授权后已被替换，拒绝访问: {}", path.display());
    }
    Ok(())
}

struct OpenedRegular {
    file: File,
    final_path: PathBuf,
    identity: FileIdentity,
}

#[cfg(unix)]
fn open_regular(
    path: &Path,
    write: bool,
    create_new: bool,
    expected: Option<&FileIdentity>,
) -> Result<OpenedRegular> {
    use std::os::unix::fs::OpenOptionsExt;

    #[cfg(any(target_os = "linux", target_os = "android"))]
    const O_NOFOLLOW: i32 = 0o400000;
    #[cfg(any(
        target_os = "macos",
        target_os = "freebsd",
        target_os = "openbsd",
        target_os = "netbsd",
        target_os = "dragonfly"
    ))]
    const O_NOFOLLOW: i32 = 0x100;
    #[cfg(not(any(
        target_os = "linux",
        target_os = "android",
        target_os = "macos",
        target_os = "freebsd",
        target_os = "openbsd",
        target_os = "netbsd",
        target_os = "dragonfly"
    )))]
    compile_error!("MSSH local no-follow opens require O_NOFOLLOW support on this Unix target");

    let mut options = OpenOptions::new();
    options.read(!write).write(write);
    // O_NONBLOCK prevents a race that swaps a checked regular file for a FIFO
    // from hanging the process. O_NOFOLLOW rejects a final-component symlink.
    options.custom_flags(O_NOFOLLOW | 0x4);
    if create_new {
        if expected.is_some() {
            bail!("新建路径在授权后已经存在: {}", path.display());
        }
        options.create_new(true).mode(0o600);
    }
    let file = options
        .open(path)
        .with_context(|| format!("打开本地文件失败: {}", path.display()))?;
    let metadata = file
        .metadata()
        .with_context(|| format!("读取文件句柄信息失败: {}", path.display()))?;
    if !metadata.is_file() {
        bail!("本地路径不是常规文件，拒绝打开: {}", path.display());
    }
    let identity = FileIdentity::from_metadata(&metadata);
    verify_identity(path, Some(identity), expected)?;
    Ok(OpenedRegular {
        file,
        final_path: path.to_path_buf(),
        identity,
    })
}

#[cfg(windows)]
fn wide(value: &Path) -> Vec<u16> {
    use std::os::windows::ffi::OsStrExt;
    value
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect()
}

#[cfg(windows)]
fn validate_windows_component(component: &str) -> Result<()> {
    if component == "." || component == ".." {
        return Ok(());
    }
    if component.ends_with(['.', ' '])
        || component.chars().any(|ch| {
            ch.is_ascii_control() || matches!(ch, '<' | '>' | ':' | '"' | '|' | '?' | '*')
        })
    {
        bail!("Windows 路径包含不安全的文件组件: {component:?}");
    }
    let stem = component
        .split('.')
        .next()
        .unwrap_or("")
        .trim_end_matches([' ', '^'])
        .to_ascii_uppercase();
    let reserved = matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || stem
            .strip_prefix("COM")
            .or_else(|| stem.strip_prefix("LPT"))
            .is_some_and(|suffix| {
                matches!(
                    suffix,
                    "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
                )
            });
    if reserved {
        bail!("Windows 路径包含保留设备名: {component:?}");
    }
    Ok(())
}

#[cfg(windows)]
fn reject_windows_special_path(path: &Path) -> Result<()> {
    let text = path.to_string_lossy();
    let upper = text.to_ascii_uppercase();
    if text.starts_with("\\\\.\\") || upper.starts_with("\\\\?\\GLOBALROOT") {
        bail!("出于安全考虑，MSSH 拒绝访问设备路径: {}", path.display());
    }
    // Canonical Windows paths may carry the harmless verbatim prefix. Strip it
    // before checking the one permitted colon (the drive separator), so a single
    // colon ADS such as file.txt:stream cannot slip through the old "::" check.
    let body = text.strip_prefix("\\\\?\\").unwrap_or(&text);
    let drive_prefix = body.as_bytes().get(1).is_some_and(|byte| *byte == b':')
        && body
            .as_bytes()
            .first()
            .is_some_and(|byte| byte.is_ascii_alphabetic());
    if body[if drive_prefix { 2 } else { 0 }..].contains(':') {
        bail!(
            "出于安全考虑，MSSH 拒绝访问 NTFS 备用数据流: {}",
            path.display()
        );
    }
    for (index, component) in body.split(['\\', '/']).enumerate() {
        if index == 0 && drive_prefix {
            continue;
        }
        validate_windows_component(component)?;
    }
    Ok(())
}

#[cfg(windows)]
fn windows_path_key(path: &Path) -> String {
    let mut text = path.to_string_lossy().replace('/', "\\");
    if text.to_ascii_uppercase().starts_with("\\\\?\\UNC\\") {
        text = format!("\\\\{}", &text[8..]);
    } else if text.to_ascii_uppercase().starts_with("\\\\?\\") {
        text = text[4..].to_string();
    }
    text.to_ascii_lowercase()
}

#[cfg(windows)]
fn verify_windows_final_path(
    handle: windows_sys::Win32::Foundation::HANDLE,
    expected: &Path,
) -> Result<PathBuf> {
    use std::os::windows::ffi::OsStringExt;
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_NAME_NORMALIZED, GetFinalPathNameByHandleW, VOLUME_NAME_DOS,
    };

    let mut buffer = vec![0u16; 32_768];
    let length = unsafe {
        GetFinalPathNameByHandleW(
            handle,
            buffer.as_mut_ptr(),
            buffer.len() as u32,
            FILE_NAME_NORMALIZED | VOLUME_NAME_DOS,
        )
    };
    if length == 0 {
        return Err(io::Error::last_os_error())
            .with_context(|| format!("无法验证已打开本地文件的最终路径: {}", expected.display()));
    }
    if length as usize >= buffer.len() {
        bail!("已打开本地文件的最终路径过长: {}", expected.display());
    }
    let actual = PathBuf::from(std::ffi::OsString::from_wide(&buffer[..length as usize]));
    if windows_path_key(&actual) != windows_path_key(expected) {
        bail!(
            "已打开本地文件的最终路径与授权路径不一致: {} != {}",
            actual.display(),
            expected.display()
        );
    }
    Ok(actual)
}

#[cfg(windows)]
fn opened_regular_from_handle(
    handle: windows_sys::Win32::Foundation::HANDLE,
    path: &Path,
    expected: Option<&FileIdentity>,
) -> Result<OpenedRegular> {
    use std::os::windows::io::FromRawHandle;
    use windows_sys::Win32::Foundation::INVALID_HANDLE_VALUE;
    use windows_sys::Win32::Storage::FileSystem::{
        BY_HANDLE_FILE_INFORMATION, FILE_ATTRIBUTE_DEVICE, FILE_ATTRIBUTE_DIRECTORY,
        FILE_ATTRIBUTE_REPARSE_POINT, FILE_TYPE_DISK, GetFileInformationByHandle, GetFileType,
    };

    if handle == INVALID_HANDLE_VALUE {
        return Err(io::Error::last_os_error())
            .with_context(|| format!("打开本地文件失败: {}", path.display()));
    }
    // FromRawHandle owns the handle immediately, so every validation error below
    // closes it exactly once during unwinding.
    let file = unsafe { File::from_raw_handle(handle) };
    let mut information = BY_HANDLE_FILE_INFORMATION::default();
    if unsafe { GetFileInformationByHandle(handle, &mut information) } == 0 {
        return Err(io::Error::last_os_error())
            .with_context(|| format!("读取本地文件句柄信息失败: {}", path.display()));
    }
    if information.dwFileAttributes
        & (FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_DEVICE)
        != 0
        || unsafe { GetFileType(handle) } != FILE_TYPE_DISK
    {
        bail!(
            "本地路径不是常规文件或包含重解析点，拒绝打开: {}",
            path.display()
        );
    }
    let final_path = verify_windows_final_path(handle, path)?;
    let metadata = file
        .metadata()
        .with_context(|| format!("读取本地文件句柄信息失败: {}", path.display()))?;
    if !metadata.is_file() {
        bail!("本地路径不是常规文件，拒绝打开: {}", path.display());
    }
    let identity = FileIdentity::from_handle_information(&information);
    verify_identity(path, Some(identity), expected)?;
    Ok(OpenedRegular {
        file,
        final_path,
        identity,
    })
}

#[cfg(windows)]
fn open_regular(
    path: &Path,
    write: bool,
    create_new: bool,
    expected: Option<&FileIdentity>,
) -> Result<OpenedRegular> {
    use windows_sys::Win32::Foundation::{GENERIC_READ, GENERIC_WRITE, HANDLE};
    use windows_sys::Win32::Storage::FileSystem::{
        CREATE_NEW, CreateFileW, FILE_ATTRIBUTE_NORMAL, FILE_FLAG_OPEN_REPARSE_POINT,
        FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE, OPEN_EXISTING,
    };

    // CreateFileW has no public FILE_FLAG_NO_PARSE switch. Opening the reparse
    // point itself, rejecting reparse attributes, verifying the handle's final
    // DOS path, and rejecting device/ADS spellings provides the no-parse checks.
    reject_windows_special_path(path)?;
    if create_new && expected.is_some() {
        bail!("新建路径在授权后已经存在: {}", path.display());
    }
    let access = if write { GENERIC_WRITE } else { GENERIC_READ };
    // Mutating handles deliberately omit FILE_SHARE_DELETE: the approved
    // final object cannot be renamed/unlinked while its bound handle is written.
    let share = FILE_SHARE_READ | FILE_SHARE_WRITE | if write { 0 } else { FILE_SHARE_DELETE };
    let disposition = if create_new {
        CREATE_NEW
    } else {
        OPEN_EXISTING
    };
    let flags = FILE_ATTRIBUTE_NORMAL | FILE_FLAG_OPEN_REPARSE_POINT;
    let filename = wide(path);
    let handle: HANDLE = unsafe {
        CreateFileW(
            filename.as_ptr(),
            access,
            share,
            std::ptr::null(),
            disposition,
            flags,
            std::ptr::null_mut(),
        )
    };
    opened_regular_from_handle(handle, path, expected)
}

fn temporary_local_path(path: &Path) -> PathBuf {
    let name = path.file_name().unwrap_or_default().to_string_lossy();
    path.with_file_name(format!(
        "{name}.mssh-tmp-{}-{}",
        std::process::id(),
        TEMP_SEQUENCE.fetch_add(1, Ordering::SeqCst)
    ))
}

#[cfg(unix)]
enum TempSecurity {
    Unix(u32),
}

#[cfg(windows)]
enum TempSecurity {
    Windows(Vec<u8>),
}

#[cfg(unix)]
fn create_private_temp(path: &Path) -> Result<(File, TempSecurity)> {
    use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};

    let mut options = OpenOptions::new();
    options.write(true).create_new(true).mode(0o666);
    let file = options
        .open(path)
        .with_context(|| format!("创建本地临时文件失败: {}", path.display()))?;
    let configured = (|| {
        // Capture the mode the normal create path would have received (including
        // the process umask) while the file is still empty, then make it owner-only
        // before any content is written.
        let intended_mode = file.metadata()?.permissions().mode() & 0o7777;
        file.set_permissions(fs::Permissions::from_mode(0o600))
            .with_context(|| format!("收紧本地临时文件权限失败: {}", path.display()))?;
        Ok::<u32, anyhow::Error>(intended_mode)
    })();
    let intended_mode = match configured {
        Ok(mode) => mode,
        Err(error) => {
            drop(file);
            let _ = fs::remove_file(path);
            return Err(error);
        }
    };
    Ok((file, TempSecurity::Unix(intended_mode)))
}

#[cfg(windows)]
fn read_windows_dacl(path: &Path) -> Result<Vec<u8>> {
    use windows_sys::Win32::Security::{DACL_SECURITY_INFORMATION, GetFileSecurityW};

    let filename = wide(path);
    let mut needed = 0u32;
    unsafe {
        GetFileSecurityW(
            filename.as_ptr(),
            DACL_SECURITY_INFORMATION,
            std::ptr::null_mut(),
            0,
            &mut needed,
        )
    };
    let error = io::Error::last_os_error();
    if needed == 0 {
        return Err(error).with_context(|| format!("读取本地临时文件权限失败: {}", path.display()));
    }
    let mut descriptor = vec![0u8; needed as usize];
    if unsafe {
        GetFileSecurityW(
            filename.as_ptr(),
            DACL_SECURITY_INFORMATION,
            descriptor.as_mut_ptr().cast(),
            needed,
            &mut needed,
        )
    } == 0
    {
        return Err(io::Error::last_os_error())
            .with_context(|| format!("读取本地临时文件权限失败: {}", path.display()));
    }
    descriptor.truncate(needed as usize);
    Ok(descriptor)
}

#[cfg(windows)]
fn restrict_windows_temp(path: &Path) -> Result<()> {
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::{
        DACL_SECURITY_INFORMATION, PSECURITY_DESCRIPTOR, SetFileSecurityW,
    };

    #[link(name = "advapi32")]
    unsafe extern "system" {
        fn ConvertStringSecurityDescriptorToSecurityDescriptorW(
            string: windows_sys::core::PCWSTR,
            revision: u32,
            descriptor: *mut PSECURITY_DESCRIPTOR,
            size: *mut u32,
        ) -> i32;
    }

    // A protected DACL containing only the creator's Owner Rights SID. The
    // temporary file is empty while this is installed; content is written only
    // after SetFileSecurityW succeeds.
    let sddl = "D:P(A;;FA;;;OW)"
        .encode_utf16()
        .chain(std::iter::once(0))
        .collect::<Vec<_>>();
    let mut descriptor: PSECURITY_DESCRIPTOR = std::ptr::null_mut();
    let mut size = 0u32;
    if unsafe {
        ConvertStringSecurityDescriptorToSecurityDescriptorW(
            sddl.as_ptr(),
            1,
            &mut descriptor,
            &mut size,
        )
    } == 0
    {
        return Err(io::Error::last_os_error())
            .with_context(|| format!("创建临时文件私有权限失败: {}", path.display()));
    }
    let filename = wide(path);
    let result =
        unsafe { SetFileSecurityW(filename.as_ptr(), DACL_SECURITY_INFORMATION, descriptor) };
    let error = io::Error::last_os_error();
    unsafe { LocalFree(descriptor.cast()) };
    if result == 0 {
        return Err(error).with_context(|| format!("收紧本地临时文件权限失败: {}", path.display()));
    }
    Ok(())
}

#[cfg(windows)]
fn create_private_temp(path: &Path) -> Result<(File, TempSecurity)> {
    let opened = open_regular(path, true, true, None)?;
    let dacl = match read_windows_dacl(path) {
        Ok(dacl) => dacl,
        Err(error) => {
            drop(opened.file);
            let _ = fs::remove_file(path);
            return Err(error);
        }
    };
    if let Err(error) = restrict_windows_temp(path) {
        drop(opened.file);
        let _ = fs::remove_file(path);
        return Err(error);
    }
    Ok((opened.file, TempSecurity::Windows(dacl)))
}

#[cfg(unix)]
fn restore_temp_security(file: &File, path: &Path, security: TempSecurity) -> Result<()> {
    let TempSecurity::Unix(mode) = security;
    use std::os::unix::fs::PermissionsExt;
    file.set_permissions(fs::Permissions::from_mode(mode))
        .with_context(|| format!("恢复本地临时文件权限失败: {}", path.display()))?;
    Ok(())
}

#[cfg(windows)]
fn restore_temp_security(_file: &File, path: &Path, security: TempSecurity) -> Result<()> {
    let TempSecurity::Windows(mut descriptor) = security;
    use windows_sys::Win32::Security::{DACL_SECURITY_INFORMATION, SetFileSecurityW};
    let filename = wide(path);
    if descriptor.is_empty()
        || unsafe {
            SetFileSecurityW(
                filename.as_ptr(),
                DACL_SECURITY_INFORMATION,
                descriptor.as_mut_ptr().cast(),
            )
        } == 0
    {
        return Err(io::Error::last_os_error())
            .with_context(|| format!("恢复本地临时文件权限失败: {}", path.display()));
    }
    Ok(())
}

#[cfg(unix)]
fn publish_new_file(temp: &Path, target: &Path) -> Result<()> {
    // renameat2(RENAME_NOREPLACE)/renamex_np publishes the completed temp file
    // atomically and fails rather than replacing an entry that appeared meanwhile.
    rename_no_replace(temp, target)
        .with_context(|| format!("目标文件已存在或无法原子新建: {}", target.display()))
}

#[cfg(windows)]
fn publish_new_file(temp: &Path, target: &Path) -> Result<()> {
    use windows_sys::Win32::Storage::FileSystem::{MOVEFILE_WRITE_THROUGH, MoveFileExW};
    let temp_wide = wide(temp);
    let target_wide = wide(target);
    // Without MOVEFILE_REPLACE_EXISTING this is an atomic no-replace publish.
    if unsafe {
        MoveFileExW(
            temp_wide.as_ptr(),
            target_wide.as_ptr(),
            MOVEFILE_WRITE_THROUGH,
        )
    } == 0
    {
        return Err(io::Error::last_os_error())
            .with_context(|| format!("目标文件已存在或无法原子新建: {}", target.display()));
    }
    Ok(())
}

/// 展开 ~ 与 ~\ 前缀
pub fn expand(path: &str) -> PathBuf {
    if let Some(rest) = path.strip_prefix("~/").or_else(|| strip_prefix_win(path)) {
        if let Some(home) = dirs::home_dir() {
            home.join(rest)
        } else {
            PathBuf::from(path)
        }
    } else if path == "~" {
        dirs::home_dir().unwrap_or_else(|| PathBuf::from(path))
    } else if is_bare_drive(path) {
        // "D:" 交给系统会被解释成「D 盘的当前目录」（跟着进程 cwd 跑），用户输入时想看的
        // 显然是盘根，补上反斜杠
        PathBuf::from(format!("{}\\", path))
    } else {
        PathBuf::from(path)
    }
}

/// 单独的盘符（`C:` / `d:`），不含后面的路径
fn is_bare_drive(p: &str) -> bool {
    let b = p.as_bytes();
    b.len() == 2 && b[0].is_ascii_alphabetic() && b[1] == b':'
}

fn strip_prefix_win(p: &str) -> Option<&str> {
    p.strip_prefix("~\\")
}

/// Lexically remove `.`/`..`. Callers that intend to follow links (reads) must
/// canonicalize first; mutation guards intentionally must not follow the final
/// component and accidentally inspect or modify its referent.
fn resolved_path(p: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for component in p.components() {
        match component {
            std::path::Component::ParentDir => {
                out.pop();
            }
            std::path::Component::CurDir => {}
            other => out.push(other.as_os_str()),
        }
    }
    out
}

#[cfg(windows)]
fn is_reparse_point(metadata: &fs::Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;
    metadata.file_attributes()
        & windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT
        != 0
}

#[cfg(not(windows))]
fn is_reparse_point(_metadata: &fs::Metadata) -> bool {
    false
}

/// 本地文件面板可以浏览全盘，但拒绝读写私钥 / 凭据文件的内容。
///
/// 这是纵深防御的一道关卡，不是系统权限边界：它拦住常见私钥命名、凭据文件、
/// PEM/PPK 等容器以及以 PEM 头开头的私钥内容；目录列表仍可见，公钥（*.pub）可用。
fn is_sensitive_file(p: &Path) -> bool {
    let Some(name) = p.file_name().and_then(|n| n.to_str()) else {
        return false;
    };
    #[cfg(windows)]
    let name = name.trim_end_matches(['.', ' ']);
    let lower = name.to_ascii_lowercase();
    if lower.ends_with(".pub") {
        return false;
    }
    let stem = lower.split('.').next().unwrap_or("");
    if matches!(stem, "id_rsa" | "id_dsa" | "id_ecdsa" | "id_ed25519") {
        return true;
    }
    if matches!(
        lower.as_str(),
        "secrets.dat"
            | "key-approvals.dat"
            | "credentials"
            | "known_hosts"
            | "authorized_keys"
            | ".netrc"
            | ".npmrc"
            | ".pypirc"
    ) {
        return true;
    }
    // .env / .env.local / .env.production 等也常存放密钥与数据库口令
    if lower == ".env" || lower.starts_with(".env.") {
        return true;
    }
    matches!(
        lower.rsplit('.').next().unwrap_or(""),
        "pem" | "ppk" | "pfx" | "p12" | "kdbx" | "key" | "asc" | "jks" | "keystore"
    )
}

/// 按文件头嗅探私钥内容，挡住「私钥改了个名字」的情况。
fn looks_like_private_key(data: &[u8]) -> bool {
    const MARKERS: &[&[u8]] = &[
        b"PRIVATE KEY-----",
        b"PuTTY-User-Key-File",
        b"BEGIN PGP PRIVATE KEY BLOCK",
    ];
    MARKERS
        .iter()
        .any(|marker| data.windows(marker.len()).any(|window| window == *marker))
}

fn file_looks_like_private_key_limited(path: &Path, max_bytes: u64) -> Result<bool> {
    let mut opened = open_regular(path, false, false, None)?;
    let metadata = opened.file.metadata()?;
    if metadata.len() > max_bytes {
        bail!("待扫描文件超过删除预检字节上限: {}", path.display());
    }
    let mut buf = [0u8; 64 * 1024];
    let mut carry = Vec::new();
    let mut scanned = 0u64;
    loop {
        let read = opened.file.read(&mut buf)?;
        if read == 0 {
            break;
        }
        scanned = scanned
            .checked_add(read as u64)
            .ok_or_else(|| anyhow::anyhow!("文件扫描长度溢出"))?;
        if scanned > max_bytes {
            bail!("待扫描文件超过删除预检字节上限: {}", path.display());
        }
        carry.extend_from_slice(&buf[..read]);
        if looks_like_private_key(&carry) {
            return Ok(true);
        }
        let keep = carry.len().saturating_sub(64).min(64);
        carry.drain(..carry.len() - keep);
    }
    if scanned != metadata.len() {
        bail!(
            "文件在删除预检期间大小发生变化，拒绝删除: {}",
            path.display()
        );
    }
    Ok(false)
}

fn guard_sensitive(p: &Path) -> Result<()> {
    #[cfg(windows)]
    reject_windows_special_path(p)?;
    let real = resolved_path(p);
    if is_sensitive_file(&real) {
        bail!(
            "出于安全考虑，MSSH 拒绝通过本地文件面板读写私钥或凭据文件: {}",
            p.display()
        );
    }
    Ok(())
}

#[derive(Clone, Copy)]
struct DeleteScanLimits {
    entries: usize,
    depth: usize,
    bytes: u64,
}

impl Default for DeleteScanLimits {
    fn default() -> Self {
        Self {
            entries: MAX_DELETE_ENTRIES,
            depth: MAX_DELETE_DEPTH,
            bytes: MAX_DELETE_SCAN_BYTES,
        }
    }
}

#[derive(Default)]
struct DeleteScanState {
    entries: usize,
    bytes: u64,
}

fn tree_contains_sensitive_limited(
    path: &Path,
    depth: usize,
    limits: DeleteScanLimits,
    state: &mut DeleteScanState,
) -> Result<bool> {
    if depth > limits.depth {
        bail!("目录删除预检深度超过上限 {}，拒绝删除", limits.depth);
    }
    state.entries = state
        .entries
        .checked_add(1)
        .ok_or_else(|| anyhow::anyhow!("目录项计数溢出"))?;
    if state.entries > limits.entries {
        bail!("目录删除预检项数超过上限 {}，拒绝删除", limits.entries);
    }
    let metadata = fs::symlink_metadata(path)
        .with_context(|| format!("删除预检无法读取: {}", path.display()))?;
    #[cfg(windows)]
    reject_windows_special_path(path)?;

    if metadata.file_type().is_symlink() {
        // Never follow links while preflighting. Deleting the link itself does
        // not read or remove its referent.
        return Ok(is_sensitive_file(path));
    }
    #[cfg(windows)]
    if is_reparse_point(&metadata) {
        bail!(
            "目录包含无法安全扫描的 Windows 重解析点，拒绝删除: {}",
            path.display()
        );
    }
    if metadata.is_dir() {
        let directory = fs::read_dir(path)
            .with_context(|| format!("删除预检无法读取目录: {}", path.display()))?;
        for entry in directory {
            let entry =
                entry.with_context(|| format!("删除预检无法读取目录项: {}", path.display()))?;
            if tree_contains_sensitive_limited(&entry.path(), depth + 1, limits, state)? {
                return Ok(true);
            }
        }
        return Ok(false);
    }
    if !metadata.is_file() {
        bail!(
            "目录包含非常规文件，无法完成敏感内容预检，拒绝删除: {}",
            path.display()
        );
    }
    state.bytes = state
        .bytes
        .checked_add(metadata.len())
        .ok_or_else(|| anyhow::anyhow!("扫描字节数溢出"))?;
    if state.bytes > limits.bytes {
        bail!("目录删除预检字节数超过上限 {}，拒绝删除", limits.bytes);
    }
    if is_sensitive_file(path) {
        return Ok(true);
    }
    file_looks_like_private_key_limited(
        path,
        limits.bytes.saturating_sub(state.bytes - metadata.len()),
    )
}

fn tree_contains_sensitive(path: &Path) -> Result<bool> {
    tree_contains_sensitive_limited(
        path,
        0,
        DeleteScanLimits::default(),
        &mut DeleteScanState::default(),
    )
}

/// 本机路径按系统原样返回：Windows 上是 `C:\Users\Mao`，不再缩写成 `~`。
/// `~` 是 shell 的约定，本地文件面板直接给真实绝对路径更好读、也能直接粘贴到资源管理器。
fn native_path(p: &Path) -> String {
    p.to_string_lossy().to_string()
}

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

fn format_modified(secs: u64) -> String {
    DateTime::from_timestamp(secs as i64, 0)
        .map(|d| d.format("%Y-%m-%d %H:%M").to_string())
        .unwrap_or_else(|| "—".into())
}

/// 返回主目录绝对路径
pub fn home() -> String {
    native_path(&dirs::home_dir().unwrap_or_else(|| PathBuf::from("/")))
}

/// 当前用户的桌面目录（本地文件面板默认落点）。
/// dirs::desktop_dir() 会读取系统已知文件夹，能正确处理桌面被改到非系统盘、
/// 以及 OneDrive 重定向等情况；取不到时退回家目录，绝不硬编码 C:\...\Desktop。
pub fn desktop() -> String {
    let p = dirs::desktop_dir()
        .or_else(dirs::home_dir)
        .unwrap_or_else(|| PathBuf::from("/"));
    native_path(&p)
}

pub fn exists(path: &str) -> bool {
    fs::metadata(expand(path)).is_ok()
}

pub fn exists_bound(path: &str, expected: Option<&FileIdentity>) -> bool {
    let p = expand(path);
    let actual = path_identity(&p).ok().flatten();
    if let Some(expected) = expected {
        if actual != Some(*expected) {
            return false;
        }
    } else if actual.is_some() {
        return false;
    }
    fs::metadata(&p).is_ok()
}

/// 列出本地目录
pub fn list(path: &str) -> Result<Vec<RemoteFileEntry>> {
    let p = expand(path);
    let rd = fs::read_dir(&p).with_context(|| format!("读取本地目录失败: {}", p.display()))?;
    let mut out = Vec::new();
    let mut count = 0usize;
    for entry in rd.flatten() {
        count += 1;
        if count > MAX_DIR_ENTRIES {
            bail!("目录项超过上限 {} 条，停止读取", MAX_DIR_ENTRIES);
        }
        let name = entry.file_name().to_string_lossy().to_string();
        let meta = match entry.metadata() {
            Ok(m) => m,
            Err(_) => continue,
        };
        let is_dir = meta.is_dir();
        let modified = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_secs())
            .unwrap_or(0);
        out.push(RemoteFileEntry {
            modified: format_modified(modified),
            name,
            size: if is_dir {
                "—".into()
            } else {
                human_size(meta.len())
            },
            kind: if is_dir { "dir".into() } else { "file".into() },
            path: entry.path().to_string_lossy().to_string(),
            content: None,
        });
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

pub fn list_bound(path: &str, expected: Option<&FileIdentity>) -> Result<Vec<RemoteFileEntry>> {
    let p = expand(path);
    verify_identity(&p, path_identity(&p)?, expected)?;
    let result = list(path);
    verify_identity(&p, path_identity(&p)?, expected)?;
    result
}

fn looks_like_text(path: &Path, data: &[u8]) -> bool {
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
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    if text_ext.contains(&ext.as_str()) {
        return true;
    }
    !data[..data.len().min(8192)].contains(&0u8)
}

/// 读本地文件（base64）。Reads follow the requested final target, but the
/// canonical target is then opened without following a swapped final link and
/// the opened handle is revalidated as a regular file.
pub fn read(path: &str) -> Result<FileContent> {
    read_bound(path, None)
}

pub fn read_bound(path: &str, expected: Option<&FileIdentity>) -> Result<FileContent> {
    let requested = expand(path);
    let p = fs::canonicalize(&requested)
        .with_context(|| format!("读取本地文件失败: {}", requested.display()))?;
    guard_sensitive(&p)?;
    verify_identity(&p, path_identity(&p)?, expected)?;
    let before = fs::metadata(&p).with_context(|| format!("读取本地文件失败: {}", p.display()))?;
    if !before.is_file() {
        bail!("本地路径不是常规文件，拒绝读取: {}", p.display());
    }
    if before.len() > MAX_FILE_BYTES {
        bail!("文件超过上限 {} MB，不读取", MAX_FILE_BYTES / 1048576);
    }
    let mut opened = open_regular(&p, false, false, expected)?;
    guard_sensitive(&opened.final_path)?;
    let metadata = opened.file.metadata()?;
    if !metadata.is_file() {
        bail!("本地路径不是常规文件，拒绝读取: {}", p.display());
    }
    if metadata.len() > MAX_FILE_BYTES {
        bail!("文件超过上限 {} MB，不读取", MAX_FILE_BYTES / 1048576);
    }
    let mut data = Vec::new();
    (&mut opened.file)
        .take(MAX_FILE_BYTES + 1)
        .read_to_end(&mut data)
        .with_context(|| format!("读取本地文件失败: {}", p.display()))?;
    if data.len() as u64 > MAX_FILE_BYTES {
        bail!("文件超过上限 {} MB，不读取", MAX_FILE_BYTES / 1048576);
    }
    if looks_like_private_key(&data) {
        bail!(
            "出于安全考虑，MSSH 拒绝通过本地文件面板读取疑似私钥的内容: {}",
            p.display()
        );
    }
    Ok(FileContent {
        path: p.to_string_lossy().to_string(),
        content_base64: B64.encode(&data),
        is_text: looks_like_text(&p, &data),
        size: data.len() as u64,
    })
}

pub fn validate_upload(name: &str, data_b64: &str) -> Result<()> {
    if name.is_empty()
        || name == "."
        || name == ".."
        || name.contains('/')
        || name.contains('\\')
        || name.chars().any(|ch| ch.is_ascii_control())
    {
        bail!("上传文件名不合法: {}", name);
    }
    if name != name.trim() {
        bail!("上传文件名不能包含开头或结尾空格: {:?}", name);
    }
    #[cfg(windows)]
    validate_windows_component(name)?;
    if is_sensitive_file(Path::new(name)) {
        bail!("出于安全考虑，MSSH 拒绝上传私钥或凭据文件: {}", name);
    }
    let max_encoded = MAX_FILE_BYTES.div_ceil(3) * 4;
    if data_b64.len() as u64 > max_encoded {
        bail!("文件超过上限 {} MB，不上传", MAX_FILE_BYTES / 1048576);
    }
    let bytes = B64
        .decode(data_b64)
        .map_err(|e| anyhow::anyhow!("base64 解码失败: {}", e))?;
    if bytes.len() as u64 > MAX_FILE_BYTES {
        bail!("文件超过上限 {} MB，不上传", MAX_FILE_BYTES / 1048576);
    }
    if looks_like_private_key(&bytes) {
        bail!("出于安全考虑，MSSH 拒绝上传疑似私钥内容: {}", name);
    }
    Ok(())
}

fn decode_write(data_b64: &str) -> Result<Vec<u8>> {
    let max_encoded = MAX_FILE_BYTES.div_ceil(3) * 4;
    if data_b64.len() as u64 > max_encoded {
        bail!("文件超过上限 {} MB，不写入", MAX_FILE_BYTES / 1048576);
    }
    let bytes = B64
        .decode(data_b64)
        .map_err(|e| anyhow::anyhow!("base64 解码失败: {}", e))?;
    if bytes.len() as u64 > MAX_FILE_BYTES {
        bail!("文件超过上限 {} MB，不写入", MAX_FILE_BYTES / 1048576);
    }
    if looks_like_private_key(&bytes) {
        bail!("出于安全考虑，MSSH 拒绝通过本地文件面板写入疑似私钥的内容");
    }
    Ok(bytes)
}

fn write_new_unchecked(p: &Path, bytes: &[u8]) -> Result<u64> {
    if let Some(parent) = p.parent() {
        create_directory_nofollow(parent)
            .with_context(|| format!("创建目录失败: {}", parent.display()))?;
    }
    let tmp = temporary_local_path(p);
    let (mut file, security) = create_private_temp(&tmp)?;
    let result = (|| {
        file.write_all(bytes)
            .with_context(|| format!("写入本地文件失败: {}", p.display()))?;
        file.sync_all()
            .with_context(|| format!("同步本地文件失败: {}", p.display()))?;
        restore_temp_security(&file, &tmp, security)
            .with_context(|| format!("恢复本地临时文件权限失败: {}", tmp.display()))?;
        file.sync_all()
            .with_context(|| format!("同步本地文件权限失败: {}", p.display()))?;
        drop(file);
        publish_new_file(&tmp, p)
    })();
    if result.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    result?;
    Ok(bytes.len() as u64)
}

/// Atomic create-new write used by downloads. The completed temp file is
/// published with a platform no-replace rename; an entry (including a symlink)
/// that appeared meanwhile causes failure rather than replacement.
pub fn write_new(path: &str, data_b64: &str) -> Result<u64> {
    let p = expand(path);
    guard_sensitive(&p)?;
    let bytes = decode_write(data_b64)?;
    write_new_unchecked(&p, &bytes)
}

/// 写本地文件（base64）。 Existing files are written through the approved,
/// no-follow handle so a final-component swap cannot redirect the write. New
/// files use the atomic create-new path above.
pub fn write(path: &str, data_b64: &str) -> Result<u64> {
    write_bound(path, data_b64, None)
}

fn backup_regular(source: &mut File, target: &Path) -> Result<PathBuf> {
    let backup = temporary_local_path(target);
    let (mut file, _) = create_private_temp(&backup)?;
    let result: Result<()> = (|| {
        source
            .rewind()
            .with_context(|| format!("读取本地原文件失败: {}", target.display()))?;
        io::copy(source, &mut file)
            .with_context(|| format!("备份本地原文件失败: {}", target.display()))?;
        file.sync_all()
            .with_context(|| format!("同步本地原文件备份失败: {}", target.display()))?;
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(&backup);
    }
    result?;
    Ok(backup)
}

fn restore_regular(target: &mut File, backup: &Path) -> Result<()> {
    let mut source = open_regular(backup, false, false, None)?.file;
    target
        .rewind()
        .with_context(|| format!("回滚本地文件时定位失败: {}", backup.display()))?;
    target
        .set_len(0)
        .with_context(|| format!("回滚本地文件时截断失败: {}", backup.display()))?;
    io::copy(&mut source, target)
        .with_context(|| format!("回滚本地文件失败: {}", backup.display()))?;
    target
        .sync_all()
        .with_context(|| format!("同步本地文件回滚失败: {}", backup.display()))
}

pub fn write_bound(path: &str, data_b64: &str, expected: Option<&FileIdentity>) -> Result<u64> {
    let p = expand(path);
    guard_sensitive(&p)?;
    let bytes = decode_write(data_b64)?;
    verify_identity(&p, path_identity(&p)?, expected)?;
    match path_identity(&p)? {
        Some(_) => {
            let mut original = open_regular(&p, false, false, expected)?;
            let identity = original.identity;
            let backup = backup_regular(&mut original.file, &p)?;
            drop(original);
            let mut opened = match open_regular(&p, true, false, Some(&identity)) {
                Ok(opened) => opened,
                Err(error) => {
                    let _ = fs::remove_file(&backup);
                    return Err(error);
                }
            };
            if let Err(error) = guard_sensitive(&opened.final_path) {
                let _ = fs::remove_file(&backup);
                return Err(error);
            }
            let result: Result<()> = (|| {
                opened
                    .file
                    .set_len(0)
                    .with_context(|| format!("截断本地文件失败: {}", p.display()))?;
                opened
                    .file
                    .write_all(&bytes)
                    .with_context(|| format!("写入本地文件失败: {}", p.display()))?;
                opened
                    .file
                    .sync_all()
                    .with_context(|| format!("同步本地文件失败: {}", p.display()))?;
                Ok(())
            })();
            match result {
                Ok(()) => {
                    let _ = fs::remove_file(&backup);
                    Ok(bytes.len() as u64)
                }
                Err(error) => {
                    let rollback = restore_regular(&mut opened.file, &backup);
                    let _ = fs::remove_file(&backup);
                    match rollback {
                        Ok(()) => Err(error),
                        Err(rollback) => {
                            bail!("写入本地文件失败且回滚失败: {error:#}; 回滚错误: {rollback:#}")
                        }
                    }
                }
            }
        }
        None if expected.is_some() => bail!("本地路径在授权后已被删除，拒绝写入: {}", p.display()),
        None => write_new_unchecked(&p, &bytes),
    }
}

#[cfg(unix)]
fn rename_no_replace(from: &Path, to: &Path) -> io::Result<()> {
    use std::ffi::CString;
    use std::os::raw::c_char;
    use std::os::unix::ffi::OsStrExt;

    let from = CString::new(from.as_os_str().as_bytes())
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "源路径包含 NUL"))?;
    let to = CString::new(to.as_os_str().as_bytes())
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "目标路径包含 NUL"))?;
    #[cfg(target_os = "linux")]
    unsafe extern "C" {
        fn renameat2(
            olddirfd: i32,
            oldpath: *const c_char,
            newdirfd: i32,
            newpath: *const c_char,
            flags: u32,
        ) -> i32;
    }
    #[cfg(target_os = "macos")]
    unsafe extern "C" {
        fn renamex_np(from: *const c_char, to: *const c_char, flags: u32) -> i32;
    }
    #[cfg(target_os = "linux")]
    let result = unsafe { renameat2(-100, from.as_ptr(), -100, to.as_ptr(), 1) };
    #[cfg(target_os = "macos")]
    let result = unsafe { renamex_np(from.as_ptr(), to.as_ptr(), 0x2) };
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    {
        let _ = (from, to);
        return Err(io::Error::new(
            io::ErrorKind::Unsupported,
            "当前平台不支持无覆盖重命名",
        ));
    }
    if result == 0 {
        Ok(())
    } else {
        Err(io::Error::last_os_error())
    }
}

#[cfg(windows)]
fn rename_no_replace(from: &Path, to: &Path) -> io::Result<()> {
    use windows_sys::Win32::Storage::FileSystem::{MOVEFILE_WRITE_THROUGH, MoveFileExW};
    let from = wide(from);
    let to = wide(to);
    if unsafe { MoveFileExW(from.as_ptr(), to.as_ptr(), MOVEFILE_WRITE_THROUGH) } == 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}

#[cfg(not(any(unix, windows)))]
fn rename_no_replace(from: &Path, to: &Path) -> io::Result<()> {
    let _ = (from, to);
    Err(io::Error::new(
        io::ErrorKind::Unsupported,
        "当前平台不支持无覆盖重命名",
    ))
}

pub fn rename(from: &str, to: &str) -> Result<()> {
    rename_bound(from, to, None, None, false)
}

pub fn rename_bound(
    from: &str,
    to: &str,
    from_expected: Option<&FileIdentity>,
    to_expected: Option<&FileIdentity>,
    overwrite: bool,
) -> Result<()> {
    let (a, b) = (expand(from), expand(to));
    guard_sensitive(&a)?;
    guard_sensitive(&b)?;
    fs::symlink_metadata(&a)
        .with_context(|| format!("重命名源不存在或不可访问: {}", a.display()))?;
    let from_identity = path_identity(&a)?;
    verify_identity(&a, from_identity, from_expected)?;
    match fs::symlink_metadata(&b) {
        Ok(metadata) => {
            let to_identity = path_identity(&b)?;
            verify_identity(&b, to_identity, to_expected)?;
            if !overwrite {
                bail!("重命名目标已存在，默认拒绝覆盖: {}", b.display());
            }
            if metadata.file_type().is_symlink() || is_reparse_point(&metadata) {
                bail!("重命名目标是符号链接或重解析点，拒绝覆盖: {}", b.display());
            }
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            if to_expected.is_some() {
                bail!("重命名目标在授权后已被删除，拒绝操作: {}", b.display());
            }
        }
        Err(error) => {
            return Err(error).with_context(|| format!("无法检查重命名目标: {}", b.display()));
        }
    }
    let result = if overwrite {
        fs::rename(&a, &b)
    } else {
        rename_no_replace(&a, &b)
    };
    result.with_context(|| format!("重命名失败: {} → {}", a.display(), b.display()))
}

fn remove_directory_quarantined(path: &Path, identity: FileIdentity) -> Result<()> {
    let quarantine = temporary_local_path(path);
    let current = fs::symlink_metadata(path)?;
    if !current.is_dir() || path_identity(path)? != Some(identity) {
        bail!("目录在删除预检后已被替换，拒绝删除: {}", path.display());
    }
    fs::rename(path, &quarantine)
        .with_context(|| format!("隔离待删除目录失败: {}", path.display()))?;
    if path_identity(&quarantine)? != Some(identity) {
        let _ = fs::rename(&quarantine, path);
        bail!("目录在隔离后身份发生变化，拒绝删除: {}", path.display());
    }
    if let Err(error) = tree_contains_sensitive(&quarantine) {
        let _ = fs::rename(&quarantine, path);
        return Err(error);
    }
    if let Err(error) = fs::remove_dir_all(&quarantine) {
        let restore = fs::rename(&quarantine, path);
        return match restore {
            Ok(()) => Err(error)
                .with_context(|| format!("删除隔离目录失败，已恢复原路径: {}", path.display())),
            Err(restore) => bail!(
                "删除隔离目录失败且恢复失败: {error:#}; 恢复错误: {restore:#}; 隔离路径: {}",
                quarantine.display()
            ),
        };
    }
    Ok(())
}

pub fn remove(path: &str, is_dir: bool) -> Result<()> {
    remove_bound(path, is_dir, None)
}

pub fn remove_bound(path: &str, is_dir: bool, expected: Option<&FileIdentity>) -> Result<()> {
    let p = expand(path);
    guard_sensitive(&p)?;
    let metadata = fs::symlink_metadata(&p)
        .with_context(|| format!("删除路径不存在或不可访问: {}", p.display()))?;
    let identity =
        path_identity(&p)?.ok_or_else(|| anyhow::anyhow!("删除路径不存在: {}", p.display()))?;
    verify_identity(&p, Some(identity), expected)?;

    if metadata.file_type().is_symlink() || is_reparse_point(&metadata) {
        // Operate on the link/junction entry, never on its referent.
        let result = if metadata.is_dir() {
            fs::remove_dir(&p)
        } else {
            fs::remove_file(&p)
        };
        return result.with_context(|| format!("删除链接失败: {}", p.display()));
    }
    if is_dir {
        if !metadata.is_dir() {
            bail!("本地路径不是目录，拒绝递归删除: {}", p.display());
        }
        if tree_contains_sensitive(&p)? {
            bail!(
                "出于安全考虑，MSSH 拒绝删除包含私钥或凭据文件的目录: {}",
                p.display()
            );
        }
        let current = fs::symlink_metadata(&p)?;
        if !current.is_dir() || path_identity(&p)? != Some(identity) {
            bail!("目录在删除预检后已被替换，拒绝删除: {}", p.display());
        }
        remove_directory_quarantined(&p, identity)
    } else {
        if metadata.is_dir() {
            bail!("本地路径是目录，请使用目录删除: {}", p.display());
        }
        Ok(fs::remove_file(&p)?)
    }
    .with_context(|| format!("删除失败: {}", p.display()))
}

fn create_directory_nofollow(path: &Path) -> Result<()> {
    let absolute = if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir()?.join(path)
    };
    let mut missing = Vec::new();
    let mut cursor = absolute.as_path();
    loop {
        match fs::symlink_metadata(cursor) {
            Ok(metadata) => {
                if !metadata.is_dir()
                    || metadata.file_type().is_symlink()
                    || is_reparse_point(&metadata)
                {
                    bail!(
                        "新建目录路径包含非目录、符号链接或重解析点: {}",
                        cursor.display()
                    );
                }
                break;
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                missing.push(cursor.to_path_buf());
                let Some(parent) = cursor.parent() else {
                    bail!("无法解析新建目录的父路径: {}", absolute.display())
                };
                cursor = parent;
            }
            Err(error) => {
                return Err(error)
                    .with_context(|| format!("无法检查新建目录: {}", cursor.display()));
            }
        }
    }
    if missing.len() > MAX_CREATE_DEPTH {
        bail!("新建目录深度超过上限 {}", MAX_CREATE_DEPTH);
    }
    for directory in missing.into_iter().rev() {
        match fs::create_dir(&directory) {
            Ok(()) => {}
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {
                let metadata = fs::symlink_metadata(&directory)?;
                if !metadata.is_dir()
                    || metadata.file_type().is_symlink()
                    || is_reparse_point(&metadata)
                {
                    bail!("新建目录路径已被非目录或链接替换: {}", directory.display());
                }
            }
            Err(error) => {
                return Err(error)
                    .with_context(|| format!("新建目录失败: {}", directory.display()));
            }
        }
    }
    Ok(())
}

pub fn create(path: &str, is_dir: bool) -> Result<()> {
    create_bound(path, is_dir, None)
}

pub fn create_bound(path: &str, is_dir: bool, expected: Option<&FileIdentity>) -> Result<()> {
    let p = expand(path);
    guard_sensitive(&p)?;
    if is_dir {
        if let Some(identity) = path_identity(&p)? {
            verify_identity(&p, Some(identity), expected)?;
            let metadata = fs::symlink_metadata(&p)?;
            if !metadata.is_dir()
                || metadata.file_type().is_symlink()
                || is_reparse_point(&metadata)
            {
                bail!("新建目录路径已存在且不是常规目录: {}", p.display());
            }
            return Ok(());
        }
        if expected.is_some() {
            bail!("新建目录在授权后已被删除，拒绝操作: {}", p.display());
        }
        create_directory_nofollow(&p).with_context(|| format!("新建目录失败: {}", p.display()))
    } else {
        if expected.is_some() {
            bail!("新建文件在授权后已经存在，拒绝覆盖: {}", p.display());
        }
        if let Some(parent) = p.parent() {
            create_directory_nofollow(parent)?;
        }
        let _ = open_regular(&p, true, true, None)?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(label: &str) -> PathBuf {
        let path = std::env::temp_dir().join(format!(
            "mssh-{label}-{}-{}",
            std::process::id(),
            TEMP_SEQUENCE.fetch_add(1, Ordering::SeqCst)
        ));
        fs::create_dir_all(&path).unwrap();
        path
    }

    #[test]
    fn sensitive_file_guard() {
        assert!(is_sensitive_file(Path::new(r"C:\Users\me\.ssh\id_rsa")));
        assert!(is_sensitive_file(Path::new("/home/me/.ssh/id_ed25519")));
        assert!(is_sensitive_file(Path::new("/srv/app/.env.pem")));
        assert!(is_sensitive_file(Path::new("/srv/app/server.key")));
        assert!(is_sensitive_file(Path::new("/srv/app/certs.p12")));
        assert!(is_sensitive_file(Path::new(
            r"C:\Users\me\AppData\Roaming\com.mssh.desktop\secrets.dat"
        )));
        assert!(is_sensitive_file(Path::new("/home/me/.env")));
        assert!(is_sensitive_file(Path::new("/home/me/.env.production")));
        #[cfg(windows)]
        assert!(is_sensitive_file(Path::new(r"C:\work\.npmrc.")));
        #[cfg(windows)]
        assert!(guard_sensitive(Path::new(r"C:\work\.env::$DATA")).is_err());
        assert!(!is_sensitive_file(Path::new(
            "/home/me/.ssh/id_ed25519.pub"
        )));
        assert!(!is_sensitive_file(Path::new("/srv/app/config.yaml")));
        assert!(!is_sensitive_file(Path::new("/srv/app/README.md")));
    }

    #[test]
    fn private_key_content_sniffing() {
        assert!(looks_like_private_key(
            b"-----BEGIN OPENSSH PRIVATE KEY-----\nabc"
        ));
        assert!(looks_like_private_key(
            b"-----BEGIN RSA PRIVATE KEY-----\nabc"
        ));
        assert!(looks_like_private_key(b"PuTTY-User-Key-File-2: ssh-rsa\n"));
        assert!(looks_like_private_key(
            b"-----BEGIN PGP PRIVATE KEY BLOCK-----\n"
        ));
        assert!(!looks_like_private_key(b"-----BEGIN PUBLIC KEY-----\nabc"));
        assert!(!looks_like_private_key(b"-----BEGIN CERTIFICATE-----\nabc"));
        assert!(!looks_like_private_key(b"hello world"));
    }

    #[test]
    fn resolved_path_normalizes_dot_segments() {
        let p = resolved_path(Path::new("/srv/app/notes/../.ssh/id_rsa"));
        assert!(is_sensitive_file(&p));
    }

    #[test]
    fn upload_validation_blocks_sensitive_names_spaces_and_private_key_content() {
        let normal = B64.encode(b"hello");
        assert!(validate_upload("notes.txt", &normal).is_ok());
        assert!(validate_upload("id_ed25519", &normal).is_err());
        assert!(validate_upload(".env", &normal).is_err());
        assert!(validate_upload(" notes.txt", &normal).is_err());
        assert!(validate_upload("notes.txt ", &normal).is_err());
        let private_key = B64.encode(b"-----BEGIN OPENSSH PRIVATE KEY-----\nabc");
        assert!(validate_upload("renamed.txt", &private_key).is_err());
    }

    #[test]
    fn recursive_delete_protects_sensitive_descendants() {
        let dir = temp_dir("protected");
        let key = dir.join("id_rsa");
        std::fs::write(&key, b"secret").unwrap();
        let renamed = dir.join("notes.txt");
        let mut renamed_content = vec![b'x'; 2048];
        renamed_content.extend_from_slice(b"-----BEGIN OPENSSH PRIVATE KEY-----\nabc");
        std::fs::write(&renamed, renamed_content).unwrap();
        assert!(remove(dir.to_str().unwrap(), true).is_err());
        assert!(key.exists());
        assert!(renamed.exists());
        let _ = fs::remove_file(key);
        let _ = fs::remove_file(renamed);
        let _ = fs::remove_dir(dir);
    }

    #[test]
    fn recursive_delete_quarantines_and_removes_directory() {
        let dir = temp_dir("delete-quarantine");
        fs::create_dir_all(dir.join("nested")).unwrap();
        fs::write(dir.join("nested/file.txt"), b"data").unwrap();
        remove(dir.to_str().unwrap(), true).unwrap();
        assert!(!dir.exists());
        let prefix = dir.file_name().unwrap().to_string_lossy().to_string();
        assert!(fs::read_dir(dir.parent().unwrap()).unwrap().all(|entry| {
            !entry
                .unwrap()
                .file_name()
                .to_string_lossy()
                .starts_with(&prefix)
        }));
    }

    #[test]
    fn recursive_delete_limits_fail_closed() {
        let dir = temp_dir("limits");
        fs::create_dir_all(dir.join("one/two/three")).unwrap();
        fs::write(dir.join("one/two/three/file.txt"), b"data").unwrap();
        let limits = DeleteScanLimits {
            entries: 100,
            depth: 1,
            bytes: 1024,
        };
        assert!(
            tree_contains_sensitive_limited(&dir, 0, limits, &mut DeleteScanState::default())
                .is_err()
        );
        let limits = DeleteScanLimits {
            entries: 100,
            depth: 10,
            bytes: 3,
        };
        assert!(
            tree_contains_sensitive_limited(&dir, 0, limits, &mut DeleteScanState::default())
                .is_err()
        );
        assert!(dir.join("one/two/three/file.txt").exists());
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn atomic_write_replaces_existing_content() {
        let dir = temp_dir("write");
        let path = dir.join("file.txt");
        fs::write(&path, b"old").unwrap();
        write(path.to_str().unwrap(), &B64.encode(b"new")).unwrap();
        assert_eq!(fs::read(&path).unwrap(), b"new");
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 1);
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn overwrite_backup_restores_content_after_partial_write() {
        let dir = temp_dir("write-rollback");
        let path = dir.join("file.txt");
        fs::write(&path, b"original content").unwrap();
        let mut source = open_regular(&path, false, false, None).unwrap();
        let identity = source.identity;
        let backup = backup_regular(&mut source.file, &path).unwrap();
        drop(source);
        let mut opened = open_regular(&path, true, false, Some(&identity)).unwrap();
        opened.file.set_len(0).unwrap();
        opened.file.write_all(b"partial").unwrap();
        restore_regular(&mut opened.file, &backup).unwrap();
        assert_eq!(fs::read(&path).unwrap(), b"original content");
        fs::remove_file(backup).unwrap();
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn create_new_write_never_replaces_existing_content() {
        let dir = temp_dir("write-new");
        let path = dir.join("file.txt");
        fs::write(&path, b"keep me").unwrap();
        assert!(write_new(path.to_str().unwrap(), &B64.encode(b"new")).is_err());
        assert_eq!(fs::read(&path).unwrap(), b"keep me");
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn atomic_new_write_creates_a_complete_readable_file() {
        let dir = temp_dir("write-new-success");
        let path = dir.join("file.txt");
        assert_eq!(
            write_new(path.to_str().unwrap(), &B64.encode(b"complete")).unwrap(),
            8
        );
        assert_eq!(read(path.to_str().unwrap()).unwrap().size, 8);
        assert_eq!(fs::read(&path).unwrap(), b"complete");
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn create_file_never_truncates_existing_file() {
        let dir = temp_dir("create");
        let path = dir.join("file.txt");
        fs::write(&path, b"keep me").unwrap();
        assert!(create(path.to_str().unwrap(), false).is_err());
        assert_eq!(fs::read(&path).unwrap(), b"keep me");
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn rename_rejects_existing_destination_unless_overwrite_is_explicit() {
        let dir = temp_dir("rename-overwrite");
        let from = dir.join("from.txt");
        let to = dir.join("to.txt");
        fs::write(&from, b"source").unwrap();
        fs::write(&to, b"destination").unwrap();

        let error = rename(from.to_str().unwrap(), to.to_str().unwrap()).unwrap_err();
        assert!(error.to_string().contains("重命名目标已存在"));
        assert_eq!(fs::read(&from).unwrap(), b"source");
        assert_eq!(fs::read(&to).unwrap(), b"destination");

        rename_bound(
            from.to_str().unwrap(),
            to.to_str().unwrap(),
            None,
            None,
            true,
        )
        .unwrap();
        assert!(!from.exists());
        assert_eq!(fs::read(&to).unwrap(), b"source");
        let _ = fs::remove_dir_all(dir);
    }

    #[cfg(unix)]
    #[test]
    fn rename_never_replaces_a_destination_symlink() {
        use std::os::unix::fs::symlink;
        let dir = temp_dir("rename-link");
        let from = dir.join("from.txt");
        let target = dir.join("target.txt");
        let to = dir.join("to.txt");
        fs::write(&from, b"source").unwrap();
        fs::write(&target, b"target").unwrap();
        symlink(&target, &to).unwrap();
        assert!(
            rename_bound(
                from.to_str().unwrap(),
                to.to_str().unwrap(),
                None,
                None,
                true,
            )
            .is_err()
        );
        assert_eq!(fs::read(&target).unwrap(), b"target");
        assert!(fs::symlink_metadata(&to).unwrap().file_type().is_symlink());
        let _ = fs::remove_dir_all(dir);
    }

    #[cfg(unix)]
    #[test]
    fn reads_follow_links_but_writes_and_link_deletion_do_not_follow_them() {
        use std::os::unix::fs::symlink;
        let dir = temp_dir("links");
        let target = dir.join("target.txt");
        let link = dir.join("link.txt");
        fs::write(&target, b"target").unwrap();
        symlink(&target, &link).unwrap();
        assert_eq!(read(link.to_str().unwrap()).unwrap().size, 6);
        assert!(write(link.to_str().unwrap(), &B64.encode(b"changed")).is_err());
        assert_eq!(fs::read(&target).unwrap(), b"target");
        remove(link.to_str().unwrap(), false).unwrap();
        assert!(!link.exists());
        assert_eq!(fs::read(&target).unwrap(), b"target");
        let _ = fs::remove_dir_all(dir);
    }

    #[cfg(unix)]
    #[test]
    fn local_read_rejects_fifo_before_opening() {
        use std::ffi::CString;
        use std::os::raw::c_char;
        use std::os::unix::ffi::OsStrExt;
        unsafe extern "C" {
            fn mkfifo(path: *const c_char, mode: u32) -> i32;
        }
        let dir = temp_dir("fifo");
        let path = dir.join("pipe");
        let c_path = CString::new(path.as_os_str().as_bytes()).unwrap();
        assert_eq!(unsafe { mkfifo(c_path.as_ptr(), 0o600) }, 0);
        assert!(read(path.to_str().unwrap()).is_err());
        let _ = fs::remove_dir_all(dir);
    }

    #[cfg(windows)]
    #[test]
    fn local_read_rejects_device_path() {
        assert!(read(r"\\.\NUL").is_err());
        assert!(read(r"C:\file.txt::$DATA").is_err());
        assert!(read(r"C:\file.txt:stream").is_err());
        assert!(read(r"C:\work\NUL.txt").is_err());
        assert!(read(r"C:\work\COM1.log").is_err());
        assert!(read(r"C:\work\unsafe?.txt").is_err());
        assert!(validate_upload("file.txt:stream", &B64.encode(b"data")).is_err());
        assert!(validate_upload("NUL.txt", &B64.encode(b"data")).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn replacement_preserves_mode_and_updates_mtime() {
        use std::os::unix::fs::PermissionsExt;
        let dir = temp_dir("metadata");
        let path = dir.join("file.txt");
        fs::write(&path, b"old").unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o640)).unwrap();
        let old =
            std::fs::FileTimes::new().set_modified(UNIX_EPOCH + std::time::Duration::from_secs(10));
        fs::File::options()
            .write(true)
            .open(&path)
            .unwrap()
            .set_times(old)
            .unwrap();
        write(path.to_str().unwrap(), &B64.encode(b"new content")).unwrap();
        assert_eq!(
            fs::metadata(&path).unwrap().permissions().mode() & 0o7777,
            0o640
        );
        assert!(
            fs::metadata(&path).unwrap().modified().unwrap()
                > UNIX_EPOCH + std::time::Duration::from_secs(10)
        );
        let _ = fs::remove_dir_all(dir);
    }

    #[cfg(unix)]
    #[test]
    fn atomic_new_file_uses_normal_umask_permissions() {
        use std::os::unix::fs::PermissionsExt;
        let dir = temp_dir("new-mode");
        let control = dir.join("control");
        let path = dir.join("new.txt");
        fs::write(&control, b"control").unwrap();
        write_new(path.to_str().unwrap(), &B64.encode(b"new")).unwrap();
        assert_eq!(
            fs::metadata(&path).unwrap().permissions().mode() & 0o7777,
            fs::metadata(&control).unwrap().permissions().mode() & 0o7777
        );
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn bare_drive_expands_to_root() {
        assert_eq!(expand("D:").to_string_lossy(), "D:\\");
        assert_eq!(expand("d:").to_string_lossy(), "d:\\");
        assert_eq!(expand("D:\\work").to_string_lossy(), "D:\\work");
    }
}
