use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use russh::client::{self, Handler};
use russh::keys::PublicKey;
use russh::{ChannelMsg, Disconnect};
use tokio::sync::{mpsc, RwLock};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;
use zeroize::Zeroize;

use crate::error::SolariusError;
use crate::ssh::auth::authenticate_session;
use crate::ssh::known_hosts::{verify_server_key, PendingHostKeyRegistry};
use crate::ssh::{map_russh_error, SessionState, TerminalEvent};
use crate::vault::manager::VaultManager;

const MIN_TERMINAL_DIM: u16 = 1;
const MAX_TERMINAL_DIM: u16 = 1000;
const COMMAND_CHANNEL_CAPACITY: usize = 256;

/// Event sink abstracting Tauri IPC channels and offline `mpsc` test channels.
#[derive(Clone)]
pub enum TerminalEventSink {
    /// Production Tauri v2 streaming channel.
    Tauri(tauri::ipc::Channel<TerminalEvent>),
    /// Unbounded `mpsc` sender for offline unit/integration tests.
    Mpsc(mpsc::UnboundedSender<TerminalEvent>),
}

impl From<tauri::ipc::Channel<TerminalEvent>> for TerminalEventSink {
    fn from(channel: tauri::ipc::Channel<TerminalEvent>) -> Self {
        Self::Tauri(channel)
    }
}

impl TerminalEventSink {
    /// Forwards a [`TerminalEvent`] to the underlying sink, ignoring closed receivers.
    pub fn send(&self, event: TerminalEvent) {
        match self {
            Self::Tauri(channel) => {
                let _ = channel.send(event);
            }
            Self::Mpsc(tx) => {
                let _ = tx.send(event);
            }
        }
    }
}

enum SessionCommand {
    Input(Vec<u8>),
    Resize { cols: u16, rows: u16 },
}

struct SessionHandle {
    cmd_tx: mpsc::Sender<SessionCommand>,
    cancel: CancellationToken,
}

/// Manages active `russh` SSH client sessions, PTY I/O streaming, and TOFU host-key prompts.
pub struct SshSessionManager {
    vault: Arc<VaultManager>,
    sessions: Arc<RwLock<HashMap<Uuid, SessionHandle>>>,
    pending_host_keys: PendingHostKeyRegistry,
}

impl std::fmt::Debug for SshSessionManager {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SshSessionManager").finish_non_exhaustive()
    }
}

impl SshSessionManager {
    /// Creates a new [`SshSessionManager`] backed by the given [`VaultManager`].
    pub fn new(vault: Arc<VaultManager>) -> Self {
        Self {
            vault,
            sessions: Arc::new(RwLock::new(HashMap::new())),
            pending_host_keys: PendingHostKeyRegistry::new(),
        }
    }

