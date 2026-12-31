//! 真实主机 smoke test：通过环境变量提供凭据，不把任何口令写入仓库。

use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use mssh_lib::model::SessionConfig;
use mssh_lib::ssh::{self, EventSink};
use zeroize::Zeroizing;

#[derive(Default)]
struct Observed {
    statuses: Vec<(String, String)>,
    output: String,
}

impl Observed {
    fn osc_paths(&self) -> Vec<String> {
        let marker = "\x1b]6973;MSSH_CWD;";
        let mut paths = Vec::new();
        let mut rest = self.output.as_str();
        while let Some(start) = rest.find(marker) {
            let payload = &rest[start + marker.len()..];
            let bel = payload.find('\x07');
            let st = payload.find("\x1b\\");
            let end = match (bel, st) {
                (Some(a), Some(b)) => Some(a.min(b)),
                (Some(a), None) => Some(a),
                (None, Some(b)) => Some(b),
                (None, None) => None,
            };
            let Some(end) = end else { break };
            paths.push(payload[..end].to_string());
            rest = &payload[end..];
        }
        paths
    }
}

struct Recorder {
    observed: Mutex<Observed>,
}

impl Recorder {
    fn snapshot(&self) -> (Vec<(String, String)>, Vec<String>, usize) {
        let observed = self.observed.lock().unwrap();
        (
            observed.statuses.clone(),
            observed.osc_paths(),
            observed.output.len(),
        )
    }
}

impl EventSink for Recorder {
    fn status(&self, _session_id: &str, _generation: u64, status: &str, message: Option<String>) {
        self.observed
            .lock()
            .unwrap()
            .statuses
            .push((status.to_string(), message.unwrap_or_default()));
    }

    fn data(&self, _session_id: &str, _generation: u64, data: &str) {
        let mut observed = self.observed.lock().unwrap();
        observed.output.push_str(data);
        if observed.output.len() > 256 * 1024 {
            let drain_to = observed.output.len() - 128 * 1024;
            let boundary = observed
                .output
                .char_indices()
                .find(|(index, _)| *index >= drain_to)
                .map(|(index, _)| index)
                .unwrap_or(observed.output.len());
            observed.output.drain(..boundary);
        }
    }

    fn closed(&self, _session_id: &str, _generation: u64) {}

    fn host_key_prompt_available(&self) -> bool {
        true
    }

    fn confirm_host_key<'a>(
        &'a self,
        _session_id: &'a str,
        _host: &'a str,
        _port: u16,
        _fingerprint: &'a str,
        changed: bool,
    ) -> Pin<Box<dyn Future<Output = bool> + Send + 'a>> {
        Box::pin(async move { !changed })
    }
}

async fn wait_for<T>(timeout: Duration, mut probe: impl FnMut() -> Option<T>) -> Option<T> {
    let deadline = tokio::time::Instant::now() + timeout;
    loop {
        if let Some(value) = probe() {
            return Some(value);
        }
        if tokio::time::Instant::now() >= deadline {
            return None;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

#[tokio::test]
#[ignore = "需要真实主机：设置 MSSH_REAL_HOST/PORT/USER/PASSWORD"]
async fn real_host_reports_pwd_from_shell_integration() {
    let host = std::env::var("MSSH_REAL_HOST").unwrap();
    let port: u16 = std::env::var("MSSH_REAL_PORT")
        .unwrap_or_else(|_| "22".into())
        .parse()
        .unwrap();
    let username = std::env::var("MSSH_REAL_USER").unwrap();
    let password = std::env::var("MSSH_REAL_PASSWORD").unwrap();
    let known_hosts =
        std::env::temp_dir().join(format!("mssh-real-shell-known-{}.tmp", std::process::id()));
    std::fs::write(&known_hosts, "").unwrap();
    ssh::set_known_hosts_path_for_tests(known_hosts.clone());

    let sink = Arc::new(Recorder {
        observed: Mutex::new(Observed::default()),
    });
    let id = "real-shell-smoke";
    let generation = 7;
    let config = SessionConfig {
        id: id.into(),
        client_generation: generation,
        kind: "ssh".into(),
        name: "real smoke".into(),
        host,
        port,
        username,
        directory: "test".into(),
        auth_method: "password".into(),
        password: Some(Zeroizing::new(password)),
        key_passphrase: None,
        secret_id: None,
        private_key_path: None,
        protocol: None,
        local_shell: None,
        color: None,
        created_at: 0,
        trust_new_host_key: true,
        trust_changed_host_key: false,
    };

    let connect_result = ssh::connect(sink.clone(), config).await;
    assert!(connect_result.is_ok());
    let connected = wait_for(Duration::from_secs(2), || {
        let (statuses, _, _) = sink.snapshot();
        statuses
            .iter()
            .find(|(status, _)| status == "connected" || status == "error")
            .cloned()
    })
    .await;
    let Some((status, message)) = connected else {
        panic!("等待真实主机连接状态超时");
    };
    assert_eq!(status, "connected", "真实主机连接失败：{message}");

    let initial_paths = wait_for(Duration::from_secs(10), || {
        let (_, paths, _) = sink.snapshot();
        (!paths.is_empty()).then_some(paths)
    })
    .await
    .expect("连接成功但未收到 shell 集成上报的 OSC 6973 目录");
    let initial = initial_paths.last().cloned().unwrap();
    assert!(initial.starts_with('/'), "初始目录应为绝对路径");
    println!(
        "real host shell integration: initial cwd reported, length={}",
        initial.len()
    );

    ssh::write_generation(id, generation, "cd /tmp\r".into())
        .await
        .unwrap();
    let after_tmp = wait_for(Duration::from_secs(8), || {
        let (_, paths, _) = sink.snapshot();
        paths
            .iter()
            .rev()
            .find(|path| path.as_str() == "/tmp")
            .cloned()
    })
    .await;
    assert_eq!(
        after_tmp.as_deref(),
        Some("/tmp"),
        "执行 cd /tmp 后未上报 /tmp"
    );
    println!("cd /tmp followed from remote-reported PWD");

    let baseline = sink.snapshot().1.len();
    ssh::write_generation(id, generation, "cd ~\r".into())
        .await
        .unwrap();
    let after_home = wait_for(Duration::from_secs(8), || {
        let (_, paths, _) = sink.snapshot();
        paths
            .iter()
            .skip(baseline)
            .find(|path| *path == &initial)
            .cloned()
    })
    .await;
    assert_eq!(
        after_home.as_deref(),
        Some(initial.as_str()),
        "执行 cd ~ 后应回到初始家目录"
    );
    println!("cd ~ followed from remote-reported PWD");

    let dyn_sink: Arc<dyn EventSink> = sink;
    ssh::disconnect(&dyn_sink, id).await.unwrap();
    let _ = std::fs::remove_file(known_hosts);
}
