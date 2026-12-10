#[cfg(test)]
pub mod test_server;
pub mod transfer;

pub use transfer::{TransferDirection, TransferProgress, TransferProgressSink};

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use russh::client::{self, Handler};
use russh::keys::{PublicKey, PublicKeyOrCertificate};
use russh::Disconnect;
use russh_sftp::client::error::Error as SftpClientError;
use russh_sftp::client::SftpSession;
use russh_sftp::protocol::{FileAttributes, StatusCode};
use serde::{Deserialize, Serialize};
use tokio::sync::{mpsc, RwLock};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;
use zeroize::Zeroizing;

use crate::error::SolariusError;
use crate::ssh::auth::authenticate_session;
use crate::ssh::known_hosts::{verify_server_key, HostKeyPromptPayload, PendingHostKeyRegistry};
use crate::ssh::map_russh_error;
use crate::vault::manager::VaultManager;

const DISCONNECT_TIMEOUT: Duration = Duration::from_secs(2);

/// Normalized metadata for a remote file, directory, or symbolic link returned by SFTP.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RemoteFileEntry {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    pub is_symlink: bool,
    pub size: u64,
    pub permissions: Option<u32>,
    pub modified_unix: Option<u64>,
}

/// Sink for TOFU host-key confirmation prompts during SFTP session establishment.
#[derive(Clone)]
pub enum HostKeyPromptSink {
    /// Production Tauri v2 streaming channel.
    Tauri(tauri::ipc::Channel<HostKeyPromptPayload>),
    /// Unbounded `mpsc` sender for offline unit/integration tests.
    Mpsc(mpsc::UnboundedSender<HostKeyPromptPayload>),
    /// Automatically rejects unknown host keys without waiting for interactive confirmation.
    RejectUnknown,
}

impl From<tauri::ipc::Channel<HostKeyPromptPayload>> for HostKeyPromptSink {
    fn from(channel: tauri::ipc::Channel<HostKeyPromptPayload>) -> Self {
        Self::Tauri(channel)
    }
}

impl From<mpsc::UnboundedSender<HostKeyPromptPayload>> for HostKeyPromptSink {
    fn from(sender: mpsc::UnboundedSender<HostKeyPromptPayload>) -> Self {
        Self::Mpsc(sender)
    }
}

struct SftpSessionHandle {
    sftp: Arc<SftpSession>,
    ssh_handle: Arc<client::Handle<SftpClientHandler>>,
    cancel: CancellationToken,
}

struct LockGeneration {
    epoch: u64,
    token: CancellationToken,
}

/// Manages active `russh-sftp` sessions over authenticated `russh` connections with TOFU host-key checks.
pub struct SftpManager {
    vault: Arc<VaultManager>,
    pending_host_keys: PendingHostKeyRegistry,
    sessions: Arc<RwLock<HashMap<Uuid, SftpSessionHandle>>>,
    transfers: Arc<Mutex<HashMap<Uuid, transfer::ActiveTransfer>>>,
    lock_state: Mutex<LockGeneration>,
}

impl std::fmt::Debug for SftpManager {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SftpManager").finish_non_exhaustive()
    }
}

impl SftpManager {
    /// Creates a new [`SftpManager`] sharing `vault` and `pending_host_keys`.
    pub fn new(vault: Arc<VaultManager>, pending_host_keys: PendingHostKeyRegistry) -> Self {
        Self {
            vault,
            pending_host_keys,
            sessions: Arc::new(RwLock::new(HashMap::new())),
            transfers: Arc::new(Mutex::new(HashMap::new())),
            lock_state: Mutex::new(LockGeneration {
                epoch: 0,
                token: CancellationToken::new(),
            }),
        }
    }

    /// Returns a reference to the shared TOFU [`PendingHostKeyRegistry`].
    pub fn pending_host_keys(&self) -> &PendingHostKeyRegistry {
        &self.pending_host_keys
    }

    /// Resolves a pending TOFU host-key prompt for SFTP connections.
    pub fn accept_host_key(&self, request_id: Uuid, accept: bool) -> Result<(), SolariusError> {
        self.pending_host_keys.resolve(request_id, accept)
    }

    fn snapshot_lock_state(&self) -> (u64, CancellationToken) {
        let guard = self
            .lock_state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        (guard.epoch, guard.token.clone())
    }

    fn current_lock_epoch(&self) -> u64 {
        self.lock_state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .epoch
    }