    /// Connects to the vault host identified by `host_id`, opens a PTY shell, and starts
    /// streaming terminal events to `sink`.
    pub async fn connect(
        &self,
        host_id: Uuid,
        cols: u16,
        rows: u16,
        sink: TerminalEventSink,
    ) -> Result<Uuid, SolariusError> {
        validate_terminal_dimensions(cols, rows)?;

        let mut hosts = self.vault.list_hosts().await?;
        let mut host = hosts
            .iter()
            .position(|entry| entry.id == host_id)
            .map(|idx| hosts.swap_remove(idx))
            .ok_or_else(|| SolariusError::InvalidInput(format!("host {host_id} not found")))?;
        hosts.zeroize();

        if host.hostname.trim().is_empty() || host.port == 0 {
            host.zeroize();
            return Err(SolariusError::InvalidInput(
                "host must specify a non-empty hostname and non-zero port".to_string(),
            ));
        }

        sink.send(TerminalEvent::StateChanged(SessionState::Connecting));

        let last_check_error = Arc::new(Mutex::new(None));
        let handler = SshClientHandler {
            vault: Arc::clone(&self.vault),
            host: host.hostname.clone(),
            port: host.port,
            registry: self.pending_host_keys.clone(),
            sink: sink.clone(),
            last_check_error: Arc::clone(&last_check_error),
        };

        let client_config = Arc::new(client::Config::default());
        let connect_res =
            client::connect(client_config, (host.hostname.as_str(), host.port), handler).await;
        let mut handle = match connect_res {
            Ok(h) => h,
            Err(err) => {
                host.zeroize();
                let mapped = last_check_error
                    .lock()
                    .unwrap_or_else(|p| p.into_inner())
                    .take()
                    .unwrap_or_else(|| map_russh_error(err));
                sink.send(TerminalEvent::StateChanged(SessionState::Disconnected {
                    reason: mapped.to_string(),
                }));
                return Err(mapped);
            }
        };

        let auth_res = authenticate_session(
            &mut handle,
            &host.username,
            &host.auth,
            &self.vault,
            self.vault.security_key().as_ref(),
        )
        .await;
        host.zeroize();
        if let Err(err) = auth_res {
            let _ = handle
                .disconnect(Disconnect::ByApplication, "", "en")
                .await;
            sink.send(TerminalEvent::StateChanged(SessionState::Disconnected {
                reason: err.to_string(),
            }));
            return Err(err);
        }

        let channel = match open_pty_shell(&mut handle, cols, rows).await {
            Ok(ch) => ch,
            Err(err) => {
                let _ = handle
                    .disconnect(Disconnect::ByApplication, "", "en")
                    .await;
                sink.send(TerminalEvent::StateChanged(SessionState::Disconnected {
                    reason: err.to_string(),
                }));
                return Err(err);
            }
        };

        let session_id = Uuid::new_v4();
        let (cmd_tx, cmd_rx) = mpsc::channel(COMMAND_CHANNEL_CAPACITY);
        let cancel = CancellationToken::new();

        {
            let mut guard = self.sessions.write().await;
            guard.insert(
                session_id,
                SessionHandle {
                    cmd_tx,
                    cancel: cancel.clone(),
                },
            );
        }

        sink.send(TerminalEvent::StateChanged(SessionState::Connected));

        let sessions = Arc::clone(&self.sessions);
        tokio::spawn(run_session_loop(
            session_id,
            handle,
            channel,
            cmd_rx,
            cancel,
            sink,
            sessions,
        ));

        Ok(session_id)
    }

    /// Sends raw terminal input bytes to an active SSH session.
    pub async fn send_input(&self, session_id: Uuid, data: Vec<u8>) -> Result<(), SolariusError> {
        let tx = {
            let guard = self.sessions.read().await;
            guard
                .get(&session_id)
                .map(|s| s.cmd_tx.clone())
                .ok_or(SolariusError::SessionNotFound(session_id))?
        };
        tx.send(SessionCommand::Input(data))
            .await
            .map_err(|_| SolariusError::SessionNotFound(session_id))
    }

    /// Resizes the PTY of an active SSH session after validating `cols` and `rows` in `1..=1000`.
    pub async fn resize(
        &self,
        session_id: Uuid,
        cols: u16,
        rows: u16,
    ) -> Result<(), SolariusError> {
        validate_terminal_dimensions(cols, rows)?;
        let tx = {
            let guard = self.sessions.read().await;
            guard
                .get(&session_id)
                .map(|s| s.cmd_tx.clone())
                .ok_or(SolariusError::SessionNotFound(session_id))?
        };
        tx.send(SessionCommand::Resize { cols, rows })
            .await
            .map_err(|_| SolariusError::SessionNotFound(session_id))
    }

    /// Disconnects a specific active SSH session.
    pub async fn disconnect(&self, session_id: Uuid) -> Result<(), SolariusError> {
        let handle = {
            let mut guard = self.sessions.write().await;
            guard.remove(&session_id)
        };
        let handle = handle.ok_or(SolariusError::SessionNotFound(session_id))?;
        handle.cancel.cancel();
        Ok(())
    }

