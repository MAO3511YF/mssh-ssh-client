//! 端到端验证：本地起一个 russh SSH 服务端，走真实的 connect/write/resize/disconnect，
//! 检查前端三个事件是否按约定发出。

use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use bytes::Bytes;
use mssh_lib::model::SessionConfig;
use mssh_lib::ssh::{self, EventSink};
use russh::keys::{Algorithm, PrivateKey};
use russh::server::{
    self, Auth, ChannelOpenHandle, Msg as ServerMsg, Server as _, Session as ServerSession,
};
use russh::{Channel, ChannelId};
use tokio::net::TcpListener;
use zeroize::Zeroizing;

static TEST_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

fn isolate_known_hosts() -> std::path::PathBuf {
    static PATH: OnceLock<std::path::PathBuf> = OnceLock::new();
    PATH.get_or_init(|| {
        let path =
            std::env::temp_dir().join(format!("mssh-known-hosts-{}.tmp", std::process::id()));
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).unwrap();
        }
        std::fs::write(&path, "").unwrap();
        ssh::set_known_hosts_path_for_tests(path.clone());
        path
    })
    .clone()
}

#[derive(Clone)]
struct Recorder {
    events: Arc<Mutex<Vec<(String, String)>>>,
    accept_new: bool,
}

impl Default for Recorder {
    fn default() -> Self {
        Self {
            events: Arc::new(Mutex::new(Vec::new())),
            accept_new: true,
        }
    }
}

impl Recorder {
    fn push(&self, kind: &str, value: String) {
        self.events.lock().unwrap().push((kind.to_string(), value));
    }

    fn has(&self, kind: &str, needle: &str) -> bool {
        self.events
            .lock()
            .unwrap()
            .iter()
            .any(|(k, v)| k == kind && v.contains(needle))
    }

    fn count(&self, kind: &str, needle: &str) -> usize {
        self.events
            .lock()
            .unwrap()
            .iter()
            .filter(|(k, v)| k == kind && v.contains(needle))
            .count()
    }

    fn dump(&self) -> String {
        format!("{:?}", self.events.lock().unwrap())
    }
}

impl EventSink for Recorder {
    fn status(&self, session_id: &str, _generation: u64, status: &str, message: Option<String>) {
        self.push(
            "status",
            format!("{session_id}:{status}:{}", message.unwrap_or_default()),
        );
    }

    fn data(&self, _session_id: &str, _generation: u64, data: &str) {
        self.push("data", data.to_string());
    }

    fn closed(&self, session_id: &str, _generation: u64) {
        self.push("closed", session_id.to_string());
    }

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
        let accept = if changed { false } else { self.accept_new };
        Box::pin(async move { accept })
    }
}

/// 模拟前端应用内确认框：握手在这里挂起，等测试里「用户」通过 oneshot 回传选择。
struct DeferredHostKeySink {
    gate: Mutex<Option<tokio::sync::oneshot::Sender<bool>>>,
    seen: tokio::sync::Notify,
    events: Arc<Mutex<Vec<(String, String)>>>,
}

impl EventSink for DeferredHostKeySink {
    fn status(&self, session_id: &str, _generation: u64, status: &str, message: Option<String>) {
        self.events.lock().unwrap().push((
            "status".to_string(),
            format!("{session_id}:{status}:{}", message.unwrap_or_default()),
        ));
    }
    fn data(&self, _session_id: &str, _generation: u64, _data: &str) {}
    fn closed(&self, session_id: &str, _generation: u64) {
        self.events
            .lock()
            .unwrap()
            .push(("closed".to_string(), session_id.to_string()));
    }
    fn host_key_prompt_available(&self) -> bool {
        true
    }
    fn confirm_host_key<'a>(
        &'a self,
        _session_id: &'a str,
        _host: &'a str,
        _port: u16,
        _fingerprint: &'a str,
        _changed: bool,
    ) -> Pin<Box<dyn Future<Output = bool> + Send + 'a>> {
        Box::pin(async move {
            let receiver = {
                let (sender, receiver) = tokio::sync::oneshot::channel();
                *self.gate.lock().unwrap() = Some(sender);
                self.seen.notify_one();
                receiver
            };
            receiver.await.unwrap_or(false)
        })
    }
}

