//! SFTP 端到端验证：本地起 SSH + SFTP 子系统服务端，
//! 通过 mssh 的 sftp::list 确认子通道数据流正确（不污染终端、不和会话关闭冲突）。

use std::collections::HashMap;
use std::future::Future;
use std::net::SocketAddr;
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;

use bytes::Bytes;
use mssh_lib::model::SessionConfig;
use mssh_lib::sftp;
use mssh_lib::ssh::{self, EventSink};
use russh::keys::{Algorithm, PrivateKey};
use russh::server::{
    Auth, ChannelOpenHandle, Msg as ServerMsg, Server as _, Session as ServerSession,
};
use russh::{Channel, ChannelId};
use russh_sftp::protocol::{
    Attrs, Data, File, FileAttributes, Handle, Name, OpenFlags, Packet, Status, StatusCode, Version,
};
use tokio::net::TcpListener;
use zeroize::Zeroizing;

#[derive(Clone, Default)]
struct NoopSink;
impl EventSink for NoopSink {
    fn status(&self, _: &str, _: u64, _: &str, _: Option<String>) {}
    fn data(&self, _: &str, _: u64, _: &str) {}
    fn closed(&self, _: &str, _: u64) {}
    fn confirm_host_key<'a>(
        &'a self,
        _: &'a str,
        _: &'a str,
        _: u16,
        _: &'a str,
        _: bool,
    ) -> Pin<Box<dyn Future<Output = bool> + Send + 'a>> {
        Box::pin(async { true })
    }
}

#[derive(Clone)]
struct SftpSshServer;

impl russh::server::Server for SftpSshServer {
    type Handler = SftpHandler;
    fn new_client(&mut self, _: Option<SocketAddr>) -> Self::Handler {
        SftpHandler::default()
    }
}

#[derive(Default)]
struct SftpHandler {
    clients: Arc<tokio::sync::Mutex<HashMap<ChannelId, Channel<ServerMsg>>>>,
}

impl russh::server::Handler for SftpHandler {
    type Error = russh::Error;

    async fn auth_password(&mut self, _: &str, _: &str) -> Result<Auth, Self::Error> {
        Ok(Auth::Accept)
    }

    async fn channel_open_session(
        &mut self,
        channel: Channel<ServerMsg>,
        reply: ChannelOpenHandle,
        _session: &mut ServerSession,
    ) -> Result<(), Self::Error> {
        self.clients.lock().await.insert(channel.id(), channel);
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

    async fn subsystem_request(
        &mut self,
        channel_id: ChannelId,
        name: &str,
        session: &mut ServerSession,
    ) -> Result<(), Self::Error> {
        if name == "sftp" {
            let channel = self.clients.lock().await.remove(&channel_id).unwrap();
            session.channel_success(channel_id)?;
            // 必须 spawn：若在 handler 内 await，会阻塞 russh server 的 session 事件循环，
            // 后续 CHANNEL_DATA 无法投递，SFTP 握手死锁。
            tokio::spawn(async move {
                russh_sftp::server::run(channel.into_stream(), SftpProto::default()).await;
            });
        } else {
            session.channel_failure(channel_id)?;
        }
        Ok(())
    }
}

#[derive(Default)]
struct SftpProto {
    root_read_done: bool,
}

impl russh_sftp::server::Handler for SftpProto {
    type Error = StatusCode;

    fn unimplemented(&self) -> Self::Error {
        StatusCode::OpUnsupported
    }

    async fn init(
        &mut self,
        _version: u32,
        _extensions: HashMap<String, String>,
    ) -> Result<Version, Self::Error> {
        let mut version = Version::new();
        version
            .extensions
            .insert("posix-rename@openssh.com".into(), "1".into());
        Ok(version)
    }

    async fn close(&mut self, id: u32, _handle: String) -> Result<Status, Self::Error> {
        Ok(Status {
            id,
            status_code: StatusCode::Ok,
            error_message: "Ok".into(),
            language_tag: "en-US".into(),
        })
    }