    /// Opens an authenticated SFTP session to the vault host identified by `host_id`.
    pub async fn open(
        &self,
        host_id: Uuid,
        on_prompt: HostKeyPromptSink,
    ) -> Result<Uuid, SolariusError> {
        let (connect_epoch, lock_cancel) = self.snapshot_lock_state();

        let mut hosts = Zeroizing::new(self.vault.list_hosts().await?);
        let idx = hosts
            .iter()
            .position(|entry| entry.id == host_id)
            .ok_or_else(|| SolariusError::InvalidInput(format!("host {host_id} not found")))?;
        let host = Zeroizing::new(hosts.swap_remove(idx));
        drop(hosts);

        let hostname = host.hostname.trim().to_string();
        if hostname.is_empty() || host.port == 0 {
            return Err(SolariusError::InvalidInput(
                "host must specify a non-empty hostname and non-zero port".to_string(),
            ));
        }

        let last_check_error = Arc::new(Mutex::new(None));
        let handler = SftpClientHandler {
            vault: Arc::clone(&self.vault),
            host: hostname.clone(),
            port: host.port,
            registry: self.pending_host_keys.clone(),
            on_prompt,
            last_check_error: Arc::clone(&last_check_error),
        };

        let client_config = Arc::new(client::Config::default());
        let connect_res = tokio::select! {
            biased;
            _ = lock_cancel.cancelled() => return Err(SolariusError::VaultLocked),
            res = client::connect(client_config, (hostname.as_str(), host.port), handler) => res,
        };
        let mut handle = match connect_res {
            Ok(h) => h,
            Err(err) => {
                let mapped = last_check_error
                    .lock()
                    .unwrap_or_else(|p| p.into_inner())
                    .take()
                    .unwrap_or_else(|| map_russh_error(err));
                return Err(mapped);
            }
        };

        if self.current_lock_epoch() != connect_epoch || lock_cancel.is_cancelled() {
            disconnect_handle_with_timeout(&handle).await;
            return Err(SolariusError::VaultLocked);
        }
        if let Err(err) = self.vault.ensure_unlocked().await {
            disconnect_handle_with_timeout(&handle).await;
            return Err(err);
        }

        let auth_res = tokio::select! {
            biased;
            _ = lock_cancel.cancelled() => {
                drop(host);
                disconnect_handle_with_timeout(&handle).await;
                return Err(SolariusError::VaultLocked);
            }
            res = authenticate_session(
                &mut handle,
                &host.username,
                &host.auth,
                &self.vault,
                self.vault.security_key().as_ref(),
            ) => res,
        };
        drop(host);
        if let Err(err) = auth_res {
            disconnect_handle_with_timeout(&handle).await;
            return Err(err);
        }

        let sftp = tokio::select! {
            biased;
            _ = lock_cancel.cancelled() => {
                disconnect_handle_with_timeout(&handle).await;
                return Err(SolariusError::VaultLocked);
            }
            res = open_sftp_subsystem(&mut handle) => match res {
                Ok(session) => session,
                Err(err) => {
                    disconnect_handle_with_timeout(&handle).await;
                    return Err(err);
                }
            }
        };

        if let Err(err) = self.vault.ensure_unlocked().await {
            let _ = tokio::time::timeout(DISCONNECT_TIMEOUT, sftp.close()).await;
            disconnect_handle_with_timeout(&handle).await;
            return Err(err);
        }

        let sftp_id = Uuid::new_v4();
        let session_handle = SftpSessionHandle {
            sftp: Arc::new(sftp),
            ssh_handle: Arc::new(handle),
            cancel: lock_cancel.child_token(),
        };

        {
            let mut guard = self.sessions.write().await;
            if self.current_lock_epoch() != connect_epoch || lock_cancel.is_cancelled() {
                drop(guard);
                let _ = tokio::time::timeout(DISCONNECT_TIMEOUT, session_handle.sftp.close()).await;
                disconnect_handle_with_timeout(&session_handle.ssh_handle).await;
                return Err(SolariusError::VaultLocked);
            }
            guard.insert(sftp_id, session_handle);
        }

        Ok(sftp_id)
    }

    async fn get_sftp(&self, sftp_id: Uuid) -> Result<Arc<SftpSession>, SolariusError> {
        let (sftp, _) = self.get_sftp_with_cancel(sftp_id).await?;
        Ok(sftp)
    }

    async fn get_sftp_with_cancel(
        &self,
        sftp_id: Uuid,
    ) -> Result<(Arc<SftpSession>, CancellationToken), SolariusError> {
        let guard = self.sessions.read().await;
        guard
            .get(&sftp_id)
            .map(|entry| (Arc::clone(&entry.sftp), entry.cancel.clone()))
            .ok_or(SolariusError::SessionNotFound(sftp_id))
    }

    fn cancel_session_transfers(&self, sftp_id: Uuid) {
        let guard = self
            .transfers
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        for transfer in guard.values() {
            if transfer.sftp_id == sftp_id {
                transfer.cancel.cancel();
            }
        }
    }

    fn cancel_all_transfers(&self) {
        let guard = self
            .transfers
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        for transfer in guard.values() {
            transfer.cancel.cancel();
        }
    }

    /// Lists directory entries at `path`, normalizing paths and filtering `.` and `..`.
    pub async fn list_dir(
        &self,
        sftp_id: Uuid,
        path: &str,
    ) -> Result<Vec<RemoteFileEntry>, SolariusError> {
        let sftp = self.get_sftp(sftp_id).await?;
        let dir_path = resolve_remote_path(&sftp, path).await?;
        let read_dir = sftp
            .read_dir(dir_path.as_str())
            .await
            .map_err(|err| map_sftp_error(Some(&dir_path), err))?;

        let mut entries = Vec::new();
        for entry in read_dir {
            let name = entry.file_name();
            if name.is_empty() || name == "." || name == ".." {
                continue;
            }
            let meta = entry.metadata();
            let is_symlink = meta.is_symlink();
            let is_dir = !is_symlink && meta.is_dir();
            let full_path = if dir_path == "/" {
                format!("/{name}")
            } else {
                format!("{dir_path}/{name}")
            };
            entries.push(RemoteFileEntry {
                name,
                path: full_path,
                is_dir,
                is_symlink,
                size: meta.size.unwrap_or(0),
                permissions: meta.permissions,
                modified_unix: meta.mtime.map(u64::from),
            });
        }

        entries.sort_by(|a, b| {
            b.is_dir
                .cmp(&a.is_dir)
                .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
                .then_with(|| a.name.cmp(&b.name))
        });

        Ok(entries)
    }