async fn wait_until(rec: &Recorder, kind: &str, needle: &str) {
    for _ in 0..120 {
        if rec.has(kind, needle) {
            return;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("等待 {kind}={needle} 超时，实际事件：{}", rec.dump());
}

/// 测试用 SSH 服务端：接受任意密码，开 shell 后把收到的数据原样回显。
#[derive(Clone)]
struct EchoServer;

impl server::Server for EchoServer {
    type Handler = Self;

    fn new_client(&mut self, _addr: Option<std::net::SocketAddr>) -> Self {
        self.clone()
    }
}

impl server::Handler for EchoServer {
    type Error = russh::Error;

    async fn auth_password(&mut self, _user: &str, _password: &str) -> Result<Auth, Self::Error> {
        Ok(Auth::Accept)
    }

    async fn channel_open_session(
        &mut self,
        _channel: Channel<ServerMsg>,
        reply: ChannelOpenHandle,
        _session: &mut ServerSession,
    ) -> Result<(), Self::Error> {
        reply.accept().await;
        Ok(())
    }

    async fn pty_request(
        &mut self,
        channel: ChannelId,
        _term: &str,
        _cols: u32,
        _rows: u32,
        _px: u32,
        _py: u32,
        _modes: &[(russh::Pty, u32)],
        session: &mut ServerSession,
    ) -> Result<(), Self::Error> {
        let _ = session.channel_success(channel);
        Ok(())
    }

    async fn shell_request(
        &mut self,
        channel: ChannelId,
        session: &mut ServerSession,
    ) -> Result<(), Self::Error> {
        let _ = session.channel_success(channel);
        Ok(())
    }

    async fn exec_request(
        &mut self,
        channel: ChannelId,
        _data: &[u8],
        session: &mut ServerSession,
    ) -> Result<(), Self::Error> {
        let _ = session.channel_failure(channel);
        Ok(())
    }

    async fn data(
        &mut self,
        channel: ChannelId,
        data: &[u8],
        session: &mut ServerSession,
    ) -> Result<(), Self::Error> {
        if data == b"FLOOD" {
            for i in 0..150 {
                session.data(channel, Bytes::from(format!("chunk-{i:03}\r\n")))?;
            }
            return Ok(());
        }
        let mut out = b"ECHO:".to_vec();
        out.extend_from_slice(data);
        out.extend_from_slice(b"\r\n");
        session.data(channel, out)?;
        Ok(())
    }
}

#[derive(Clone, Copy)]
enum ShellMode {
    Reject,
    Slow,
    CloseAfterSuccess,
    EofAfterSuccess,
}

#[derive(Clone, Copy)]
struct ControlServer {
    shell: ShellMode,
}

impl server::Server for ControlServer {
    type Handler = Self;
    fn new_client(&mut self, _addr: Option<std::net::SocketAddr>) -> Self {
        *self
    }
}

impl server::Handler for ControlServer {
    type Error = russh::Error;

    async fn auth_password(&mut self, _user: &str, _password: &str) -> Result<Auth, Self::Error> {
        Ok(Auth::Accept)
    }

    async fn channel_open_session(
        &mut self,
        _channel: Channel<ServerMsg>,
        reply: ChannelOpenHandle,
        _session: &mut ServerSession,
    ) -> Result<(), Self::Error> {
        reply.accept().await;
        Ok(())
    }

    async fn pty_request(
        &mut self,
        channel: ChannelId,
        _term: &str,
        _cols: u32,
        _rows: u32,
        _px: u32,
        _py: u32,
        _modes: &[(russh::Pty, u32)],
        session: &mut ServerSession,
    ) -> Result<(), Self::Error> {
        let _ = session.channel_success(channel);
        Ok(())
    }

    async fn shell_request(
        &mut self,
        channel: ChannelId,
        session: &mut ServerSession,
    ) -> Result<(), Self::Error> {
        match self.shell {
            ShellMode::Reject => {
                let _ = session.channel_failure(channel);
            }
            ShellMode::Slow => {
                tokio::time::sleep(Duration::from_secs(3)).await;
                let _ = session.channel_success(channel);
            }
            ShellMode::CloseAfterSuccess => {
                let _ = session.channel_success(channel);
                let _ = session.close(channel);
            }
            ShellMode::EofAfterSuccess => {
                let _ = session.channel_success(channel);
                let _ = session.eof(channel);
            }
        }
        Ok(())
    }

    async fn exec_request(
        &mut self,
        channel: ChannelId,
        _data: &[u8],
        session: &mut ServerSession,
    ) -> Result<(), Self::Error> {
        let _ = session.channel_failure(channel);
        Ok(())
    }
}

fn config(id: &str, host: &str, port: u16) -> SessionConfig {
    SessionConfig {
        id: id.into(),
        client_generation: 0,
        kind: "ssh".into(),
        name: "e2e".into(),
        host: host.into(),
        port,
        username: "tester".into(),
        directory: "测试".into(),
        auth_method: "password".into(),
        password: Some(Zeroizing::new("secret".into())),
        key_passphrase: None,
        secret_id: None,
        private_key_path: None,
        protocol: None,
        local_shell: None,
        color: None,
        created_at: 0,
        trust_new_host_key: true,
        trust_changed_host_key: false,
    }
}

#[tokio::test]
async fn ssh_round_trip() {
    let _test_guard = TEST_LOCK.lock().await;
    isolate_known_hosts();
    let key = PrivateKey::random(&mut rand::rng(), Algorithm::Ed25519).unwrap();
    let server_config = Arc::new(russh::server::Config {
        inactivity_timeout: None,
        auth_rejection_time: Duration::from_millis(10),
        auth_rejection_time_initial: Some(Duration::from_millis(10)),
        keys: vec![key],
        ..Default::default()
    });

    let listener = Box::leak(Box::new(TcpListener::bind("127.0.0.1:0").await.unwrap()));
    let addr = listener.local_addr().unwrap();
    let server_impl: &'static mut EchoServer = Box::leak(Box::new(EchoServer));
    let server = server_impl.run_on_socket(server_config, listener);
    let shutdown = server.handle();
    tokio::spawn(server);

    let sink = Arc::new(Recorder::default());
    let id = "e2e-roundtrip";
    let mut round_trip_config = config(id, &addr.ip().to_string(), addr.port());
    round_trip_config.client_generation = 7;
    ssh::connect(sink.clone(), round_trip_config).await.unwrap();

    wait_until(&sink, "status", "connected").await;
    assert!(ssh::write_generation(id, 6, "stale".into()).await.is_err());
    ssh::write_generation(id, 7, "hello-from-mssh".into())
        .await
        .unwrap();
    wait_until(&sink, "data", "ECHO:hello-from-mssh").await;
    ssh::resize(id, 120, 40).await.unwrap();

    let dyn_sink: Arc<dyn EventSink> = sink.clone();
    ssh::disconnect(&dyn_sink, id).await.unwrap();
    wait_until(&sink, "closed", id).await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(
        sink.count("closed", id),
        1,
        "closed 事件不应重复：{}",
        sink.dump()
    );
    shutdown.shutdown("test done".into());
}

#[tokio::test]
async fn terminal_output_flood_does_not_block_channel() {
    let _test_guard = TEST_LOCK.lock().await;
    isolate_known_hosts();
    let key = PrivateKey::random(&mut rand::rng(), Algorithm::Ed25519).unwrap();
    let server_config = Arc::new(russh::server::Config {
        inactivity_timeout: None,
        auth_rejection_time: Duration::from_millis(10),
        auth_rejection_time_initial: Some(Duration::from_millis(10)),
        keys: vec![key],
        ..Default::default()
    });
    let listener = Box::leak(Box::new(TcpListener::bind("127.0.0.1:0").await.unwrap()));
    let addr = listener.local_addr().unwrap();
    let server_impl: &'static mut EchoServer = Box::leak(Box::new(EchoServer));
    let server = server_impl.run_on_socket(server_config, listener);
    let shutdown = server.handle();
    tokio::spawn(server);

    let sink = Arc::new(Recorder::default());
    let id = "e2e-output-flood";
    ssh::connect(
        sink.clone(),
        config(id, &addr.ip().to_string(), addr.port()),
    )
    .await
    .unwrap();
    wait_until(&sink, "status", "connected").await;
    ssh::write(id, "FLOOD".into()).await.unwrap();

    wait_until(&sink, "data", "chunk-149").await;
    tokio::time::timeout(Duration::from_secs(3), ssh::write(id, "after-flood".into()))
        .await
        .expect("输出洪峰后写入不能卡死")
        .unwrap();
    wait_until(&sink, "data", "ECHO:after-flood").await;
    tokio::time::timeout(Duration::from_secs(3), ssh::resize(id, 120, 40))
        .await
        .expect("输出洪峰后缩放不能卡死")
        .unwrap();

    let dyn_sink: Arc<dyn EventSink> = sink.clone();
    tokio::time::timeout(Duration::from_secs(3), ssh::disconnect(&dyn_sink, id))
        .await
        .expect("输出洪峰后断开不能卡死")
        .unwrap();
    shutdown.shutdown("test done".into());
}

#[tokio::test]
async fn shell_rejection_does_not_report_connected() {
    let _test_guard = TEST_LOCK.lock().await;
    isolate_known_hosts();
    let key = PrivateKey::random(&mut rand::rng(), Algorithm::Ed25519).unwrap();
    let server_config = Arc::new(russh::server::Config {
        inactivity_timeout: None,
        auth_rejection_time: Duration::from_millis(10),
        auth_rejection_time_initial: Some(Duration::from_millis(10)),
        keys: vec![key],
        ..Default::default()
    });
    let listener = Box::leak(Box::new(TcpListener::bind("127.0.0.1:0").await.unwrap()));
    let addr = listener.local_addr().unwrap();
    let server_impl: &'static mut ControlServer = Box::leak(Box::new(ControlServer {
        shell: ShellMode::Reject,
    }));
    let server = server_impl.run_on_socket(server_config, listener);
    let shutdown = server.handle();
    tokio::spawn(server);

    let sink = Arc::new(Recorder::default());
    let id = "e2e-shell-rejected";
    ssh::connect(
        sink.clone(),
        config(id, &addr.ip().to_string(), addr.port()),
    )
    .await
    .unwrap();
    wait_until(&sink, "status", "服务器拒绝 shell").await;
    assert!(
        !sink.has("status", "connected"),
        "shell 被拒绝时不能显示 connected: {}",
        sink.dump()
    );
    shutdown.shutdown("test done".into());
}

