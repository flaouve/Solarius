use std::net::SocketAddr;
use std::sync::{Arc, Mutex, RwLock};

use rand::RngCore;
use russh::keys::{Algorithm, HashAlg, PrivateKey, PublicKey, PublicKeyOrCertificate};
use russh::server::{Auth, ChannelOpenHandle, Config, Handler, Msg, Session, VerifiedPublicKey};
use russh::{Channel, ChannelId, Pty};

/// Adapter bridging `rand 0.8`'s `OsRng` to `rand_core 0.10`'s `CryptoRng` for `ssh-key` 0.7 in tests.
pub(crate) struct TestOsRng;

impl ed25519_dalek::rand_core::TryRng for TestOsRng {
    type Error = std::convert::Infallible;

    fn try_next_u32(&mut self) -> Result<u32, Self::Error> {
        Ok(rand::rngs::OsRng.next_u32())
    }

    fn try_next_u64(&mut self) -> Result<u64, Self::Error> {
        Ok(rand::rngs::OsRng.next_u64())
    }

    fn try_fill_bytes(&mut self, dst: &mut [u8]) -> Result<(), Self::Error> {
        rand::rngs::OsRng.fill_bytes(dst);
        Ok(())
    }
}

impl ed25519_dalek::rand_core::TryCryptoRng for TestOsRng {}
use tokio::net::TcpListener;
use tokio_util::sync::CancellationToken;

/// Configuration for the in-process [`TestSshServer`].
#[derive(Clone)]
pub struct TestServerConfig {
    /// Expected SSH username.
    pub username: String,
    /// Optional password accepted for password authentication.
    pub password: Option<String>,
    /// Public keys accepted for publickey authentication.
    pub authorized_keys: Vec<PublicKey>,
    /// Optional explicit server host key; generated randomly if `None`.
    pub host_key: Option<PrivateKey>,
    /// Whether `none` authentication is accepted for `username`.
    pub allow_none_auth: bool,
}

impl Default for TestServerConfig {
    fn default() -> Self {
        Self {
            username: "testuser".to_string(),
            password: Some("testpass".to_string()),
            authorized_keys: Vec::new(),
            host_key: None,
            allow_none_auth: false,
        }
    }
}

/// Handle to a running [`TestSshServer`] instance.
pub struct TestServerHandle {
    addr: SocketAddr,
    server_config: Arc<RwLock<Arc<Config>>>,
    cancel: CancellationToken,
    recorded_window_sizes: Arc<Mutex<Vec<(u32, u32)>>>,
    tunnel_opens: Arc<std::sync::atomic::AtomicUsize>,
}

impl TestServerHandle {
    /// Number of accepted `direct-tcpip` channel opens.
    pub fn direct_tcpip_opens(&self) -> usize {
        self.tunnel_opens.load(std::sync::atomic::Ordering::SeqCst)
    }

    /// Returns the local socket address the server is listening on.
    pub fn addr(&self) -> SocketAddr {
        self.addr
    }

    /// Returns the SHA-256 fingerprint of the current server host key.
    pub fn host_key_fingerprint(&self) -> String {
        let guard = self.server_config.read().expect("server config lock");
        guard.keys[0]
            .public_key()
            .fingerprint(HashAlg::Sha256)
            .to_string()
    }

    /// Replaces the server's host key with a newly generated Ed25519 key for
    /// subsequent connections (useful for MITM / host-key-rotation tests).
    pub fn rotate_host_key(&self) -> PrivateKey {
        let new_key = PrivateKey::random(&mut TestOsRng, Algorithm::Ed25519)
            .expect("generate rotated Ed25519 host key");
        let mut guard = self.server_config.write().expect("server config lock");
        *guard = build_russh_config(new_key.clone());
        new_key
    }

    /// Returns all `(cols, rows)` terminal dimensions recorded from PTY and
    /// window-change requests.
    pub fn recorded_window_sizes(&self) -> Vec<(u32, u32)> {
        self.recorded_window_sizes
            .lock()
            .expect("window sizes lock")
            .clone()
    }

    /// Stops the server accept loop.
    pub fn shutdown(&self) {
        self.cancel.cancel();
    }
}

impl Drop for TestServerHandle {
    fn drop(&mut self) {
        self.cancel.cancel();
    }
}

fn build_russh_config(host_key: PrivateKey) -> Arc<Config> {
    Arc::new(Config {
        inactivity_timeout: Some(std::time::Duration::from_secs(60)),
        auth_rejection_time: std::time::Duration::from_millis(10),
        auth_rejection_time_initial: Some(std::time::Duration::from_millis(0)),
        keys: vec![host_key],
        ..Default::default()
    })
}

/// In-process `russh` SSH server for offline integration tests.
pub struct TestSshServer;