    /// Creates a new directory at `path` on the remote host.
    pub async fn mkdir(&self, sftp_id: Uuid, path: &str) -> Result<(), SolariusError> {
        let sftp = self.get_sftp(sftp_id).await?;
        let target = resolve_remote_path(&sftp, path).await?;
        if target == "/" {
            return Err(SolariusError::InvalidInput(
                "cannot create root directory '/'".to_string(),
            ));
        }
        sftp.create_dir(target.as_str())
            .await
            .map_err(|err| map_sftp_error(Some(&target), err))
    }

    /// Renames or moves a remote file or directory from `old_path` to `new_path`.
    pub async fn rename(
        &self,
        sftp_id: Uuid,
        old_path: &str,
        new_path: &str,
    ) -> Result<(), SolariusError> {
        let sftp = self.get_sftp(sftp_id).await?;
        let old_norm = resolve_remote_path(&sftp, old_path).await?;
        let new_norm = resolve_remote_path(&sftp, new_path).await?;
        sftp.rename(old_norm.as_str(), new_norm.as_str())
            .await
            .map_err(|err| map_sftp_error(Some(&old_norm), err))
    }

    /// Deletes a remote file, symlink, or empty directory without following symlinks.
    pub async fn delete(&self, sftp_id: Uuid, path: &str) -> Result<(), SolariusError> {
        let sftp = self.get_sftp(sftp_id).await?;
        let target = resolve_remote_path(&sftp, path).await?;
        if target == "/" {
            return Err(SolariusError::InvalidInput(
                "cannot delete root directory '/'".to_string(),
            ));
        }
        let meta = sftp
            .symlink_metadata(target.as_str())
            .await
            .map_err(|err| map_sftp_error(Some(&target), err))?;
        if meta.is_dir() && !meta.is_symlink() {
            sftp.remove_dir(target.as_str())
                .await
                .map_err(|err| map_sftp_error(Some(&target), err))
        } else {
            sftp.remove_file(target.as_str())
                .await
                .map_err(|err| map_sftp_error(Some(&target), err))
        }
    }

    /// Updates Unix permission bits on the remote path.
    pub async fn chmod(&self, sftp_id: Uuid, path: &str, mode: u32) -> Result<(), SolariusError> {
        let sftp = self.get_sftp(sftp_id).await?;
        let target = resolve_remote_path(&sftp, path).await?;
        let attrs = FileAttributes {
            permissions: Some(mode & 0o7777),
            ..Default::default()
        };
        sftp.set_metadata(target.as_str(), attrs)
            .await
            .map_err(|err| map_sftp_error(Some(&target), err))
    }

    /// Closes an active SFTP session and terminates its underlying SSH connection.
    pub async fn close(&self, sftp_id: Uuid) -> Result<(), SolariusError> {
        let session = {
            let mut guard = self.sessions.write().await;
            guard.remove(&sftp_id)
        }
        .ok_or(SolariusError::SessionNotFound(sftp_id))?;

        session.cancel.cancel();
        self.cancel_session_transfers(sftp_id);
        close_session_handle(session).await;
        Ok(())
    }

    /// Closes all active SFTP sessions and cancels in-flight connection attempts (e.g. on vault lock).
    pub async fn close_all(&self) {
        {
            let mut guard = self
                .lock_state
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            guard.token.cancel();
            guard.epoch = guard.epoch.wrapping_add(1);
            guard.token = CancellationToken::new();
        }
        self.pending_host_keys.cancel_all();
        self.cancel_all_transfers();

        let handles: Vec<SftpSessionHandle> = {
            let mut guard = self.sessions.write().await;
            guard.drain().map(|(_, handle)| handle).collect()
        };
        for handle in handles {
            handle.cancel.cancel();
            close_session_handle(handle).await;
        }
    }
}

async fn close_session_handle(handle: SftpSessionHandle) {
    let _ = tokio::time::timeout(DISCONNECT_TIMEOUT, handle.sftp.close()).await;
    disconnect_handle_with_timeout(&handle.ssh_handle).await;
}

async fn disconnect_handle_with_timeout(handle: &client::Handle<SftpClientHandler>) {
    let _ = tokio::time::timeout(
        DISCONNECT_TIMEOUT,
        handle.disconnect(Disconnect::ByApplication, "", "en"),
    )
    .await;
}

async fn open_sftp_subsystem<H: Handler>(
    handle: &mut client::Handle<H>,
) -> Result<SftpSession, SolariusError> {
    let channel = handle
        .channel_open_session()
        .await
        .map_err(map_russh_error)?;
    channel
        .request_subsystem(true, "sftp")
        .await
        .map_err(map_russh_error)?;
    SftpSession::new(channel.into_stream())
        .await
        .map_err(|err| map_sftp_error(None, err))
}