    /// Resolves a pending TOFU host-key confirmation prompt.
    pub fn accept_host_key(&self, request_id: Uuid, accept: bool) -> Result<(), SolariusError> {
        self.pending_host_keys.resolve(request_id, accept)
    }

    /// Disconnects all active SSH sessions (e.g., when locking the vault).
    pub async fn disconnect_all(&self) {
        let handles: Vec<SessionHandle> = {
            let mut guard = self.sessions.write().await;
            guard.drain().map(|(_, handle)| handle).collect()
        };
        for handle in handles {
            handle.cancel.cancel();
        }
    }
}

fn validate_terminal_dimensions(cols: u16, rows: u16) -> Result<(), SolariusError> {
    if !(MIN_TERMINAL_DIM..=MAX_TERMINAL_DIM).contains(&cols)
        || !(MIN_TERMINAL_DIM..=MAX_TERMINAL_DIM).contains(&rows)
    {
        return Err(SolariusError::InvalidInput(format!(
            "terminal dimensions must be within {MIN_TERMINAL_DIM}..={MAX_TERMINAL_DIM}, got {cols}x{rows}"
        )));
    }
    Ok(())
}

async fn open_pty_shell<H: Handler>(
    handle: &mut client::Handle<H>,
    cols: u16,
    rows: u16,
) -> Result<russh::Channel<client::Msg>, SolariusError> {
    let channel = handle
        .channel_open_session()
        .await
        .map_err(map_russh_error)?;
    channel
        .request_pty(
            true,
            "xterm-256color",
            u32::from(cols),
            u32::from(rows),
            0,
            0,
            &[],
        )
        .await
        .map_err(map_russh_error)?;
    channel
        .request_shell(true)
        .await
        .map_err(map_russh_error)?;
    Ok(channel)
}

async fn run_session_loop(
    session_id: Uuid,
    handle: client::Handle<SshClientHandler>,
    mut channel: russh::Channel<client::Msg>,
    mut cmd_rx: mpsc::Receiver<SessionCommand>,
    cancel: CancellationToken,
    sink: TerminalEventSink,
    sessions: Arc<RwLock<HashMap<Uuid, SessionHandle>>>,
) {
    let mut reason = "session closed".to_string();

    loop {
        tokio::select! {
            _ = cancel.cancelled() => {
                reason = "disconnected".to_string();
                let _ = channel.eof().await;
                let _ = channel.close().await;
                let _ = handle.disconnect(Disconnect::ByApplication, "", "en").await;
                break;
            }
            cmd = cmd_rx.recv() => {
                match cmd {
                    Some(SessionCommand::Input(bytes)) => {
                        if let Err(err) = channel.data(&bytes[..]).await {
                            reason = err.to_string();
                            break;
                        }
                    }
                    Some(SessionCommand::Resize { cols, rows }) => {
                        if let Err(err) = channel.window_change(u32::from(cols), u32::from(rows), 0, 0).await {
                            reason = err.to_string();
                            break;
                        }
                    }
                    None => {
                        reason = "session command channel closed".to_string();
                        break;
                    }
                }
            }
            msg = channel.wait() => {
                match msg {
                    Some(ChannelMsg::Data { data }) => {
                        sink.send(TerminalEvent::Data(data.to_vec()));
                    }
                    Some(ChannelMsg::ExtendedData { data, .. }) => {
                        sink.send(TerminalEvent::Data(data.to_vec()));
                    }
                    Some(ChannelMsg::ExitStatus { exit_status }) => {
                        reason = format!("remote process exited with status {exit_status}");
                    }
                    Some(ChannelMsg::Close) | None => {
                        break;
                    }
                    Some(_) => {}
                }
            }
        }
    }

    {
        let mut guard = sessions.write().await;
        guard.remove(&session_id);
    }
    sink.send(TerminalEvent::StateChanged(SessionState::Disconnected {
        reason,
    }));
}

