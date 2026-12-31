//! 本地伪终端：PowerShell 与 CMD 通过 Windows ConPTY 运行。
//!
//! 复用 SSH 的事件协议，前端终端渲染、输入和尺寸同步无需区分远程与本地。

use std::collections::HashMap;
use std::io::{Read, Write};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, LazyLock, Mutex};

use anyhow::{Context, Result, anyhow, bail};
use portable_pty::{ChildKiller, CommandBuilder, MasterPty, PtySize, native_pty_system};

use crate::model::SessionConfig;
use crate::ssh::{EventSink, Utf8Decoder};

struct LocalSession {
    generation: u64,
    closed: Arc<AtomicBool>,
    master: Box<dyn MasterPty + Send>,
    writer: Mutex<Box<dyn Write + Send>>,
    killer: Mutex<Box<dyn ChildKiller + Send + Sync>>,
}

static SESSIONS: LazyLock<Mutex<HashMap<String, LocalSession>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

fn shell_candidates(shell: &str) -> Result<Vec<(String, Vec<String>)>> {
    match shell {
        "cmd" => {
            let mut candidates = Vec::new();
            if let Some(comspec) = std::env::var_os("COMSPEC") {
                let comspec = comspec.to_string_lossy().into_owned();
                if !comspec.is_empty() {
                    candidates.push((comspec, vec!["/Q".into()]));
                }
            }
            if !candidates
                .iter()
                .any(|(program, _)| program.eq_ignore_ascii_case("cmd.exe"))
            {
                candidates.push(("cmd.exe".into(), vec!["/Q".into()]));
            }
            Ok(candidates)
        }
        "powershell" => {
            #[cfg(windows)]
            let candidates = vec![
                ("pwsh.exe".to_string(), vec!["-NoLogo".to_string()]),
                ("powershell.exe".to_string(), vec!["-NoLogo".to_string()]),
            ];
            #[cfg(not(windows))]
            let candidates = vec![
                ("pwsh".to_string(), vec!["-NoLogo".to_string()]),
                ("powershell".to_string(), vec!["-NoLogo".to_string()]),
            ];
            Ok(candidates)
        }
        other => bail!("不支持的本地终端类型：{other}"),
    }
}

fn make_command(program: &str, args: &[String], cwd: Option<&std::path::Path>) -> CommandBuilder {
    let mut command = CommandBuilder::new(program);
    command.args(args);
    if let Some(cwd) = cwd {
        command.cwd(cwd);
    }
    command.env("TERM", "xterm-256color");
    command.env("COLORTERM", "truecolor");
    command
}