#[tokio::test]
async fn close_after_shell_success_never_reports_connected() {
    let _test_guard = TEST_LOCK.lock().await;
    isolate_known_hosts();
    let key = PrivateKey::random(&mut rand::rng(), Algorithm::Ed25519).unwrap();
    let server_config = Arc::new(russh::server::Config {
        inactivity_timeout: None,
        auth_rejection_time: Duration::from_millis(10),
        auth_rejection_time_initial: Some(Duration::from_millis(10)),
        keys: vec![key],
        ..Default::default()
    });
    let listener = Box::leak(Box::new(TcpListener::bind("127.0.0.1:0").await.unwrap()));
    let addr = listener.local_addr().unwrap();
    let server_impl: &'static mut ControlServer = Box::leak(Box::new(ControlServer {
        shell: ShellMode::CloseAfterSuccess,
    }));
    let server = server_impl.run_on_socket(server_config, listener);
    let shutdown = server.handle();
    tokio::spawn(server);

    let sink = Arc::new(Recorder::default());
    let id = "e2e-close-after-shell";
    ssh::connect(
        sink.clone(),
        config(id, &addr.ip().to_string(), addr.port()),
    )
    .await
    .unwrap();
    wait_until(&sink, "status", "shell 启动完成前关闭").await;
    assert!(
        !sink.has("status", "connected"),
        "已关闭的 shell 不能显示 connected: {}",
        sink.dump()
    );
    assert!(
        ssh::session_handle(id).is_err(),
        "已关闭的 shell 不能留在会话表"
    );
    shutdown.shutdown("test done".into());
}