fn map_sftp_error(path: Option<&str>, err: SftpClientError) -> SolariusError {
    match err {
        SftpClientError::Status(status) if status.status_code == StatusCode::PermissionDenied => {
            let detail = match path {
                Some(p) if !status.error_message.is_empty() => {
                    format!("{p}: {}", status.error_message)
                }
                Some(p) => p.to_string(),
                None => status.error_message,
            };
            SolariusError::SftpPermissionDenied(detail)
        }
        other => SolariusError::SftpError(other.to_string()),
    }
}

async fn resolve_remote_path(sftp: &SftpSession, raw: &str) -> Result<String, SolariusError> {
    if raw.contains('\0') {
        return Err(SolariusError::InvalidInput(
            "remote path cannot contain NUL bytes".to_string(),
        ));
    }

    if raw.is_empty() || raw == "." {
        let base = canonicalize_working_dir(sftp).await;
        return normalize_absolute_remote_path(&base);
    }

    if !raw.starts_with('/') {
        let base = canonicalize_working_dir(sftp).await;
        let joined = if base == "/" {
            format!("/{raw}")
        } else {
            format!("{base}/{raw}")
        };
        return normalize_absolute_remote_path(&joined);
    }

    normalize_absolute_remote_path(raw)
}

async fn canonicalize_working_dir(sftp: &SftpSession) -> String {
    match sftp.canonicalize(".").await {
        Ok(canon) if !canon.is_empty() => canon,
        _ => "/".to_string(),
    }
}

/// Normalizes an absolute POSIX-style remote path by collapsing repeated `/` and resolving `.`/`..`.
pub(crate) fn normalize_absolute_remote_path(raw: &str) -> Result<String, SolariusError> {
    if raw.contains('\0') {
        return Err(SolariusError::InvalidInput(
            "remote path cannot contain NUL bytes".to_string(),
        ));
    }
    let mut segments: Vec<&str> = Vec::new();
    for part in raw.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                segments.pop();
            }
            other => segments.push(other),
        }
    }
    if segments.is_empty() {
        Ok("/".to_string())
    } else {
        Ok(format!("/{}", segments.join("/")))
    }
}

struct SftpClientHandler {
    vault: Arc<VaultManager>,
    host: String,
    port: u16,
    registry: PendingHostKeyRegistry,
    on_prompt: HostKeyPromptSink,
    last_check_error: Arc<Mutex<Option<SolariusError>>>,
}

impl Handler for SftpClientHandler {
    type Error = russh::Error;