impl TestSshServer {
    /// Binds to `127.0.0.1:0` and spawns the SSH server accept loop in the
    /// background, returning the bound address and a [`TestServerHandle`].
    pub async fn spawn(config: TestServerConfig) -> (SocketAddr, TestServerHandle) {
        Self::spawn_with_exec(config, None).await
    }

    /// Like [`Self::spawn`], but answers every `exec` request with `exec_stdout` and exit
    /// status 0. `None` simulates a host without `/proc` (stderr only, exit status 127).
    pub async fn spawn_with_exec(
        config: TestServerConfig,
        exec_stdout: Option<String>,
    ) -> (SocketAddr, TestServerHandle) {
        Self::spawn_with_exec_sequence(config, vec![exec_stdout]).await
    }

    /// Like [`Self::spawn_with_exec`], but the n-th `exec` request (across connections) is
    /// answered with `responses[n]`, repeating the last entry once exhausted.
    pub async fn spawn_with_exec_sequence(
        config: TestServerConfig,
        responses: Vec<Option<String>>,
    ) -> (SocketAddr, TestServerHandle) {
        let responses = Arc::new(if responses.is_empty() {
            vec![None]
        } else {
            responses
        });
        let exec_calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let tunnel_opens = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let host_key = config.host_key.clone().unwrap_or_else(|| {
            PrivateKey::random(&mut TestOsRng, Algorithm::Ed25519)
                .expect("generate Ed25519 host key")
        });

        let russh_config = build_russh_config(host_key);

        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind TestSshServer listener");
        let addr = listener.local_addr().expect("listener local_addr");

        let server_config = Arc::new(RwLock::new(russh_config));
        let cancel = CancellationToken::new();
        let recorded_window_sizes = Arc::new(Mutex::new(Vec::new()));

        let loop_config = Arc::clone(&server_config);
        let loop_cancel = cancel.clone();
        let loop_sizes = Arc::clone(&recorded_window_sizes);
        let loop_tunnel_opens = Arc::clone(&tunnel_opens);
        let loop_exec_calls = Arc::clone(&exec_calls);
        let loop_responses = Arc::clone(&responses);

        tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = loop_cancel.cancelled() => break,
                    accepted = listener.accept() => {
                        let Ok((stream, _peer)) = accepted else {
                            break;
                        };
                        let cfg = Arc::clone(&loop_config.read().expect("server config lock"));
                        let handler = TestHandler {
                            username: config.username.clone(),
                            password: config.password.clone(),
                            authorized_keys: config.authorized_keys.clone(),
                            recorded_window_sizes: Arc::clone(&loop_sizes),
                            allow_none_auth: config.allow_none_auth,
                            exec_responses: Arc::clone(&loop_responses),
                            exec_calls: Arc::clone(&loop_exec_calls),
                            tunnel_opens: Arc::clone(&loop_tunnel_opens),
                            tunnel_channels: Default::default(),
                        };
                        let conn_cancel = loop_cancel.clone();
                        let abortable = AbortableStream::new(stream, conn_cancel.clone());
                        tokio::spawn(async move {
                            tokio::select! {
                                _ = conn_cancel.cancelled() => {}
                                _ = russh::server::run_stream(cfg, abortable, handler) => {}
                            }
                        });
                    }
                }
            }
        });

        let handle = TestServerHandle {
            addr,
            server_config,
            cancel,
            recorded_window_sizes,
            tunnel_opens,
        };
        (addr, handle)
    }
}

struct AbortableStream {
    inner: tokio::net::TcpStream,
    cancel: CancellationToken,
    cancel_fut: Option<std::pin::Pin<Box<tokio_util::sync::WaitForCancellationFutureOwned>>>,
}

impl AbortableStream {
    fn new(inner: tokio::net::TcpStream, cancel: CancellationToken) -> Self {
        Self {
            inner,
            cancel,
            cancel_fut: None,
        }
    }
}

impl tokio::io::AsyncRead for AbortableStream {
    fn poll_read(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        buf: &mut tokio::io::ReadBuf<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        if self.cancel.is_cancelled() {
            return std::task::Poll::Ready(Err(std::io::Error::new(
                std::io::ErrorKind::ConnectionReset,
                "server dropped",
            )));
        }
        let cancel = self.cancel.clone();
        let cancel_fut = self
            .cancel_fut
            .get_or_insert_with(|| Box::pin(cancel.cancelled_owned()));
        if std::future::Future::poll(cancel_fut.as_mut(), cx).is_ready() {
            return std::task::Poll::Ready(Err(std::io::Error::new(
                std::io::ErrorKind::ConnectionReset,
                "server dropped",
            )));
        }
        std::pin::Pin::new(&mut self.inner).poll_read(cx, buf)
    }
}