#[tokio::test]
async fn closing_during_shell_startup_cancels_connect() {
    let _test_guard = TEST_LOCK.lock().await;
    isolate_known_hosts();
    let key = PrivateKey::random(&mut rand::rng(), Algorithm::Ed25519).unwrap();
    let server_config = Arc::new(russh::server::Config {
        inactivity_timeout: None,
        auth_rejection_time: Duration::from_millis(10),
        auth_rejection_time_initial: Some(Duration::from_millis(10)),
        keys: vec![key],
        ..Default::default()
    });
    let listener = Box::leak(Box::new(TcpListener::bind("127.0.0.1:0").await.unwrap()));
    let addr = listener.local_addr().unwrap();
    let server_impl: &'static mut ControlServer = Box::leak(Box::new(ControlServer {
        shell: ShellMode::Slow,
    }));
    let server = server_impl.run_on_socket(server_config, listener);
    let shutdown = server.handle();
    tokio::spawn(server);

    let sink = Arc::new(Recorder::default());
    let id = "e2e-connect-cancel";
    let connect_config = config(id, &addr.ip().to_string(), addr.port());
    let connect_sink = sink.clone();
    let task = tokio::spawn(async move { ssh::connect(connect_sink, connect_config).await });
    wait_until(&sink, "status", "connecting").await;
    tokio::time::sleep(Duration::from_millis(100)).await;

    let dyn_sink: Arc<dyn EventSink> = sink.clone();
    tokio::time::timeout(Duration::from_secs(1), ssh::disconnect(&dyn_sink, id))
        .await
        .expect("关闭等待中的连接不能卡死")
        .unwrap();
    tokio::time::timeout(Duration::from_secs(1), task)
        .await
        .expect("连接任务必须响应取消")
        .unwrap()
        .unwrap();
    assert!(
        !sink.has("status", "connected"),
        "已取消的连接不能迟到报 connected: {}",
        sink.dump()
    );
    assert!(
        ssh::session_handle(id).is_err(),
        "已取消的连接不能留在会话表"
    );
    shutdown.shutdown("test done".into());
}