    async fn open(
        &mut self,
        id: u32,
        filename: String,
        _pflags: OpenFlags,
        _attrs: FileAttributes,
    ) -> Result<Handle, Self::Error> {
        Ok(Handle {
            id,
            handle: filename,
        })
    }

    async fn fstat(&mut self, id: u32, handle: String) -> Result<Attrs, Self::Error> {
        if handle == "/unknown.txt" {
            return Err(StatusCode::OpUnsupported);
        }
        Ok(Attrs {
            id,
            attrs: FileAttributes {
                size: Some(10),
                permissions: Some(0o100600),
                ..FileAttributes::default()
            },
        })
    }

    async fn read(
        &mut self,
        id: u32,
        _handle: String,
        offset: u64,
        _len: u32,
    ) -> Result<Data, Self::Error> {
        if offset > 0 {
            return Err(StatusCode::Eof);
        }
        let data = b"abc".to_vec();
        Ok(Data { id, data })
    }

    async fn opendir(&mut self, id: u32, path: String) -> Result<Handle, Self::Error> {
        self.root_read_done = false;
        Ok(Handle { id, handle: path })
    }

    async fn readdir(&mut self, id: u32, _handle: String) -> Result<Name, Self::Error> {
        if !self.root_read_done {
            self.root_read_done = true;
            return Ok(Name {
                id,
                files: vec![
                    File::new("alpha.txt", FileAttributes::dummy()),
                    File::new("beta_dir", FileAttributes::dummy()),
                ],
            });
        }
        Err(StatusCode::Eof)
    }

    async fn lstat(&mut self, id: u32, path: String) -> Result<Attrs, Self::Error> {
        if !matches!(path.as_str(), "/source.txt" | "/occupied.txt" | "/link.txt") {
            return Err(StatusCode::NoSuchFile);
        }
        let mut attrs = FileAttributes::default();
        if path == "/link.txt" {
            attrs.set_symlink(true);
        } else {
            attrs.set_regular(true);
            attrs.size = Some(0);
        }
        Ok(Attrs { id, attrs })
    }

    async fn rename(
        &mut self,
        id: u32,
        _oldpath: String,
        _newpath: String,
    ) -> Result<Status, Self::Error> {
        Ok(Status {
            id,
            status_code: StatusCode::Ok,
            error_message: "Ok".into(),
            language_tag: "en-US".into(),
        })
    }

    async fn extended(
        &mut self,
        id: u32,
        request: String,
        data: Vec<u8>,
    ) -> Result<Packet, Self::Error> {
        if request != "posix-rename@openssh.com" {
            return Err(StatusCode::OpUnsupported);
        }
        let mut data = Bytes::from(data);
        let (_oldpath, newpath): (String, String) =
            russh_sftp::de::from_bytes(&mut data).map_err(|_| StatusCode::BadMessage)?;
        if matches!(newpath.as_str(), "/occupied.txt" | "/race.txt") {
            return Err(StatusCode::Failure);
        }
        Ok(Packet::Status(Status {
            id,
            status_code: StatusCode::Ok,
            error_message: "Ok".into(),
            language_tag: "en-US".into(),
        }))
    }