struct SshClientHandler {
    vault: Arc<VaultManager>,
    host: String,
    port: u16,
    registry: PendingHostKeyRegistry,
    sink: TerminalEventSink,
    last_check_error: Arc<Mutex<Option<SolariusError>>>,
}

impl Handler for SshClientHandler {
    type Error = russh::Error;

    async fn check_server_key(
        &mut self,
        server_public_key: &PublicKey,
    ) -> Result<bool, Self::Error> {
        let sink = self.sink.clone();
        match verify_server_key(
            &self.vault,
            &self.host,
            self.port,
            server_public_key,
            &self.registry,
            move |payload| {
                sink.send(TerminalEvent::HostKeyPrompt {
                    request_id: payload.request_id,
                    host: payload.host,
                    port: payload.port,
                    key_type: payload.key_type,
                    fingerprint_sha256: payload.fingerprint_sha256,
                });
            },
        )
        .await
        {
            Ok(()) => Ok(true),
            Err(err) => {
                *self
                    .last_check_error
                    .lock()
                    .unwrap_or_else(|p| p.into_inner()) = Some(err);
                Ok(false)
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;
    use std::time::Duration;

    use tokio::sync::mpsc;
    use uuid::Uuid;

    use super::*;
    use crate::error::SolariusError;
    use crate::security_key::mock::MockSecurityKeyProvider;
    use crate::ssh::test_server::{TestServerConfig, TestSshServer};
    use crate::ssh::{SessionState, TerminalEvent};
    use crate::state::AppState;
    use crate::vault::manager::VaultManager;
    use crate::vault::models::{HostAuthMethod, HostEntry};

    async fn setup_vault_with_host(
        hostname: &str,
        port: u16,
        username: &str,
        password: &str,
    ) -> (tempfile::TempDir, Arc<VaultManager>, Uuid) {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("vault.solarius");
        let sk = Arc::new(MockSecurityKeyProvider::with_default_device("Mock"));
        let vault = Arc::new(VaultManager::new(path, sk));
        vault.create("test-master-password").await.expect("create vault");

        let host_id = Uuid::new_v4();
        vault
            .upsert_host(HostEntry {
                id: host_id,
                group_id: None,
                label: "Test Host".to_string(),
                hostname: hostname.to_string(),
                port,
                username: username.to_string(),
                auth: HostAuthMethod::Password {
                    password: password.to_string(),
                },
                notes: String::new(),
                tags: Vec::new(),
            })
            .await
            .expect("upsert host");

        (dir, vault, host_id)
    }

    async fn wait_for_connected_accepting_tofu(
        manager: &SshSessionManager,
        rx: &mut mpsc::UnboundedReceiver<TerminalEvent>,
    ) {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        loop {
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            let event = tokio::time::timeout(remaining, rx.recv())
                .await
                .expect("timed out waiting for TerminalEvent")
                .expect("event channel closed");
            match event {
                TerminalEvent::HostKeyPrompt { request_id, .. } => {
                    manager
                        .accept_host_key(request_id, true)
                        .expect("accept host key");
                }
                TerminalEvent::StateChanged(SessionState::Connected) => return,
                TerminalEvent::StateChanged(SessionState::Disconnected { reason }) => {
                    panic!("unexpected disconnect while connecting: {reason}");
                }
                _ => {}
            }
        }
    }

    #[tokio::test]
    async fn connect_while_vault_locked_returns_vault_locked() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("vault.solarius");
        let sk = Arc::new(MockSecurityKeyProvider::with_default_device("Mock"));
        let vault = Arc::new(VaultManager::new(path, sk));
        vault.create("test-master-password").await.expect("create");
        vault.lock().await;

        let manager = SshSessionManager::new(vault);
        let (tx, _rx) = mpsc::unbounded_channel();
        let err = manager
            .connect(Uuid::new_v4(), 80, 24, TerminalEventSink::Mpsc(tx))
            .await
            .expect_err("expected VaultLocked");

        assert!(matches!(err, SolariusError::VaultLocked));
    }

    #[tokio::test]
    async fn split_utf8_bytes_stream_uncorrupted_and_resize_validates_bounds() {
        let (addr, server_handle) = TestSshServer::spawn(TestServerConfig::default()).await;
        let (_dir, vault, host_id) =
            setup_vault_with_host(&addr.ip().to_string(), addr.port(), "testuser", "testpass")
                .await;

        let manager = Arc::new(SshSessionManager::new(vault));
        let (tx, mut rx) = mpsc::unbounded_channel();

        let connect_mgr = Arc::clone(&manager);
        let connect_task = tokio::spawn(async move {
            connect_mgr
                .connect(host_id, 80, 24, TerminalEventSink::Mpsc(tx))
                .await
        });

        wait_for_connected_accepting_tofu(&manager, &mut rx).await;
        let session_id = connect_task
            .await
            .expect("join connect")
            .expect("connect ok");

        // Send 4-byte UTF-8 emoji '🦀' split across two separate SSH data writes.
        let emoji = "🦀".as_bytes();
        assert_eq!(emoji.len(), 4);
        manager
            .send_input(session_id, emoji[..2].to_vec())
            .await
            .expect("send first half");
        manager
            .send_input(session_id, emoji[2..].to_vec())
            .await
            .expect("send second half");

        let mut received = Vec::new();
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        while received.len() < 4 {
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            let event = tokio::time::timeout(remaining, rx.recv())
                .await
                .expect("timed out waiting for data")
                .expect("channel closed");
            if let TerminalEvent::Data(bytes) = event {
                received.extend_from_slice(&bytes);
            }
        }
        assert_eq!(received, emoji);
        assert_eq!(std::str::from_utf8(&received).unwrap(), "🦀");

        // Bounds validation for resize
        assert!(matches!(
            manager.resize(session_id, 0, 24).await,
            Err(SolariusError::InvalidInput(_))
        ));
        assert!(matches!(
            manager.resize(session_id, 1001, 24).await,
            Err(SolariusError::InvalidInput(_))
        ));
        assert!(matches!(
            manager.resize(session_id, 80, 0).await,
            Err(SolariusError::InvalidInput(_))
        ));
        assert!(matches!(
            manager.resize(session_id, 80, 1001).await,
            Err(SolariusError::InvalidInput(_))
        ));

        manager
            .resize(session_id, 120, 40)
            .await
            .expect("valid resize");
        tokio::time::sleep(Duration::from_millis(50)).await;
        let sizes = server_handle.recorded_window_sizes();
        assert!(sizes.contains(&(80, 24)));
        assert!(sizes.contains(&(120, 40)));

        manager.disconnect(session_id).await.expect("disconnect");
    }

    #[tokio::test]
    async fn abrupt_server_drop_removes_session_and_emits_disconnected() {
        let (addr, server_handle) = TestSshServer::spawn(TestServerConfig::default()).await;
        let (_dir, vault, host_id) =
            setup_vault_with_host(&addr.ip().to_string(), addr.port(), "testuser", "testpass")
                .await;

        let manager = Arc::new(SshSessionManager::new(vault));
        let (tx, mut rx) = mpsc::unbounded_channel();

        let connect_mgr = Arc::clone(&manager);
        let connect_task = tokio::spawn(async move {
            connect_mgr
                .connect(host_id, 80, 24, TerminalEventSink::Mpsc(tx))
                .await
        });

        wait_for_connected_accepting_tofu(&manager, &mut rx).await;
        let session_id = connect_task
            .await
            .expect("join connect")
            .expect("connect ok");

        // Abruptly drop server connections.
        server_handle.shutdown();

        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        loop {
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            let event = tokio::time::timeout(remaining, rx.recv())
                .await
                .expect("timed out waiting for Disconnected")
                .expect("channel closed");
            if matches!(
                event,
                TerminalEvent::StateChanged(SessionState::Disconnected { .. })
            ) {
                break;
            }
        }

        let err = manager
            .send_input(session_id, b"hello".to_vec())
            .await
            .expect_err("expected SessionNotFound after server drop");
        assert!(matches!(err, SolariusError::SessionNotFound(id) if id == session_id));
    }

    #[tokio::test]
    async fn host_key_mismatch_aborts_and_never_overwrites_known_hosts() {
        let (addr, server_handle) = TestSshServer::spawn(TestServerConfig::default()).await;
        let original_fp = server_handle.host_key_fingerprint();
        let (_dir, vault, host_id) =
            setup_vault_with_host(&addr.ip().to_string(), addr.port(), "testuser", "testpass")
                .await;

        let manager = Arc::new(SshSessionManager::new(Arc::clone(&vault)));
        let (tx, mut rx) = mpsc::unbounded_channel();

        let connect_mgr = Arc::clone(&manager);
        let connect_task = tokio::spawn(async move {
            connect_mgr
                .connect(host_id, 80, 24, TerminalEventSink::Mpsc(tx))
                .await
        });
        wait_for_connected_accepting_tofu(&manager, &mut rx).await;
        let session_id = connect_task.await.unwrap().unwrap();
        manager.disconnect(session_id).await.unwrap();

        // Rotate host key to simulate MITM.
        server_handle.rotate_host_key();

        let (tx2, _rx2) = mpsc::unbounded_channel();
        let err = manager
            .connect(host_id, 80, 24, TerminalEventSink::Mpsc(tx2))
            .await
            .expect_err("expected HostKeyMismatch");
        assert!(matches!(err, SolariusError::HostKeyMismatch { .. }));

        let known = vault.list_known_hosts().await.unwrap();
        assert_eq!(known.len(), 1);
        assert_eq!(known[0].fingerprint_sha256, original_fp);
    }

    #[tokio::test]
    async fn vault_lock_disconnects_all_active_ssh_sessions() {
        let (addr, _server_handle) = TestSshServer::spawn(TestServerConfig::default()).await;
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("vault.solarius");
        let sk = Arc::new(MockSecurityKeyProvider::with_default_device("Mock"));
        let state = AppState::with_security_key_provider(path, sk);

        state.vault().create("test-master-password").await.unwrap();
        let host_id = Uuid::new_v4();
        state
            .vault()
            .upsert_host(HostEntry {
                id: host_id,
                group_id: None,
                label: "Test Host".to_string(),
                hostname: addr.ip().to_string(),
                port: addr.port(),
                username: "testuser".to_string(),
                auth: HostAuthMethod::Password {
                    password: "testpass".to_string(),
                },
                notes: String::new(),
                tags: Vec::new(),
            })
            .await
            .unwrap();

        let (tx, mut rx) = mpsc::unbounded_channel();
        let ssh = Arc::clone(state.ssh());
        let connect_task = tokio::spawn(async move {
            ssh.connect(host_id, 80, 24, TerminalEventSink::Mpsc(tx))
                .await
        });

        wait_for_connected_accepting_tofu(state.ssh(), &mut rx).await;
        let session_id = connect_task.await.unwrap().unwrap();

        // Locking the vault must disconnect all active SSH sessions.
        state.vault().lock().await;

        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        loop {
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            let event = tokio::time::timeout(remaining, rx.recv())
                .await
                .expect("timed out waiting for Disconnected on vault lock")
                .expect("channel closed");
            if matches!(
                event,
                TerminalEvent::StateChanged(SessionState::Disconnected { .. })
            ) {
                break;
            }
        }

        let err = state
            .ssh()
            .send_input(session_id, b"after-lock".to_vec())
            .await
            .expect_err("expected SessionNotFound after vault lock");
        assert!(matches!(err, SolariusError::SessionNotFound(id) if id == session_id));
    }
}