#[tokio::test]
async fn stale_connect_and_disconnect_cannot_replace_new_generation() {
    let _test_guard = TEST_LOCK.lock().await;
    isolate_known_hosts();
    let key_a = PrivateKey::random(&mut rand::rng(), Algorithm::Ed25519).unwrap();
    let config_a = Arc::new(russh::server::Config {
        inactivity_timeout: None,
        auth_rejection_time: Duration::from_millis(10),
        auth_rejection_time_initial: Some(Duration::from_millis(10)),
        keys: vec![key_a],
        ..Default::default()
    });
    let listener_a = Box::leak(Box::new(TcpListener::bind("127.0.0.1:0").await.unwrap()));
    let addr_a = listener_a.local_addr().unwrap();
    let server_a: &'static mut ControlServer = Box::leak(Box::new(ControlServer {
        shell: ShellMode::Slow,
    }));
    let server_a = server_a.run_on_socket(config_a, listener_a);
    let shutdown_a = server_a.handle();
    tokio::spawn(server_a);

    let key_b = PrivateKey::random(&mut rand::rng(), Algorithm::Ed25519).unwrap();
    let config_b = Arc::new(russh::server::Config {
        inactivity_timeout: None,
        auth_rejection_time: Duration::from_millis(10),
        auth_rejection_time_initial: Some(Duration::from_millis(10)),
        keys: vec![key_b],
        ..Default::default()
    });
    let listener_b = Box::leak(Box::new(TcpListener::bind("127.0.0.1:0").await.unwrap()));
    let addr_b = listener_b.local_addr().unwrap();
    let server_b: &'static mut EchoServer = Box::leak(Box::new(EchoServer));
    let server_b = server_b.run_on_socket(config_b, listener_b);
    let shutdown_b = server_b.handle();
    tokio::spawn(server_b);

    let sink = Arc::new(Recorder::default());
    let id = "e2e-generation-race";
    let mut old_config = config(id, &addr_a.ip().to_string(), addr_a.port());
    old_config.client_generation = 1;
    let old_sink = sink.clone();
    let old_task = tokio::spawn(async move { ssh::connect(old_sink, old_config).await });
    wait_until(&sink, "status", "connecting").await;

    let mut new_config = config(id, &addr_b.ip().to_string(), addr_b.port());
    new_config.client_generation = 2;
    ssh::connect(sink.clone(), new_config).await.unwrap();
    wait_until(&sink, "status", "connected").await;

    let dyn_sink: Arc<dyn EventSink> = sink.clone();
    ssh::disconnect_generation(&dyn_sink, id, 1).await.unwrap();
    ssh::write_generation(id, 2, "fresh-generation".into())
        .await
        .unwrap();
    wait_until(&sink, "data", "ECHO:fresh-generation").await;
    tokio::time::timeout(Duration::from_secs(1), old_task)
        .await
        .expect("旧连接必须响应取消")
        .unwrap()
        .unwrap();

    shutdown_a.shutdown("old done".into());
    shutdown_b.shutdown("new done".into());
}