impl tokio::io::AsyncWrite for AbortableStream {
    fn poll_write(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        buf: &[u8],
    ) -> std::task::Poll<std::io::Result<usize>> {
        if self.cancel.is_cancelled() {
            return std::task::Poll::Ready(Err(std::io::Error::new(
                std::io::ErrorKind::ConnectionReset,
                "server dropped",
            )));
        }
        std::pin::Pin::new(&mut self.inner).poll_write(cx, buf)
    }

    fn poll_flush(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        std::pin::Pin::new(&mut self.inner).poll_flush(cx)
    }

    fn poll_shutdown(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        std::pin::Pin::new(&mut self.inner).poll_shutdown(cx)
    }
}

struct TestHandler {
    username: String,
    password: Option<String>,
    authorized_keys: Vec<PublicKey>,
    recorded_window_sizes: Arc<Mutex<Vec<(u32, u32)>>>,
    allow_none_auth: bool,
    exec_responses: Arc<Vec<Option<String>>>,
    exec_calls: Arc<std::sync::atomic::AtomicUsize>,
    tunnel_opens: Arc<std::sync::atomic::AtomicUsize>,
    tunnel_channels: std::collections::HashSet<ChannelId>,
}

impl Handler for TestHandler {
    type Error = russh::Error;

    async fn auth_none(&mut self, user: &str) -> Result<Auth, Self::Error> {
        if self.allow_none_auth && user == self.username {
            Ok(Auth::Accept)
        } else {
            Ok(Auth::reject())
        }
    }

    async fn auth_password(&mut self, user: &str, password: &str) -> Result<Auth, Self::Error> {
        if user == self.username && self.password.as_deref() == Some(password) {
            Ok(Auth::Accept)
        } else {
            Ok(Auth::reject())
        }
    }

    async fn auth_publickey(
        &mut self,
        user: &str,
        key: VerifiedPublicKey<'_>,
    ) -> Result<Auth, Self::Error> {
        if user == self.username
            && self
                .authorized_keys
                .iter()
                .any(|allowed| allowed.key_data() == key.public_key.key_data())
        {
            Ok(Auth::Accept)
        } else {
            Ok(Auth::reject())
        }
    }

    async fn channel_open_session(
        &mut self,
        _channel: Channel<Msg>,
        reply: ChannelOpenHandle,
        _session: &mut Session,
    ) -> Result<(), Self::Error> {
        reply.accept().await;
        Ok(())
    }

    async fn channel_open_direct_tcpip(
        &mut self,
        channel: Channel<Msg>,
        host_to_connect: &str,
        port_to_connect: u32,
        _originator_address: &str,
        _originator_port: u32,
        reply: ChannelOpenHandle,
        _session: &mut Session,
    ) -> Result<(), Self::Error> {
        let Ok(port) = u16::try_from(port_to_connect) else {
            return Ok(());
        };
        let Ok(mut upstream) = tokio::net::TcpStream::connect((host_to_connect, port)).await else {
            // Dropping `reply` rejects the channel open.
            return Ok(());
        };
        self.tunnel_channels.insert(channel.id());
        self.tunnel_opens
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        reply.accept().await;
        tokio::spawn(async move {
            let mut stream = channel.into_stream();
            let _ = tokio::io::copy_bidirectional(&mut stream, &mut upstream).await;
        });
        Ok(())
    }

    async fn exec_request(
        &mut self,
        channel: ChannelId,
        _data: &[u8],
        session: &mut Session,
    ) -> Result<(), Self::Error> {
        session.channel_success(channel)?;
        let n = self
            .exec_calls
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        let idx = n.min(self.exec_responses.len() - 1);
        match &self.exec_responses[idx] {
            Some(out) => {
                session.data(channel, out.clone().into_bytes())?;
                session.exit_status_request(channel, 0)?;
            }
            None => {
                session.extended_data(channel, 1, b"no such file".to_vec())?;
                session.exit_status_request(channel, 127)?;
            }
        }
        session.eof(channel)?;
        session.close(channel)?;
        Ok(())
    }

    async fn pty_request(
        &mut self,
        channel: ChannelId,
        _term: &str,
        col_width: u32,
        row_height: u32,
        _pix_width: u32,
        _pix_height: u32,
        _modes: &[(Pty, u32)],
        session: &mut Session,
    ) -> Result<(), Self::Error> {
        self.recorded_window_sizes
            .lock()
            .expect("window sizes lock")
            .push((col_width, row_height));
        session.channel_success(channel)?;
        Ok(())
    }

    async fn shell_request(
        &mut self,
        channel: ChannelId,
        session: &mut Session,
    ) -> Result<(), Self::Error> {
        session.channel_success(channel)?;
        Ok(())
    }

    async fn window_change_request(
        &mut self,
        _channel: ChannelId,
        col_width: u32,
        row_height: u32,
        _pix_width: u32,
        _pix_height: u32,
        _session: &mut Session,
    ) -> Result<(), Self::Error> {
        self.recorded_window_sizes
            .lock()
            .expect("window sizes lock")
            .push((col_width, row_height));
        Ok(())
    }