    async fn check_server_key(
        &mut self,
        server_public_key: &PublicKeyOrCertificate,
    ) -> Result<bool, Self::Error> {
        let owned_key;
        let key_ref: &PublicKey = match server_public_key {
            PublicKeyOrCertificate::PublicKey { key, .. } => key,
            PublicKeyOrCertificate::Certificate(cert) => {
                owned_key = PublicKey::new(cert.public_key().clone(), "");
                &owned_key
            }
        };

        let registry = self.registry.clone();
        let on_prompt = self.on_prompt.clone();

        match verify_server_key(
            &self.vault,
            &self.host,
            self.port,
            key_ref,
            &self.registry,
            move |payload| match &on_prompt {
                HostKeyPromptSink::Tauri(channel) => {
                    if channel.send(payload.clone()).is_err() {
                        let _ = registry.resolve(payload.request_id, false);
                    }
                }
                HostKeyPromptSink::Mpsc(tx) => {
                    if tx.send(payload.clone()).is_err() {
                        let _ = registry.resolve(payload.request_id, false);
                    }
                }
                HostKeyPromptSink::RejectUnknown => {
                    let _ = registry.resolve(payload.request_id, false);
                }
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

    use russh::keys::{Algorithm, PrivateKey};
    use tokio::sync::mpsc;
    use uuid::Uuid;

    use super::test_server::{TestSftpServer, TestSftpServerConfig};
    use super::{normalize_absolute_remote_path, HostKeyPromptSink, RemoteFileEntry, SftpManager};
    use crate::error::SolariusError;
    use crate::security_key::mock::MockSecurityKeyProvider;
    use crate::ssh::known_hosts::{HostKeyPromptPayload, PendingHostKeyRegistry};
    use crate::ssh::test_server::TestOsRng;
    use crate::vault::manager::VaultManager;
    use crate::vault::models::{HostAuthMethod, HostEntry, SshKeyEntry, SshKeyKind};

    async fn setup_vault_with_host(
        hostname: &str,
        port: u16,
        username: &str,
        auth: HostAuthMethod,
    ) -> (tempfile::TempDir, Arc<VaultManager>, Uuid) {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("vault.solarius");
        let sk = Arc::new(MockSecurityKeyProvider::with_default_device("Mock"));
        let vault = Arc::new(VaultManager::new(path, sk));
        vault
            .create("test-master-password")
            .await
            .expect("create vault");

        let host_id = Uuid::new_v4();
        vault
            .upsert_host(HostEntry {
                id: host_id,
                group_id: None,
                label: "SFTP Test Host".to_string(),
                hostname: hostname.to_string(),
                port,
                username: username.to_string(),
                auth,
                notes: String::new(),
                tags: Vec::new(),
                metrics_url: None,
            })
            .await
            .expect("upsert host");

        (dir, vault, host_id)
    }

    async fn open_accepting_tofu(manager: &SftpManager, host_id: Uuid) -> Uuid {
        let (tx, mut rx) = mpsc::unbounded_channel::<HostKeyPromptPayload>();
        let pending = manager.pending_host_keys().clone();
        let acceptor = tokio::spawn(async move {
            if let Some(payload) = rx.recv().await {
                let _ = pending.resolve(payload.request_id, true);
            }
        });
        let sftp_id = manager
            .open(host_id, HostKeyPromptSink::Mpsc(tx))
            .await
            .expect("open SFTP session");
        let _ = acceptor.await;
        sftp_id
    }

    #[test]
    fn normalize_absolute_remote_path_handles_edge_cases() {
        assert_eq!(normalize_absolute_remote_path("/").unwrap(), "/");
        assert_eq!(normalize_absolute_remote_path("///").unwrap(), "/");
        assert_eq!(normalize_absolute_remote_path("/./").unwrap(), "/");
        assert_eq!(normalize_absolute_remote_path("/..").unwrap(), "/");
        assert_eq!(
            normalize_absolute_remote_path("///foo//bar/").unwrap(),
            "/foo/bar"
        );
        assert_eq!(
            normalize_absolute_remote_path("/foo/./bar/baz/..").unwrap(),
            "/foo/bar"
        );
        assert_eq!(
            normalize_absolute_remote_path("/dir with spaces / file.txt").unwrap(),
            "/dir with spaces / file.txt"
        );
        assert!(matches!(
            normalize_absolute_remote_path("/bad\0path"),
            Err(SolariusError::InvalidInput(_))
        ));
    }

    #[tokio::test]
    async fn sftp_roundtrips_utf8_spaces_symlinks_and_recovers_from_permission_denied() {
        let root_dir = tempfile::tempdir().expect("sftp root tempdir");
        let utf8_name = "rapor 2026 şğıöü.txt";
        let utf8_content = b"Merhaba Solarius SFTP\n";
        std::fs::write(root_dir.path().join(utf8_name), utf8_content).expect("write utf8 file");

        let sub_dir = root_dir.path().join("klasör boşluk");
        std::fs::create_dir(&sub_dir).expect("create sub dir");
        std::fs::write(sub_dir.join("nested.txt"), b"nested").expect("write nested file");

        let denied_dir = root_dir.path().join("denied");
        std::fs::create_dir(&denied_dir).expect("create denied dir");

        #[cfg(unix)]
        {
            use std::os::unix::fs::{symlink, PermissionsExt};
            symlink(utf8_name, root_dir.path().join("link-file")).expect("symlink to file");
            symlink(&sub_dir, root_dir.path().join("link-dir")).expect("symlink to dir");
            symlink(
                "/nonexistent/broken-target",
                root_dir.path().join("broken-link"),
            )
            .expect("broken symlink");
            std::fs::set_permissions(&denied_dir, std::fs::Permissions::from_mode(0o000))
                .expect("chmod 000 denied_dir");
        }

        let (addr, _server) = TestSftpServer::spawn(TestSftpServerConfig {
            root_dir: root_dir.path().to_path_buf(),
            denied_paths: vec!["/denied".to_string()],
            ..Default::default()
        })
        .await;

        let (_vault_dir, vault, host_id) = setup_vault_with_host(
            &addr.ip().to_string(),
            addr.port(),
            "testuser",
            HostAuthMethod::Password {
                password: "testpass".to_string(),
            },
        )
        .await;

        let manager = SftpManager::new(vault, PendingHostKeyRegistry::new());
        let sftp_id = open_accepting_tofu(&manager, host_id).await;

        // 1. Listing "", ".", and "///" normalizes to "/" and filters "." and ".."
        for raw_root in ["", ".", "///", "/./"] {
            let entries: Vec<RemoteFileEntry> = manager
                .list_dir(sftp_id, raw_root)
                .await
                .unwrap_or_else(|e| panic!("list_dir({raw_root:?}) failed: {e:?}"));

            assert!(
                entries.iter().all(|e| e.name != "." && e.name != ".."),
                "'.' and '..' must be filtered out: {entries:?}"
            );

            let utf8_entry = entries
                .iter()
                .find(|e| e.name == utf8_name)
                .expect("UTF-8 + spaces entry present");
            assert_eq!(utf8_entry.path, format!("/{utf8_name}"));
            assert!(!utf8_entry.is_dir);
            assert!(!utf8_entry.is_symlink);
            assert_eq!(utf8_entry.size, utf8_content.len() as u64);
            assert!(utf8_entry.permissions.is_some());
            assert!(utf8_entry.modified_unix.is_some());

            let dir_entry = entries
                .iter()
                .find(|e| e.name == "klasör boşluk")
                .expect("UTF-8 directory present");
            assert_eq!(dir_entry.path, "/klasör boşluk");
            assert!(dir_entry.is_dir);
            assert!(!dir_entry.is_symlink);

            #[cfg(unix)]
            {
                let link_entry = entries
                    .iter()
                    .find(|e| e.name == "link-file")
                    .expect("valid symlink entry present");
                assert_eq!(link_entry.path, "/link-file");
                assert!(link_entry.is_symlink);
                assert!(!link_entry.is_dir);

                let link_dir_entry = entries
                    .iter()
                    .find(|e| e.name == "link-dir")
                    .expect("symlink-to-dir entry present");
                assert_eq!(link_dir_entry.path, "/link-dir");
                assert!(link_dir_entry.is_symlink);
                assert!(!link_dir_entry.is_dir);

                let broken_entry = entries
                    .iter()
                    .find(|e| e.name == "broken-link")
                    .expect("broken symlink must not crash list_dir");
                assert_eq!(broken_entry.path, "/broken-link");
                assert!(broken_entry.is_symlink);
                assert!(!broken_entry.is_dir);
            }
        }

        // 2. PermissionDenied returns SftpPermissionDenied WITHOUT tearing down session
        let perm_err = manager
            .list_dir(sftp_id, "/denied")
            .await
            .expect_err("expected SftpPermissionDenied");
        assert!(
            matches!(perm_err, SolariusError::SftpPermissionDenied(_)),
            "expected SftpPermissionDenied, got {perm_err:?}"
        );

        let after_err = manager
            .list_dir(sftp_id, "//klasör boşluk/")
            .await
            .expect("session must stay alive after PermissionDenied");
        assert_eq!(after_err.len(), 1);
        assert_eq!(after_err[0].name, "nested.txt");
        assert_eq!(after_err[0].path, "/klasör boşluk/nested.txt");

        // 3. mkdir, rename, chmod, delete (including symlink unlink safety)
        manager
            .mkdir(sftp_id, "/yeni klasör ğüşı")
            .await
            .expect("mkdir UTF-8");
        manager
            .rename(
                sftp_id,
                &format!("/{utf8_name}"),
                "/yeni klasör ğüşı/taşınan dosya şçö.txt",
            )
            .await
            .expect("rename UTF-8 file");

        let moved_entries = manager
            .list_dir(sftp_id, "/yeni klasör ğüşı")
            .await
            .expect("list moved dir");
        assert_eq!(moved_entries.len(), 1);
        assert_eq!(moved_entries[0].name, "taşınan dosya şçö.txt");

        manager
            .chmod(sftp_id, "/yeni klasör ğüşı/taşınan dosya şçö.txt", 0o600)
            .await
            .expect("chmod");
        let after_chmod = manager
            .list_dir(sftp_id, "/yeni klasör ğüşı")
            .await
            .expect("list after chmod");
        assert_eq!(after_chmod[0].permissions.map(|p| p & 0o777), Some(0o600));

        #[cfg(unix)]
        {
            manager
                .delete(sftp_id, "/link-file")
                .await
                .expect("unlink symlink safely");
            manager
                .delete(sftp_id, "/link-dir")
                .await
                .expect("unlink symlink-to-dir without removing target dir");
            assert!(sub_dir.join("nested.txt").exists());
            manager
                .delete(sftp_id, "/broken-link")
                .await
                .expect("unlink broken symlink safely");
        }

        manager
            .delete(sftp_id, "/yeni klasör ğüşı/taşınan dosya şçö.txt")
            .await
            .expect("delete file");
        manager
            .delete(sftp_id, "/yeni klasör ğüşı")
            .await
            .expect("delete empty dir");

        let root_after_delete = manager.list_dir(sftp_id, "/").await.expect("list root");
        assert!(!root_after_delete
            .iter()
            .any(|e| e.name == "yeni klasör ğüşı"));

        // 4. Close removes session
        manager.close(sftp_id).await.expect("close session");
        let closed_err = manager
            .list_dir(sftp_id, "/")
            .await
            .expect_err("expected SessionNotFound after close");
        assert!(matches!(closed_err, SolariusError::SessionNotFound(id) if id == sftp_id));

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&denied_dir, std::fs::Permissions::from_mode(0o755));
        }
    }

    #[tokio::test]
    async fn sftp_open_performs_tofu_and_rejects_mitm_without_overwriting_known_hosts() {
        let root_dir = tempfile::tempdir().expect("tempdir");
        let (addr, server_handle) = TestSftpServer::spawn(TestSftpServerConfig {
            root_dir: root_dir.path().to_path_buf(),
            ..Default::default()
        })
        .await;
        let original_fp = server_handle.host_key_fingerprint();

        let (_vault_dir, vault, host_id) = setup_vault_with_host(
            &addr.ip().to_string(),
            addr.port(),
            "testuser",
            HostAuthMethod::Password {
                password: "testpass".to_string(),
            },
        )
        .await;

        let manager = SftpManager::new(Arc::clone(&vault), PendingHostKeyRegistry::new());

        // RejectUnknown on an unknown host fails promptly without persisting
        let reject_err = tokio::time::timeout(
            Duration::from_secs(5),
            manager.open(host_id, HostKeyPromptSink::RejectUnknown),
        )
        .await
        .expect("RejectUnknown must not hang")
        .expect_err("unknown host must fail with RejectUnknown");
        assert!(matches!(reject_err, SolariusError::SshProtocol(_)));
        assert!(vault.list_known_hosts().await.unwrap().is_empty());

        // First accepted TOFU open pins the host key
        let sftp_id = open_accepting_tofu(&manager, host_id).await;
        manager.close(sftp_id).await.unwrap();

        // Subsequent open with RejectUnknown succeeds because key is already pinned
        let sftp_id_2 = manager
            .open(host_id, HostKeyPromptSink::RejectUnknown)
            .await
            .expect("pinned host opens without prompting");
        manager.close(sftp_id_2).await.unwrap();

        // Rotate host key to simulate MITM
        server_handle.rotate_host_key();
        let mitm_err = manager
            .open(host_id, HostKeyPromptSink::RejectUnknown)
            .await
            .expect_err("expected HostKeyMismatch on rotated host key");
        assert!(
            matches!(mitm_err, SolariusError::HostKeyMismatch { .. }),
            "expected HostKeyMismatch, got {mitm_err:?}"
        );

        let known = vault.list_known_hosts().await.unwrap();
        assert_eq!(known.len(), 1);
        assert_eq!(known[0].fingerprint_sha256, original_fp);
    }

    #[tokio::test]
    async fn sftp_open_authenticates_with_private_key_and_rejects_locked_vault() {
        let private_key =
            PrivateKey::random(&mut TestOsRng, Algorithm::Ed25519).expect("generate key");
        let public_key = private_key.public_key().clone();
        let pem = private_key
            .to_openssh(russh::keys::ssh_key::LineEnding::LF)
            .expect("encode openssh key");

        let root_dir = tempfile::tempdir().expect("tempdir");
        let (addr, _server) = TestSftpServer::spawn(TestSftpServerConfig {
            root_dir: root_dir.path().to_path_buf(),
            username: "keyuser".to_string(),
            password: None,
            authorized_keys: vec![public_key],
            ..Default::default()
        })
        .await;

        let key_id = Uuid::new_v4();
        let (_vault_dir, vault, host_id) = setup_vault_with_host(
            &addr.ip().to_string(),
            addr.port(),
            "keyuser",
            HostAuthMethod::Key { key_id },
        )
        .await;

        vault
            .upsert_key(SshKeyEntry {
                id: key_id,
                label: "sftp-ed25519".to_string(),
                kind: SshKeyKind::PrivateKey {
                    pem_or_openssh: pem.to_string(),
                    passphrase: None,
                },
                created_at_utc: "2026-12-09T00:00:00Z".to_string(),
            })
            .await
            .expect("store key");

        let manager = SftpManager::new(Arc::clone(&vault), PendingHostKeyRegistry::new());
        let sftp_id = open_accepting_tofu(&manager, host_id).await;
        let entries = manager.list_dir(sftp_id, "/").await.expect("list root");
        assert!(entries.is_empty());
        manager.close(sftp_id).await.unwrap();

        vault.lock().await;
        let locked_err = manager
            .open(host_id, HostKeyPromptSink::RejectUnknown)
            .await
            .expect_err("expected VaultLocked");
        assert!(matches!(locked_err, SolariusError::VaultLocked));
    }

    #[tokio::test]
    async fn vault_lock_closes_all_sftp_sessions_and_cancels_inflight_open() {
        let root_dir = tempfile::tempdir().expect("tempdir");
        let (addr, _server) = TestSftpServer::spawn(TestSftpServerConfig {
            root_dir: root_dir.path().to_path_buf(),
            ..Default::default()
        })
        .await;

        let (_vault_dir, vault, host_id) = setup_vault_with_host(
            &addr.ip().to_string(),
            addr.port(),
            "testuser",
            HostAuthMethod::Password {
                password: "testpass".to_string(),
            },
        )
        .await;

        let manager = Arc::new(SftpManager::new(
            Arc::clone(&vault),
            PendingHostKeyRegistry::new(),
        ));
        let weak_mgr = Arc::downgrade(&manager);
        vault.register_lock_hook(move || {
            let weak = weak_mgr.clone();
            async move {
                if let Some(m) = weak.upgrade() {
                    m.close_all().await;
                }
            }
        });

        // 1. In-flight open awaiting TOFU confirmation is cancelled on vault lock
        let (tx, mut rx) = mpsc::unbounded_channel::<HostKeyPromptPayload>();
        let mgr_clone = Arc::clone(&manager);
        let open_task =
            tokio::spawn(async move { mgr_clone.open(host_id, HostKeyPromptSink::Mpsc(tx)).await });

        let prompt = tokio::time::timeout(Duration::from_secs(5), rx.recv())
            .await
            .expect("timed out waiting for TOFU prompt")
            .expect("prompt channel closed");

        vault.lock().await;

        let open_err = tokio::time::timeout(Duration::from_secs(5), open_task)
            .await
            .expect("open_task did not abort on vault lock")
            .expect("join open_task")
            .expect_err("expected VaultLocked");
        assert!(matches!(open_err, SolariusError::VaultLocked));
        assert!(matches!(
            manager.accept_host_key(prompt.request_id, true),
            Err(SolariusError::InvalidInput(_))
        ));

        // 2. Active session is torn down on vault lock
        vault
            .unlock_with_password("test-master-password")
            .await
            .expect("unlock");
        assert!(vault.list_known_hosts().await.unwrap().is_empty());

        let sftp_id = open_accepting_tofu(&manager, host_id).await;
        vault.lock().await;

        let err = manager
            .list_dir(sftp_id, "/")
            .await
            .expect_err("expected SessionNotFound after vault lock");
        assert!(matches!(err, SolariusError::SessionNotFound(id) if id == sftp_id));
    }

    #[tokio::test]
    async fn sftp_open_rejects_bad_password_missing_host_and_root_mutations() {
        let root_dir = tempfile::tempdir().expect("tempdir");
        let (addr, _server) = TestSftpServer::spawn(TestSftpServerConfig {
            root_dir: root_dir.path().to_path_buf(),
            username: "testuser".to_string(),
            password: Some("correct-pass".to_string()),
            ..Default::default()
        })
        .await;

        let (_vault_dir, vault, bad_host_id) = setup_vault_with_host(
            &addr.ip().to_string(),
            addr.port(),
            "testuser",
            HostAuthMethod::Password {
                password: "wrong-pass".to_string(),
            },
        )
        .await;

        let manager = SftpManager::new(Arc::clone(&vault), PendingHostKeyRegistry::new());

        let missing_err = manager
            .open(Uuid::new_v4(), HostKeyPromptSink::RejectUnknown)
            .await
            .expect_err("expected InvalidInput for unknown host_id");
        assert!(matches!(missing_err, SolariusError::InvalidInput(_)));

        let (tx, mut rx) = mpsc::unbounded_channel::<HostKeyPromptPayload>();
        let pending = manager.pending_host_keys().clone();
        let acceptor = tokio::spawn(async move {
            if let Some(payload) = rx.recv().await {
                let _ = pending.resolve(payload.request_id, true);
            }
        });
        let auth_err = manager
            .open(bad_host_id, HostKeyPromptSink::Mpsc(tx))
            .await
            .expect_err("expected SshAuthFailed");
        let _ = acceptor.await;
        assert!(matches!(auth_err, SolariusError::SshAuthFailed(_)));

        // Re-save valid password and verify root "/" mkdir/delete rejection
        vault
            .upsert_host(HostEntry {
                id: bad_host_id,
                group_id: None,
                label: "Valid Host".to_string(),
                hostname: addr.ip().to_string(),
                port: addr.port(),
                username: "testuser".to_string(),
                auth: HostAuthMethod::Password {
                    password: "correct-pass".to_string(),
                },
                notes: String::new(),
                tags: Vec::new(),
                metrics_url: None,
            })
            .await
            .unwrap();
        let sftp_id = manager
            .open(bad_host_id, HostKeyPromptSink::RejectUnknown)
            .await
            .unwrap();
        assert!(matches!(
            manager.mkdir(sftp_id, "/").await,
            Err(SolariusError::InvalidInput(_))
        ));
        assert!(matches!(
            manager.delete(sftp_id, "/").await,
            Err(SolariusError::InvalidInput(_))
        ));
        manager.close(sftp_id).await.unwrap();
    }

    #[tokio::test]
    async fn test_server_blocks_jail_escape_and_supports_delayed_rw() {
        let outside_dir = tempfile::tempdir().expect("outside tempdir");
        let outside_file = outside_dir.path().join("secret.txt");
        std::fs::write(&outside_file, b"top-secret").expect("write outside");

        let root_dir = tempfile::tempdir().expect("jail tempdir");
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&outside_file, root_dir.path().join("escape-file"))
                .expect("create escape symlink");
            std::os::unix::fs::symlink(outside_dir.path(), root_dir.path().join("escape-dir"))
                .expect("create escape dir symlink");
        }

