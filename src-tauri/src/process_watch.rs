//! 远程进程结束监控：在独立 SSH 子通道里周期性执行 `ps`，不污染终端。
//!
//! 每个监控任务绑定 sessionId + generation；连接断开或重连时由 ssh.rs 调用
//! cancel_generation 停掉旧任务，避免新连接上的同 PID 被误判成同一个进程。
//!
//! 判定要点：
//! - stat 首字符为 Z/X 视为已结束（僵尸态 `kill -0` 仍成功，会漏报）；
//! - 记录首次探测到的 comm + lstart，每次比对，防止 PID 被新进程复用；
//! - 首次/中途读不到进程都需要连续两次确认，避免一次网络抖动误报。

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, Mutex};

use anyhow::{Result, anyhow, bail};
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_notification::NotificationExt;
use tokio::sync::watch;
use tokio::time::{Duration, sleep};

use crate::ssh;

const POLL_INTERVAL: Duration = Duration::from_secs(3);
const MAX_CONSECUTIVE_ERRORS: u32 = 3;
static NEXT_ID: AtomicU64 = AtomicU64::new(1);

/// PID 必须严格是纯数字，拼进 shell 命令前先过这一关。
pub fn validate_pid(raw: &str) -> Result<u32> {
    if raw.is_empty() || !raw.bytes().all(|b| b.is_ascii_digit()) {
        bail!("PID 只能输入纯数字");
    }
    let pid = raw
        .parse::<u32>()
        .map_err(|_| anyhow!("PID 超出有效范围（1 - 4294967295）"))?;
    if pid == 0 {
        bail!("PID 必须大于 0");
    }
    Ok(pid)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PsProbe {
    pub stat: String,
    pub comm: String,
    pub lstart: String,
}

/// 解析 `ps -p N -o stat=,comm=,lstart=` 的输出。
/// comm 可能带空格，lstart 固定为末尾 5 个字段（如 "Mon Dec 22 14:10:00 2025"），
/// 所以从尾部切启动时间，而不是 splitn(3)。
pub fn parse_ps_probe(output: &str) -> Option<PsProbe> {
    for line in output.lines() {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        let fields: Vec<&str> = line.split_whitespace().collect();
        if fields.len() < 7 {
            continue;
        }
        let stat = fields[0];
        // ps 的状态首字符只可能是这些；同时挡掉 "Last login:" 之类的 shell 横幅
        let valid_first = matches!(
            stat.chars().next(),
            Some('D' | 'R' | 'S' | 'T' | 't' | 'W' | 'X' | 'Z' | 'I' | '?')
        );
        if !valid_first || stat.len() > 5 {
            continue;
        }
        let tail = &fields[fields.len() - 5..];
        // 星期/月份随远端 locale 变化（中文、德文都常见），不限制它们的长度；
        // 只校验日/时/年三段，避免把 "Last login:" 这类横幅误认成 ps 行。
        let lstart_shape = !tail[0].is_empty()
            && !tail[1].is_empty()
            && !tail[2].is_empty()
            && tail[2].len() <= 2
            && tail[2].bytes().all(|b| b.is_ascii_digit())
            && tail[3].contains(':')
            && tail[4].len() == 4
            && tail[4].bytes().all(|b| b.is_ascii_digit());
        if !lstart_shape {
            continue;
        }
        return Some(PsProbe {
            stat: stat.to_string(),
            comm: fields[1..fields.len() - 5].join(" "),
            lstart: tail.join(" "),
        });
    }
    None
}

/// 远端 ps 本身不可用时，不能把它当成「进程已结束」误报。
pub fn ps_command_error(output: &str) -> Option<String> {
    let lower = output.to_ascii_lowercase();
    const MARKERS: [&str; 5] = [
        "command not found",
        "unrecognized option",
        "illegal option",
        "unknown option",
        "invalid option",
    ];
    if MARKERS.iter().any(|m| lower.contains(m)) {
        Some(output.trim().to_string())
    } else {
        None
    }
}

/// 返回 Some(原因) 表示这次探测应当结束监控。
pub fn finish_reason(current: Option<&PsProbe>, baseline: &PsProbe) -> Option<String> {
    let Some(current) = current else {
        return Some("进程已结束".to_string());
    };
    match current.stat.chars().next().unwrap_or('?') {
        'Z' | 'X' | 'x' => return Some("进程已结束（僵尸/退出态）".to_string()),
        _ => {}
    }
    if current.comm != baseline.comm || current.lstart != baseline.lstart {
        return Some("原进程已结束，PID 已被其他进程占用".to_string());
    }
    None
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WatchStatus {
    pub id: String,
    pub session_id: String,
    pub pid: u32,
    pub label: String,
    /// watching / finished / error
    pub state: String,
    pub detail: Option<String>,
}

#[derive(Clone, Serialize)]
struct WatchEvent {
    watch: WatchStatus,
}

#[derive(Clone, Serialize)]
struct FinishedEvent {
    watch: WatchStatus,
    notified: bool,
    /// 事件发生时主窗口是否处于前台（可见、未最小化且获得焦点）。
    /// 后台完成由 Rust 直接发系统通知；前台完成不打扰用户，由前端亮数字角标。
    foreground: bool,
}

struct WatchEntry {
    status: Arc<Mutex<WatchStatus>>,
    generation: u64,
    cancel: watch::Sender<bool>,
}

static WATCHES: LazyLock<Mutex<HashMap<String, Arc<WatchEntry>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

fn update_status(entry: &WatchEntry, state: &str, detail: Option<String>) -> WatchStatus {
    let mut status = match entry.status.lock() {
        Ok(status) => status,
        Err(_) => return WatchStatus {
            id: String::new(),
            session_id: String::new(),
            pid: 0,
            label: String::new(),
            state: state.to_string(),
            detail,
        },
    };
    status.state = state.to_string();
    status.detail = detail;
    status.clone()
}

fn probe_command(pid: u32) -> String {
    // 固定用 POSIX sh 执行，避免远端登录 shell 是 csh/fish 时语法不一致。
    // PID 已通过纯数字校验，拼进命令不存在注入面。
    format!(
        "sh -c 'command -v ps >/dev/null 2>&1 || echo __MSSH_NO_PS__; ps -p {pid} -o stat=,comm=,lstart= 2>&1 || true'"
    )
}

async fn finish(
    app: &AppHandle,
    entry: &WatchEntry,
    cancel_rx: &watch::Receiver<bool>,
    reason: String,
    state: &str,
) {
    // 用户已删除或连接已断开时不再发通知
    if *cancel_rx.borrow() {
        return;
    }
    let status = update_status(entry, state, Some(reason.clone()));
    // 只有主窗口确实在用户眼前时才走应用内数字角标；其他情况都算后台，需要系统通知。
    let foreground = app
        .get_webview_window("main")
        .map(|window| {
            window.is_focused().unwrap_or(false)
                && window.is_visible().unwrap_or(true)
                && !window.is_minimized().unwrap_or(false)
        })
        .unwrap_or(false);
    let notified = if foreground {
        false
    } else {
        let body = format!("{} (PID {}) {}", status.label, status.pid, reason);
        app.notification()
            .builder()
            .title("MSSH 进程监控")
            .body(body)
            .show()
            .is_ok()
    };
    let _ = app.emit(
        "process://finished",
        FinishedEvent {
            watch: status,
            notified,
            foreground,
        },
    );
}

/// 添加监控，返回监控 id。PID 与 generation 都在后端校验，前端传字符串避免精度问题。
pub fn add(
    app: AppHandle,
    session_id: String,
    generation: u64,
    pid_raw: String,
    label: String,
) -> Result<String> {
    if generation == 0 {
        bail!("连接尚未就绪，无法添加监控");
    }
    let pid = validate_pid(&pid_raw)?;
    // 会话必须是当前代次的活跃连接，否则旧页面发来的请求会被拒绝
    ssh::session_handle_generation(&session_id, generation)?;

    let id = format!("w{}", NEXT_ID.fetch_add(1, Ordering::SeqCst));
    let label = if label.trim().is_empty() {
        format!("PID {pid}")
    } else {
        label.trim().chars().take(60).collect()
    };
    let status = WatchStatus {
        id: id.clone(),
        session_id: session_id.clone(),
        pid,
        label: label.clone(),
        state: "watching".to_string(),
        detail: Some("正在确认进程…".to_string()),
    };
    let (cancel_tx, cancel_rx) = watch::channel(false);
    let entry = Arc::new(WatchEntry {
        status: Arc::new(Mutex::new(status)),
        generation,
        cancel: cancel_tx,
    });
    {
        let mut watches = WATCHES.lock().map_err(|_| anyhow!("监控表已损坏"))?;
        watches.insert(id.clone(), entry.clone());
    }

    let task_entry = entry.clone();
    let task_app = app.clone();
    let task_session = session_id.clone();
    // Commands are dispatched from Tauri's main thread; use its shared async runtime
    // instead of calling tokio::spawn directly (no reactor is active there).
    tauri::async_runtime::spawn(async move {
        let mut baseline: Option<PsProbe> = None;
        let mut misses = 0u32;
        let mut errors = 0u32;
        let command = probe_command(pid);

        loop {
            if *cancel_rx.borrow() {
                return;
            }
            if ssh::session_handle_generation(&task_session, generation).is_err() {
                finish(
                    &task_app,
                    &task_entry,
                    &cancel_rx,
                    "连接已断开，监控已停止".to_string(),
                    "error",
                )
                .await;
                return;
            }

            match ssh::exec_capture_generation(&task_session, generation, &command).await {
                Ok(output) => {
                    errors = 0;
                    if output.contains("__MSSH_NO_PS__")
                        || ps_command_error(&output).is_some()
                    {
                        finish(
                            &task_app,
                            &task_entry,
                            &cancel_rx,
                            "远端 ps 命令不可用，无法监控".to_string(),
                            "error",
                        )
                        .await;
                        return;
                    }
                    match parse_ps_probe(&output) {
                        Some(current) => {
                            misses = 0;
                            if let Some(baseline) = &baseline {
                                if let Some(reason) = finish_reason(Some(&current), baseline) {
                                    finish(&task_app, &task_entry, &cancel_rx, reason, "finished").await;
                                    return;
                                }
                            } else {
                                baseline = Some(current.clone());
                                let status = update_status(
                                    &task_entry,
                                    "watching",
                                    Some(format!("正在监控 {} (PID {})", current.comm, pid)),
                                );
                                let _ = task_app.emit("process://watch", WatchEvent { watch: status });
                            }
                        }
                        None => {
                            misses += 1;
                            // 首次读不到 / 中途读不到都要两次确认，避免单次抖动误报
                            if misses >= 2 {
                                let reason = if baseline.is_some() {
                                    "进程已结束".to_string()
                                } else {
                                    "未找到该进程，可能已结束或 PID 无效".to_string()
                                };
                                finish(&task_app, &task_entry, &cancel_rx, reason, "finished").await;
                                return;
                            }
                        }
                    }
                }
                Err(err) => {
                    // 偶发的通道超时不该立刻判进程结束；连续失败才停止监控
                    errors += 1;
                    if errors >= MAX_CONSECUTIVE_ERRORS {
                        finish(
                            &task_app,
                            &task_entry,
                            &cancel_rx,
                            format!("监控失败：{err}"),
                            "error",
                        )
                        .await;
                        return;
                    }
                }
            }
            sleep(POLL_INTERVAL).await;
        }
    });

    Ok(id)
}

pub fn remove(id: &str) -> Result<()> {
    let entry = {
        let mut watches = WATCHES.lock().map_err(|_| anyhow!("监控表已损坏"))?;
        watches.remove(id)
    };
    match entry {
        Some(entry) => {
            let _ = entry.cancel.send(true);
            Ok(())
        }
        None => bail!("监控不存在: {id}"),
    }
}

/// 断开连接时停掉对应代次的全部监控（精确匹配 generation，避免误杀新连接）。
pub fn cancel_generation(session_id: &str, generation: u64) {
    let cancelled = {
        let Ok(mut watches) = WATCHES.lock() else {
            return;
        };
        let mut cancelled = Vec::new();
        watches.retain(|id, entry| {
            let Ok(status) = entry.status.lock() else {
                return true;
            };
            if status.session_id == session_id && entry.generation == generation {
                cancelled.push((id.clone(), entry.clone()));
                false
            } else {
                true
            }
        });
        cancelled
    };
    for (_, entry) in cancelled {
        let _ = entry.cancel.send(true);
    }
}

pub fn list() -> Result<Vec<WatchStatus>> {
    let watches = WATCHES.lock().map_err(|_| anyhow!("监控表已损坏"))?;
    let mut out: Vec<WatchStatus> = watches
        .values()
        .filter_map(|entry| entry.status.lock().ok().map(|s| s.clone()))
        .collect();
    out.sort_by(|a, b| a.id.cmp(&b.id));
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pid_must_be_plain_decimal_digits() {
        assert_eq!(validate_pid("1234").unwrap(), 1234);
        assert!(validate_pid("").is_err());
        assert!(validate_pid("12a4").is_err());
        assert!(validate_pid("-1").is_err());
        assert!(validate_pid("1 2").is_err());
        assert!(validate_pid("0").is_err());
        assert!(validate_pid("4294967296").is_err());
    }

    #[test]
    fn parse_ps_keeps_command_name_with_spaces() {
        let probe = parse_ps_probe("Ss   java -jar app.jar   Mon Dec 22 14:10:00 2025\n")
            .expect("应能解析 ps 输出");
        assert_eq!(probe.stat, "Ss");
        assert_eq!(probe.comm, "java -jar app.jar");
        assert_eq!(probe.lstart, "Mon Dec 22 14:10:00 2025");
    }

    #[test]
    fn parse_ps_skips_banners_and_malformed_lines() {
        let output = "Last login: Tue Dec 22 14:00:00 2025\nR   nginx  Tue Dec 23 09:00:00 2025\n";
        let probe = parse_ps_probe(output).unwrap();
        assert_eq!(probe.comm, "nginx");
        assert!(parse_ps_probe("ps: unrecognized option -- lstart").is_none());
        assert!(parse_ps_probe("").is_none());
    }

    #[test]
    fn zombie_and_pid_reuse_are_treated_as_finished() {
        let baseline = parse_ps_probe("Ss nginx Mon Dec 22 14:10:00 2025").unwrap();
        let zombie = parse_ps_probe("Zs nginx Mon Dec 22 14:10:00 2025").unwrap();
        assert!(finish_reason(Some(&zombie), &baseline).unwrap().contains("僵尸"));

        let reused = parse_ps_probe("Ss nginx Mon Dec 22 15:10:00 2025").unwrap();
        assert!(finish_reason(Some(&reused), &baseline).unwrap().contains("PID"));

        let renamed = parse_ps_probe("Ss python3 Mon Dec 22 14:10:00 2025").unwrap();
        assert!(finish_reason(Some(&renamed), &baseline).is_some());

        let same = parse_ps_probe("Ss nginx Mon Dec 22 14:10:00 2025").unwrap();
        assert!(finish_reason(Some(&same), &baseline).is_none());
        assert_eq!(finish_reason(None, &baseline).unwrap(), "进程已结束");
    }

    #[test]
    fn ps_option_errors_are_not_mistaken_for_exited_process() {
        assert!(ps_command_error("ps: unrecognized option '--lstart'").is_some());
        assert!(ps_command_error("sh: ps: command not found").is_some());
        assert!(ps_command_error("").is_none());
        assert!(ps_command_error("Ss nginx Mon Dec 22 14:10:00 2025").is_none());
    }
}