#[tokio::test]
async fn ssh_auth_failure_reports_error_status() {
    let _test_guard = TEST_LOCK.lock().await;
    isolate_known_hosts();
    let key = PrivateKey::random(&mut rand::rng(), Algorithm::Ed25519).unwrap();
    let server_config = Arc::new(russh::server::Config {
        inactivity_timeout: None,
        auth_rejection_time: Duration::from_millis(10),
        auth_rejection_time_initial: Some(Duration::from_millis(10)),
        keys: vec![key],
        ..Default::default()
    });

    let listener = Box::leak(Box::new(TcpListener::bind("127.0.0.1:0").await.unwrap()));
    let addr = listener.local_addr().unwrap();
    let server_impl: &'static mut RejectServer = Box::leak(Box::new(RejectServer));
    let server = server_impl.run_on_socket(server_config, listener);
    let shutdown = server.handle();
    tokio::spawn(server);

    let sink = Arc::new(Recorder::default());
    ssh::connect(
        sink.clone(),
        config("e2e-authfail", &addr.ip().to_string(), addr.port()),
    )
    .await
    .unwrap();
    wait_until(&sink, "status", "error").await;
    shutdown.shutdown("test done".into());
}

/// 拒绝所有密码，验证失败时发出 ssh://status(error) 而不是抛异常
#[derive(Clone)]
struct RejectServer;

impl server::Server for RejectServer {
    type Handler = Self;
    fn new_client(&mut self, _addr: Option<std::net::SocketAddr>) -> Self {
        self.clone()
    }
}

impl server::Handler for RejectServer {
    type Error = russh::Error;
}