        let (addr, _server) = TestSftpServer::spawn(TestSftpServerConfig {
            root_dir: root_dir.path().to_path_buf(),
            read_chunk_delay: Some(Duration::from_millis(20)),
            ..Default::default()
        })
        .await;

        let (_vault_dir, vault, host_id) = setup_vault_with_host(
            &addr.ip().to_string(),
            addr.port(),
            "testuser",
            HostAuthMethod::Password {
                password: "testpass".to_string(),
            },
        )
        .await;

        let manager = SftpManager::new(vault, PendingHostKeyRegistry::new());
        let sftp_id = open_accepting_tofu(&manager, host_id).await;

        #[cfg(unix)]
        {
            let err = manager
                .list_dir(sftp_id, "/escape-dir")
                .await
                .expect_err("symlink outside jail must be rejected");
            assert!(matches!(err, SolariusError::SftpPermissionDenied(_)));
        }

        let sftp = manager.get_sftp(sftp_id).await.unwrap();
        let payload = b"Solarius SFTP streaming test payload \xF0\x9F\xA6\x80";
        sftp.write("/stream şğı.bin", payload)
            .await
            .expect("write payload");

        let start = tokio::time::Instant::now();
        let read_back = sftp.read("/stream şğı.bin").await.expect("read payload");
        assert!(start.elapsed() >= Duration::from_millis(15));
        assert_eq!(read_back, payload);

        #[cfg(unix)]
        {
            let err = sftp
                .read("/escape-file")
                .await
                .expect_err("reading symlink pointing outside jail must fail");
            assert!(matches!(
                super::map_sftp_error(Some("/escape-file"), err),
                SolariusError::SftpPermissionDenied(_)
            ));
        }

        manager.close(sftp_id).await.unwrap();
    }
}