    async fn data(
        &mut self,
        channel: ChannelId,
        data: &[u8],
        session: &mut Session,
    ) -> Result<(), Self::Error> {
        if self.tunnel_channels.contains(&channel) {
            // direct-tcpip data is bridged to the upstream socket, not echoed.
            return Ok(());
        }
        session.data(channel, data.to_vec())?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use russh::client::{self, AuthResult};
    use russh::keys::PrivateKeyWithHashAlg;
    use russh::ChannelMsg;

    struct AcceptAnyHostKey;

    impl client::Handler for AcceptAnyHostKey {
        type Error = russh::Error;

        async fn check_server_key(
            &mut self,
            _server_public_key: &PublicKeyOrCertificate,
        ) -> Result<bool, Self::Error> {
            Ok(true)
        }
    }

    #[tokio::test]
    async fn test_ssh_server_accepts_tcp_and_exposes_addr() {
        let (addr, _handle) = TestSshServer::spawn(TestServerConfig::default()).await;
        let stream = tokio::net::TcpStream::connect(addr).await;
        assert!(stream.is_ok());
    }

    #[tokio::test]
    async fn test_ssh_server_rotates_host_key() {
        let (_addr, handle) = TestSshServer::spawn(TestServerConfig::default()).await;
        let fp1 = handle.host_key_fingerprint();
        handle.rotate_host_key();
        let fp2 = handle.host_key_fingerprint();
        assert_ne!(fp1, fp2);
    }

    #[tokio::test]
    async fn test_ssh_server_password_auth_pty_and_echo() {
        let (addr, handle) = TestSshServer::spawn(TestServerConfig::default()).await;
        let client_cfg = Arc::new(client::Config::default());
        let mut session = client::connect(client_cfg, addr, AcceptAnyHostKey)
            .await
            .expect("connect");

        let auth = session
            .authenticate_password("testuser", "testpass")
            .await
            .expect("auth call");
        assert!(matches!(auth, AuthResult::Success));

        let mut channel = session.channel_open_session().await.expect("open session");
        channel
            .request_pty(true, "xterm-256color", 80, 24, 0, 0, &[])
            .await
            .expect("pty");
        channel.request_shell(true).await.expect("shell");
        channel.window_change(120, 40, 0, 0).await.expect("resize");
        channel.data(&b"hello ssh\n"[..]).await.expect("send data");

        let mut echoed = Vec::new();
        while let Some(msg) = channel.wait().await {
            if let ChannelMsg::Data { data } = msg {
                echoed.extend_from_slice(&data);
                if echoed == b"hello ssh\n" {
                    break;
                }
            }
        }
        assert_eq!(echoed, b"hello ssh\n");
        assert_eq!(handle.recorded_window_sizes(), vec![(80, 24), (120, 40)]);
    }

    #[tokio::test]
    async fn test_ssh_server_rejects_bad_password() {
        let (addr, _handle) = TestSshServer::spawn(TestServerConfig::default()).await;
        let client_cfg = Arc::new(client::Config::default());
        let mut session = client::connect(client_cfg, addr, AcceptAnyHostKey)
            .await
            .expect("connect");

        let auth = session
            .authenticate_password("testuser", "wrongpass")
            .await
            .expect("auth call");
        assert!(matches!(auth, AuthResult::Failure { .. }));
    }

    #[tokio::test]
    async fn test_ssh_server_publickey_auth() {
        let client_key = PrivateKey::random(&mut TestOsRng, Algorithm::Ed25519).unwrap();
        let other_key = PrivateKey::random(&mut TestOsRng, Algorithm::Ed25519).unwrap();

        let cfg = TestServerConfig {
            authorized_keys: vec![client_key.public_key().clone()],
            ..Default::default()
        };
        let (addr, _handle) = TestSshServer::spawn(cfg).await;
        let client_cfg = Arc::new(client::Config::default());

        let mut bad_session = client::connect(Arc::clone(&client_cfg), addr, AcceptAnyHostKey)
            .await
            .expect("connect");
        let rejected = bad_session
            .authenticate_publickey(
                "testuser",
                PrivateKeyWithHashAlg::new(Arc::new(other_key), None),
            )
            .await
            .expect("auth call");
        assert!(matches!(rejected, AuthResult::Failure { .. }));

        let mut good_session = client::connect(client_cfg, addr, AcceptAnyHostKey)
            .await
            .expect("connect");
        let accepted = good_session
            .authenticate_publickey(
                "testuser",
                PrivateKeyWithHashAlg::new(Arc::new(client_key), None),
            )
            .await
            .expect("auth call");
        assert!(matches!(accepted, AuthResult::Success));
    }
}