/// 主机密钥校验：先在 known_hosts 里伪造一条同 host:port 但不同公钥的记录，
/// 连接必须被拒绝（这正是防中间人的核心行为）。
#[tokio::test]
async fn host_key_mismatch_is_rejected() {
    let _test_guard = TEST_LOCK.lock().await;
    isolate_known_hosts();
    let server_key = PrivateKey::random(&mut rand::rng(), Algorithm::Ed25519).unwrap();
    let server_config = Arc::new(russh::server::Config {
        inactivity_timeout: None,
        auth_rejection_time: Duration::from_millis(10),
        auth_rejection_time_initial: Some(Duration::from_millis(10)),
        keys: vec![server_key],
        ..Default::default()
    });

    let listener = Box::leak(Box::new(TcpListener::bind("127.0.0.1:0").await.unwrap()));
    let addr = listener.local_addr().unwrap();
    let server_impl: &'static mut EchoServer = Box::leak(Box::new(EchoServer));
    let server = server_impl.run_on_socket(server_config, listener);
    let shutdown = server.handle();
    tokio::spawn(server);

    // 伪造一条记录：同一个 host:port，但换成另一把完全不相关的公钥
    let fake_key = PrivateKey::random(&mut rand::rng(), Algorithm::Ed25519).unwrap();
    let path = isolate_known_hosts();
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).unwrap();
    }
    let before = std::fs::read_to_string(&path).unwrap_or_default();
    let bogus = format!(
        "[{}]:{} {}\n",
        addr.ip(),
        addr.port(),
        fake_key.public_key().to_openssh().unwrap()
    );
    std::fs::write(&path, format!("{before}{bogus}")).unwrap();

    let sink = Arc::new(Recorder::default());
    ssh::connect(
        sink.clone(),
        config("e2e-hostkey", &addr.ip().to_string(), addr.port()),
    )
    .await
    .unwrap();

    let mut rejected = false;
    for _ in 0..120 {
        if sink.has("status", "用户取消主机指纹变化确认") {
            rejected = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }

    // 无论结果如何先还原测试用的临时 known_hosts
    std::fs::write(&path, before).unwrap();

    assert!(
        rejected,
        "指纹不一致时必须拒绝连接，实际事件：{}",
        sink.dump()
    );
    // 被拒绝时不应该出现 connected
    assert!(
        !sink.has("status", "connected"),
        "不应建立连接：{}",
        sink.dump()
    );
    shutdown.shutdown("test done".into());
}

#[tokio::test]
async fn renderer_host_key_flags_cannot_bypass_native_denial() {
    let _test_guard = TEST_LOCK.lock().await;
    let known_hosts = isolate_known_hosts();
    std::fs::write(&known_hosts, "").unwrap();
    let key = PrivateKey::random(&mut rand::rng(), Algorithm::Ed25519).unwrap();
    let server_config = Arc::new(russh::server::Config {
        inactivity_timeout: None,
        auth_rejection_time: Duration::from_millis(10),
        auth_rejection_time_initial: Some(Duration::from_millis(10)),
        keys: vec![key],
        ..Default::default()
    });
    let listener = Box::leak(Box::new(TcpListener::bind("127.0.0.1:0").await.unwrap()));
    let addr = listener.local_addr().unwrap();
    let server_impl: &'static mut EchoServer = Box::leak(Box::new(EchoServer));
    let server = server_impl.run_on_socket(server_config, listener);
    let shutdown = server.handle();
    tokio::spawn(server);

    let sink = Arc::new(Recorder {
        accept_new: false,
        ..Recorder::default()
    });
    let mut denied_config = config("e2e-hostkey-denied", &addr.ip().to_string(), addr.port());
    denied_config.trust_new_host_key = true;
    ssh::connect(sink.clone(), denied_config).await.unwrap();
    wait_until(&sink, "status", "用户取消首次连接主机指纹确认").await;
    assert!(!sink.has("status", "connected"));
    assert!(std::fs::read_to_string(&known_hosts).unwrap().is_empty());
    shutdown.shutdown("done".into());
}