pub fn connect(sink: Arc<dyn EventSink>, config: SessionConfig) -> Result<()> {
    let shell = config.local_shell.as_deref().unwrap_or("powershell");
    let candidates = shell_candidates(shell)?;
    let generation = config.client_generation.max(1);
    let home = dirs::home_dir();
    let pty_system = native_pty_system();
    let size = PtySize {
        rows: 24,
        cols: 80,
        pixel_width: 0,
        pixel_height: 0,
    };

    let mut spawned = None;
    let mut failures = Vec::new();
    for (program, args) in &candidates {
        let pair = match pty_system.openpty(size) {
            Ok(pair) => pair,
            Err(error) => {
                failures.push(format!("{program}: {error}"));
                continue;
            }
        };
        let child = match pair
            .slave
            .spawn_command(make_command(program, args, home.as_deref()))
        {
            Ok(child) => child,
            Err(error) => {
                failures.push(format!("{program}: {error}"));
                continue;
            }
        };
        let reader = pair
            .master
            .try_clone_reader()
            .context("无法读取本地终端输出")?;
        let writer = pair.master.take_writer().context("无法写入本地终端")?;
        drop(pair.slave);
        spawned = Some((pair.master, child, reader, writer));
        break;
    }
    let Some((master, mut child, mut reader, writer)) = spawned else {
        bail!(
            "无法启动本地{}：{}",
            if shell == "cmd" {
                " CMD"
            } else {
                " PowerShell"
            },
            failures.join("；")
        );
    };

    if let Some(previous) = SESSIONS
        .lock()
        .map_err(|_| anyhow!("本地终端会话表已损坏"))?
        .remove(&config.id)
    {
        terminate(previous);
    }

    let closed = Arc::new(AtomicBool::new(false));
    let killer = child.clone_killer();
    SESSIONS
        .lock()
        .map_err(|_| anyhow!("本地终端会话表已损坏"))?
        .insert(
            config.id.clone(),
            LocalSession {
                generation,
                closed: closed.clone(),
                master,
                writer: Mutex::new(writer),
                killer: Mutex::new(killer),
            },
        );

    sink.status(&config.id, generation, "connected", None);

    let reader_id = config.id.clone();
    let reader_sink = sink.clone();
    std::thread::Builder::new()
        .name(format!("mssh-local-{reader_id}"))
        .spawn(move || {
            let mut decoder = Utf8Decoder::default();
            let mut buffer = [0u8; 8192];
            loop {
                match reader.read(&mut buffer) {
                    Ok(0) => break,
                    Ok(read) => {
                        let text = decoder.decode(&buffer[..read]);
                        if !text.is_empty() {
                            reader_sink.data(&reader_id, generation, &text);
                        }
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
                    Err(_) => break,
                }
            }
        })
        .context("无法创建本地终端读取线程")?;

    let watcher_sink = sink.clone();
    let watcher_id = config.id;
    let watcher_thread_name = format!("mssh-local-wait-{watcher_id}");
    std::thread::Builder::new()
        .name(watcher_thread_name)
        .spawn(move || {
            let _ = child.wait();
            // ConPTY 的输出管道要等主端关闭后才会 EOF；先让读取线程把退出前的最后输出排空。
            std::thread::sleep(std::time::Duration::from_millis(30));
            let removed = {
                let Ok(mut sessions) = SESSIONS.lock() else {
                    return;
                };
                let matches = sessions
                    .get(&watcher_id)
                    .is_some_and(|session| session.generation == generation);
                matches.then(|| sessions.remove(&watcher_id)).flatten()
            };
            let Some(session) = removed else { return };
            if session.closed.swap(true, Ordering::SeqCst) {
                return;
            }
            terminate(session);
            watcher_sink.status(&watcher_id, generation, "closed", None);
            watcher_sink.closed(&watcher_id, generation);
        })
        .context("无法创建本地终端等待线程")?;

    Ok(())
}

pub fn write(session_id: &str, generation: u64, data: &str) -> Result<()> {
    let mut sessions = SESSIONS
        .lock()
        .map_err(|_| anyhow!("本地终端会话表已损坏"))?;
    let session = sessions
        .get_mut(session_id)
        .filter(|session| generation == 0 || session.generation == generation)
        .ok_or_else(|| anyhow!("本地终端不存在或已断开"))?;
    let mut writer = session
        .writer
        .lock()
        .map_err(|_| anyhow!("本地终端写入器已损坏"))?;
    writer
        .write_all(data.as_bytes())
        .context("写入本地终端失败")?;
    writer.flush().context("刷新本地终端失败")
}

pub fn resize(session_id: &str, generation: u64, cols: u32, rows: u32) -> Result<()> {
    let sessions = SESSIONS
        .lock()
        .map_err(|_| anyhow!("本地终端会话表已损坏"))?;
    let session = sessions
        .get(session_id)
        .filter(|session| generation == 0 || session.generation == generation)
        .ok_or_else(|| anyhow!("本地终端不存在或已断开"))?;
    session
        .master
        .resize(PtySize {
            rows: rows.clamp(1, 1000) as u16,
            cols: cols.clamp(1, 1000) as u16,
            pixel_width: 0,
            pixel_height: 0,
        })
        .context("调整本地终端尺寸失败")
}

fn terminate(session: LocalSession) {
    session.closed.store(true, Ordering::SeqCst);
    if let Ok(mut killer) = session.killer.lock() {
        let _ = killer.kill();
    }
}

pub fn disconnect(sink: &Arc<dyn EventSink>, session_id: &str, generation: u64) -> Result<()> {
    let removed = {
        let mut sessions = SESSIONS
            .lock()
            .map_err(|_| anyhow!("本地终端会话表已损坏"))?;
        let matches = sessions
            .get(session_id)
            .is_some_and(|session| generation == 0 || session.generation == generation);
        if matches {
            sessions.remove(session_id)
        } else {
            None
        }
    };
    let Some(session) = removed else {
        return Ok(());
    };
    let actual_generation = session.generation;
    terminate(session);
    sink.closed(session_id, actual_generation);
    sink.status(session_id, actual_generation, "closed", None);
    Ok(())
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    use std::sync::Condvar;
    use std::time::{Duration, Instant};

    #[derive(Default)]
    struct State {
        statuses: Vec<(String, Option<String>)>,
        output: String,
        closed: bool,
    }

    #[derive(Default)]
    struct Recorder {
        state: Mutex<State>,
        changed: Condvar,
    }

    impl Recorder {
        fn wait_for(&self, timeout: Duration, predicate: impl Fn(&State) -> bool) -> bool {
            let deadline = Instant::now() + timeout;
            let mut state = self.state.lock().unwrap();
            loop {
                if predicate(&state) {
                    return true;
                }
                let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
                    return false;
                };
                let (next, result) = self.changed.wait_timeout(state, remaining).unwrap();
                state = next;
                if result.timed_out() {
                    return predicate(&state);
                }
            }
        }
    }

    impl EventSink for Recorder {
        fn status(
            &self,
            _session_id: &str,
            _generation: u64,
            status: &str,
            message: Option<String>,
        ) {
            self.state
                .lock()
                .unwrap()
                .statuses
                .push((status.to_string(), message));
            self.changed.notify_all();
        }

        fn data(&self, session_id: &str, generation: u64, data: &str) {
            self.state.lock().unwrap().output.push_str(data);
            self.changed.notify_all();
            if data.contains("\x1b[6n") {
                let _ = write(session_id, generation, "\x1b[1;1R");
            }
        }

        fn closed(&self, _session_id: &str, _generation: u64) {
            self.state.lock().unwrap().closed = true;
            self.changed.notify_all();
        }
    }

    fn config(id: &str, shell: &str) -> SessionConfig {
        SessionConfig {
            id: id.into(),
            client_generation: 11,
            kind: "local".into(),
            name: "local test".into(),
            host: "localhost".into(),
            port: 0,
            username: String::new(),
            directory: "test".into(),
            auth_method: "none".into(),
            password: None,
            key_passphrase: None,
            secret_id: None,
            private_key_path: None,
            protocol: None,
            local_shell: Some(shell.into()),
            color: None,
            created_at: 0,
            trust_new_host_key: false,
            trust_changed_host_key: false,
        }
    }

    fn run_shell(shell: &str, marker: &str) {
        let sink = Arc::new(Recorder::default());
        let id = format!("local-{shell}-{}", std::process::id());
        let sink_dyn: Arc<dyn EventSink> = sink.clone();
        connect(sink_dyn.clone(), config(&id, shell)).unwrap();
        assert!(sink.wait_for(Duration::from_secs(2), |state| {
            state
                .statuses
                .iter()
                .any(|(status, _)| status == "connected")
        }));

        write(&id, 11, &format!("echo {marker}\r\n")).unwrap();
        assert!(
            sink.wait_for(Duration::from_secs(20), |state| state
                .output
                .contains(marker)),
            "{shell} 没有输出测试标记：{}",
            sink.state.lock().unwrap().output
        );
        resize(&id, 11, 100, 30).unwrap();
        // ConPTY 在尺寸变化后会发出光标位置查询；等测试终端完成应答再发送退出命令。
        std::thread::sleep(Duration::from_millis(150));
        assert!(write(&id, 11, "exit\r\n").is_ok());
        assert!(
            sink.wait_for(Duration::from_secs(10), |state| state.closed),
            "{shell} 退出后没有收到关闭事件"
        );
        disconnect(&sink_dyn, &id, 11).unwrap();
    }

    #[test]
    fn cmd_round_trip_writes_resizes_and_exits() {
        run_shell("cmd", "MSSH_LOCAL_CMD_OK");
    }

    #[test]
    fn powershell_round_trip_writes_resizes_and_exits() {
        run_shell("powershell", "MSSH_LOCAL_PS_OK");
    }
}