    async fn realpath(&mut self, id: u32, path: String) -> Result<Name, Self::Error> {
        let real = if path == "/short.txt" || path == "/unknown.txt" {
            path
        } else {
            "/".to_string()
        };
        Ok(Name {
            id,
            files: vec![File::dummy(&real)],
        })
    }
}

fn config(host: &str, port: u16) -> SessionConfig {
    SessionConfig {
        id: "sftp-e2e".into(),
        client_generation: 0,
        kind: "transfer".into(),
        name: "sftp-e2e".into(),
        host: host.into(),
        port,
        username: "tester".into(),
        directory: "测试".into(),
        auth_method: "password".into(),
        password: Some(Zeroizing::new("secret".into())),
        key_passphrase: None,
        secret_id: None,
        private_key_path: None,
        protocol: Some("sftp".into()),
        local_shell: None,
        color: None,
        created_at: 0,
        trust_new_host_key: true,
        trust_changed_host_key: false,
    }
}

#[tokio::test]
async fn sftp_list_and_read_lengths_over_real_channel() {
    let known_hosts =
        std::env::temp_dir().join(format!("mssh-sftp-known-hosts-{}.tmp", std::process::id()));
    std::fs::write(&known_hosts, "").unwrap();
    ssh::set_known_hosts_path_for_tests(known_hosts);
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
    let server_impl: &'static mut SftpSshServer = Box::leak(Box::new(SftpSshServer));
    let server = server_impl.run_on_socket(server_config, listener);
    let shutdown = server.handle();
    tokio::spawn(server);

    let sink = Arc::new(NoopSink);
    ssh::connect(sink.clone(), config(&addr.ip().to_string(), addr.port()))
        .await
        .unwrap();

    // 等 connected
    for _ in 0..100 {
        if !ssh::session_handle("sftp-e2e").is_err() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }

    assert!(sftp::list("sftp-e2e", 999, ".").await.is_err());
    let entries = sftp::list("sftp-e2e", 0, ".")
        .await
        .expect("sftp list 应成功");
    let names: Vec<&str> = entries.iter().map(|e| e.name.as_str()).collect();
    assert!(
        names.contains(&"alpha.txt"),
        "应列出 alpha.txt，实际: {:?}",
        names
    );
    assert!(
        names.contains(&"beta_dir"),
        "应列出 beta_dir，实际: {:?}",
        names
    );
    assert!(
        entries.iter().all(|e| !e.path.is_empty()),
        "每个条目都应有完整路径"
    );

    // canonicalize 应返回服务器的真实绝对路径（测试服务器 realpath 返回 "/"）
    let real = sftp::canonicalize("sftp-e2e", 0, ".")
        .await
        .expect("canonicalize 应成功");
    assert_eq!(real, "/", "canonicalize 应返回服务器真实绝对路径");

    let short_error = sftp::read("sftp-e2e", 0, "/short.txt")
        .await
        .expect_err("已知长度的短读必须失败");
    assert!(
        format!("{short_error:#}").contains("短读"),
        "实际错误: {short_error:#}"
    );
    let unknown = sftp::read("sftp-e2e", 0, "/unknown.txt")
        .await
        .expect("未知长度应按 EOF 有界读取");
    assert_eq!(unknown.path, "/unknown.txt");
    assert_eq!(unknown.size, 3);
    assert_eq!(
        base64::Engine::decode(
            &base64::engine::general_purpose::STANDARD,
            &unknown.content_base64
        )
        .unwrap(),
        b"abc"
    );

    let collision = sftp::rename("sftp-e2e", 0, "/source.txt", "/occupied.txt", false)
        .await
        .expect_err("default rename must reject an existing destination");
    assert!(collision.to_string().contains("重命名目标已存在"));
    let symlink = sftp::rename("sftp-e2e", 0, "/source.txt", "/link.txt", true)
        .await
        .expect_err("explicit overwrite must still reject a symlink destination");
    assert!(symlink.to_string().contains("符号链接"));
    sftp::rename("sftp-e2e", 0, "/source.txt", "/new.txt", false)
        .await
        .expect("default rename should allow a missing destination");
    sftp::rename("sftp-e2e", 0, "/source.txt", "/occupied.txt", true)
        .await
        .expect("explicit overwrite should replace a regular destination");
    let race = sftp::rename("sftp-e2e", 0, "/source.txt", "/race.txt", false)
        .await
        .expect_err("posix-rename must close the destination race");
    assert!(race.to_string().contains("无覆盖重命名失败"));

    let dyn_sink: Arc<dyn EventSink> = sink.clone();
    ssh::disconnect(&dyn_sink, "sftp-e2e").await.unwrap();
    shutdown.shutdown("done".into());
}