#[tokio::test]
async fn async_host_key_prompt_blocks_until_user_accepts() {
    let _test_guard = TEST_LOCK.lock().await;
    let known_hosts = isolate_known_hosts();
    std::fs::write(&known_hosts, "").unwrap();
    let key = PrivateKey::random(&mut rand::rng(), Algorithm::Ed25519).unwrap();
    let server_config = Arc::new(russh::server::Config {
        inactivity_timeout: None,
        auth_rejection_time: Duration::from_millis(10),
        auth_rejection_time_initial: Some(Duration::from_millis(10)),
        keys: vec![key],
        ..Default::default()
    });
    let listener = Box::leak(Box::new(TcpListener::bind("127.0.0.1:0").await.unwrap()));
    let addr = listener.local_addr().unwrap();
    let server_impl: &'static mut EchoServer = Box::leak(Box::new(EchoServer));
    let server = server_impl.run_on_socket(server_config, listener);
    let shutdown = server.handle();
    tokio::spawn(server);

    let sink = Arc::new(DeferredHostKeySink {
        gate: Mutex::new(None),
        seen: tokio::sync::Notify::new(),
        events: Arc::new(Mutex::new(Vec::new())),
    });
    let task = tokio::spawn(ssh::connect(
        sink.clone(),
        config("e2e-hostkey-async", &addr.ip().to_string(), addr.port()),
    ));
    tokio::time::timeout(Duration::from_secs(5), sink.seen.notified())
        .await
        .expect("握手应请求用户确认指纹");
    tokio::time::sleep(Duration::from_millis(80)).await;
    assert!(!task.is_finished(), "用户还没确认时连接不能继续");
    assert!(
        std::fs::read_to_string(&known_hosts).unwrap().is_empty(),
        "用户确认前绝不能写入 known_hosts"
    );

    let sender = sink.gate.lock().unwrap().take().expect("确认通道应已保存");
    sender.send(true).unwrap();
    tokio::time::timeout(Duration::from_secs(5), task)
        .await
        .expect("用户确认后连接应完成")
        .unwrap()
        .unwrap();
    assert!(
        !std::fs::read_to_string(&known_hosts).unwrap().is_empty(),
        "用户确认后应记录主机指纹"
    );
    assert!(
        sink.events
            .lock()
            .unwrap()
            .iter()
            .any(|(kind, value)| kind == "status" && value.contains(":connected:")),
        "确认后应报告 connected：{:?}",
        sink.events.lock().unwrap()
    );
    shutdown.shutdown("test done".into());
}

#[tokio::test]
async fn disconnect_before_connect_registration_cancels_same_generation() {
    let _test_guard = TEST_LOCK.lock().await;
    let sink = Arc::new(Recorder::default());
    let dyn_sink: Arc<dyn EventSink> = sink.clone();
    let id = "e2e-disconnect-before-connect";
    ssh::disconnect_generation(&dyn_sink, id, 77).await.unwrap();

    let mut cancelled = config(id, "127.0.0.1", 1);
    cancelled.client_generation = 77;
    ssh::connect(sink.clone(), cancelled).await.unwrap();
    tokio::time::sleep(Duration::from_millis(50)).await;

    assert!(
        !sink.has("status", "connecting"),
        "取消的建连不能注册：{}",
        sink.dump()
    );
    assert!(
        !sink.has("status", "connected"),
        "取消的建连不能迟到：{}",
        sink.dump()
    );
    assert!(ssh::session_handle(id).is_err());
}

#[tokio::test]
async fn terminal_eof_closes_session_without_transport_disconnect() {
    let _test_guard = TEST_LOCK.lock().await;
    isolate_known_hosts();
    let key = PrivateKey::random(&mut rand::rng(), Algorithm::Ed25519).unwrap();
    let server_config = Arc::new(russh::server::Config {
        inactivity_timeout: None,
        auth_rejection_time: Duration::from_millis(10),
        auth_rejection_time_initial: Some(Duration::from_millis(10)),
        keys: vec![key],
        ..Default::default()
    });
    let listener = Box::leak(Box::new(TcpListener::bind("127.0.0.1:0").await.unwrap()));
    let addr = listener.local_addr().unwrap();
    let server_impl: &'static mut ControlServer = Box::leak(Box::new(ControlServer {
        shell: ShellMode::EofAfterSuccess,
    }));
    let server = server_impl.run_on_socket(server_config, listener);
    let shutdown = server.handle();
    tokio::spawn(server);

    let sink = Arc::new(Recorder::default());
    let id = "e2e-terminal-eof";
    ssh::connect(
        sink.clone(),
        config(id, &addr.ip().to_string(), addr.port()),
    )
    .await
    .unwrap();
    wait_until(&sink, "closed", id).await;
    assert!(ssh::session_handle(id).is_err(), "EOF 后会话必须移除");
    shutdown.shutdown("test done".into());
}
