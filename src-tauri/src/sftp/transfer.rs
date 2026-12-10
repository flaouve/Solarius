use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use russh_sftp::client::error::Error as SftpClientError;
use russh_sftp::protocol::StatusCode;
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use super::{map_sftp_error, resolve_remote_path, SftpManager, DISCONNECT_TIMEOUT};
use crate::error::SolariusError;

/// Chunk size (64 KiB) used for streaming SFTP uploads and downloads.
pub const CHUNK_SIZE: usize = 65_536;

/// Direction of a streaming SFTP file transfer.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TransferDirection {
    Upload,
    Download,
}

/// Incremental progress update emitted during an SFTP file transfer.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TransferProgress {
    pub transfer_id: Uuid,
    pub direction: TransferDirection,
    pub bytes_transferred: u64,
    pub total_bytes: Option<u64>,
    pub done: bool,
}

/// Sink abstracting Tauri IPC channels and offline `mpsc` test channels for transfer progress.
#[derive(Clone)]
pub enum TransferProgressSink {
    /// Production Tauri v2 streaming channel.
    Tauri(tauri::ipc::Channel<TransferProgress>),
    /// Unbounded `mpsc` sender for offline unit/integration tests.
    Mpsc(mpsc::UnboundedSender<TransferProgress>),
}

impl From<tauri::ipc::Channel<TransferProgress>> for TransferProgressSink {
    fn from(channel: tauri::ipc::Channel<TransferProgress>) -> Self {
        Self::Tauri(channel)
    }
}

impl From<mpsc::UnboundedSender<TransferProgress>> for TransferProgressSink {
    fn from(sender: mpsc::UnboundedSender<TransferProgress>) -> Self {
        Self::Mpsc(sender)
    }
}

impl TransferProgressSink {
    /// Forwards a [`TransferProgress`] event to the underlying sink, ignoring closed receivers.
    pub fn send(&self, progress: TransferProgress) {
        match self {
            Self::Tauri(channel) => {
                let _ = channel.send(progress);
            }
            Self::Mpsc(tx) => {
                let _ = tx.send(progress);
            }
        }
    }
}

pub(crate) struct ActiveTransfer {
    pub(crate) sftp_id: Uuid,
    pub(crate) cancel: CancellationToken,
}

struct TransferGuard {
    transfers: Arc<Mutex<HashMap<Uuid, ActiveTransfer>>>,
    transfer_id: Uuid,
}

impl Drop for TransferGuard {
    fn drop(&mut self) {
        let mut guard = self
            .transfers
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.remove(&self.transfer_id);
    }
}

struct PartFileHandle {
    file: Option<tokio::fs::File>,
    part_path: PathBuf,
    armed: bool,
}

impl PartFileHandle {
    fn new(file: tokio::fs::File, part_path: PathBuf) -> Self {
        Self {
            file: Some(file),
            part_path,
            armed: true,
        }
    }

    fn file_mut(&mut self) -> &mut tokio::fs::File {
        self.file.as_mut().expect("part file handle must be open")
    }

    async fn cleanup(mut self) {
        drop(self.file.take());
        if self.armed {
            let _ = tokio::fs::remove_file(&self.part_path).await;
            self.armed = false;
        }
    }

    async fn commit(mut self, local_path: &Path) -> Result<(), SolariusError> {
        let mut file = self
            .file
            .take()
            .ok_or_else(|| SolariusError::Internal("missing .part file handle".to_string()))?;

        if let Err(err) = file.flush().await {
            drop(file);
            self.cleanup().await;
            return Err(SolariusError::Io(err.to_string()));
        }
        if let Err(err) = file.sync_all().await {
            drop(file);
            self.cleanup().await;
            return Err(SolariusError::Io(err.to_string()));
        }
        drop(file);

        if let Err(err) = tokio::fs::rename(&self.part_path, local_path).await {
            self.cleanup().await;
            return Err(SolariusError::Io(err.to_string()));
        }
        self.armed = false;
        Ok(())
    }
}

impl Drop for PartFileHandle {
    fn drop(&mut self) {
        drop(self.file.take());
        if self.armed {
            let _ = std::fs::remove_file(&self.part_path);
        }
    }
}

impl SftpManager {
    fn register_transfer(
        &self,
        sftp_id: Uuid,
        transfer_id: Uuid,
        cancel: CancellationToken,
    ) -> Result<TransferGuard, SolariusError> {
        let mut guard = self
            .transfers
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if guard.contains_key(&transfer_id) {
            return Err(SolariusError::InvalidInput(format!(
                "transfer {transfer_id} is already active"
            )));
        }
        guard.insert(transfer_id, ActiveTransfer { sftp_id, cancel });
        Ok(TransferGuard {
            transfers: Arc::clone(&self.transfers),
            transfer_id,
        })
    }

    /// Streams a local file to `remote_path` in 64 KiB chunks while emitting progress events.
    pub async fn upload_file(
        &self,
        sftp_id: Uuid,
        local_path: &Path,
        remote_path: &str,
        transfer_id: Option<Uuid>,
        sink: TransferProgressSink,
    ) -> Result<Uuid, SolariusError> {
        self.vault.ensure_unlocked().await?;
        validate_local_file_path(local_path)?;

        let mut local_file = tokio::fs::File::open(local_path)
            .await
            .map_err(|err| SolariusError::Io(err.to_string()))?;
        let local_meta = local_file
            .metadata()
            .await
            .map_err(|err| SolariusError::Io(err.to_string()))?;
        if local_meta.is_dir() {
            return Err(SolariusError::InvalidInput(
                "local path must refer to a file, not a directory".to_string(),
            ));
        }
        let total_bytes = Some(local_meta.len());

        let (sftp, session_cancel) = self.get_sftp_with_cancel(sftp_id).await?;
        let remote_norm = resolve_remote_path(&sftp, remote_path).await?;
        if remote_norm == "/" {
            return Err(SolariusError::InvalidInput(
                "remote path cannot be '/'".to_string(),
            ));
        }

        match sftp.metadata(remote_norm.as_str()).await {
            Ok(meta) if meta.is_dir() => {
                return Err(SolariusError::InvalidInput(format!(
                    "remote path '{remote_norm}' is a directory"
                )));
            }
            Err(err)
                if matches!(
                    err,
                    SftpClientError::Status(ref status)
                        if status.status_code == StatusCode::PermissionDenied
                ) =>
            {
                return Err(map_sftp_error(Some(&remote_norm), err));
            }
            _ => {}
        }

        self.vault.ensure_unlocked().await?;
        if session_cancel.is_cancelled() {
            return Err(SolariusError::SessionNotFound(sftp_id));
        }

        let transfer_id = transfer_id.unwrap_or_else(Uuid::new_v4);
        let transfer_cancel = session_cancel.child_token();
        let _transfer_guard = self.register_transfer(sftp_id, transfer_id, transfer_cancel.clone())?;

        sink.send(TransferProgress {
            transfer_id,
            direction: TransferDirection::Upload,
            bytes_transferred: 0,
            total_bytes,
            done: false,
        });

        let mut remote_file = tokio::select! {
            biased;
            _ = transfer_cancel.cancelled() => return Err(SolariusError::TransferCancelled),
            res = sftp.create(remote_norm.as_str()) => {
                res.map_err(|err| map_sftp_error(Some(&remote_norm), err))?
            }
        };

        let mut buf = vec![0u8; CHUNK_SIZE];
        let mut bytes_transferred = 0u64;

        loop {
            let n = tokio::select! {
                biased;
                _ = transfer_cancel.cancelled() => {
                    drop(remote_file);
                    return Err(SolariusError::TransferCancelled);
                }
                res = local_file.read(&mut buf) => {
                    res.map_err(|err| SolariusError::Io(err.to_string()))?
                }
            };
            if n == 0 {
                break;
            }

            tokio::select! {
                biased;
                _ = transfer_cancel.cancelled() => {
                    drop(remote_file);
                    return Err(SolariusError::TransferCancelled);
                }
                res = remote_file.write_all(&buf[..n]) => {
                    if let Err(err) = res {
                        drop(remote_file);
                        return Err(map_sftp_io_error(&remote_norm, err));
                    }
                }
            }

            bytes_transferred = bytes_transferred.saturating_add(n as u64);
            sink.send(TransferProgress {
                transfer_id,
                direction: TransferDirection::Upload,
                bytes_transferred,
                total_bytes,
                done: false,
            });
        }

        tokio::select! {
            biased;
            _ = transfer_cancel.cancelled() => {
                drop(remote_file);
                return Err(SolariusError::TransferCancelled);
            }
            res = remote_file.flush() => {
                if let Err(err) = res {
                    drop(remote_file);
                    return Err(map_sftp_io_error(&remote_norm, err));
                }
            }
        }

        tokio::select! {
            biased;
            _ = transfer_cancel.cancelled() => return Err(SolariusError::TransferCancelled),
            res = remote_file.close() => {
                res.map_err(|err| map_sftp_io_error(&remote_norm, err))?;
            }
        }

        sink.send(TransferProgress {
            transfer_id,
            direction: TransferDirection::Upload,
            bytes_transferred,
            total_bytes,
            done: true,
        });

        Ok(transfer_id)
    }

    /// Streams a remote file to `<local_path>.part` in 64 KiB chunks, then flushes, syncs, and
    /// atomically renames to `local_path` upon completion; removes `.part` on error or cancellation.
    pub async fn download_file(
        &self,
        sftp_id: Uuid,
        remote_path: &str,
        local_path: &Path,
        transfer_id: Option<Uuid>,
        sink: TransferProgressSink,
    ) -> Result<Uuid, SolariusError> {
        self.vault.ensure_unlocked().await?;
        let part_path = validate_local_destination(local_path).await?;

        let (sftp, session_cancel) = self.get_sftp_with_cancel(sftp_id).await?;
        let remote_norm = resolve_remote_path(&sftp, remote_path).await?;
        if remote_norm == "/" {
            return Err(SolariusError::InvalidInput(
                "remote path cannot be '/'".to_string(),
            ));
        }

        let meta = sftp
            .metadata(remote_norm.as_str())
            .await
            .map_err(|err| map_sftp_error(Some(&remote_norm), err))?;
        if meta.is_dir() {
            return Err(SolariusError::InvalidInput(format!(
                "remote path '{remote_norm}' is a directory"
            )));
        }
        let total_bytes = meta.size;

        self.vault.ensure_unlocked().await?;
        if session_cancel.is_cancelled() {
            return Err(SolariusError::SessionNotFound(sftp_id));
        }

        let transfer_id = transfer_id.unwrap_or_else(Uuid::new_v4);
        let transfer_cancel = session_cancel.child_token();
        let _transfer_guard = self.register_transfer(sftp_id, transfer_id, transfer_cancel.clone())?;

        sink.send(TransferProgress {
            transfer_id,
            direction: TransferDirection::Download,
            bytes_transferred: 0,
            total_bytes,
            done: false,
        });

        let mut remote_file = tokio::select! {
            biased;
            _ = transfer_cancel.cancelled() => return Err(SolariusError::TransferCancelled),
            res = sftp.open(remote_norm.as_str()) => {
                res.map_err(|err| map_sftp_error(Some(&remote_norm), err))?
            }
        };

        if transfer_cancel.is_cancelled() {
            drop(remote_file);
            return Err(SolariusError::TransferCancelled);
        }

        let open_part = tokio::fs::OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(true)
            .open(&part_path)
            .await
            .map_err(|err| SolariusError::Io(err.to_string()))?;
        let mut part_handle = PartFileHandle::new(open_part, part_path);

        if transfer_cancel.is_cancelled() {
            part_handle.cleanup().await;
            drop(remote_file);
            return Err(SolariusError::TransferCancelled);
        }

        let mut buf = vec![0u8; CHUNK_SIZE];
        let mut bytes_transferred = 0u64;

        loop {
            let n = tokio::select! {
                biased;
                _ = transfer_cancel.cancelled() => {
                    part_handle.cleanup().await;
                    drop(remote_file);
                    return Err(SolariusError::TransferCancelled);
                }
                res = remote_file.read(&mut buf) => {
                    match res {
                        Ok(n) => n,
                        Err(err) => {
                            part_handle.cleanup().await;
                            drop(remote_file);
                            return Err(map_sftp_io_error(&remote_norm, err));
                        }
                    }
                }
            };

            if n == 0 {
                break;
            }

            if let Err(err) = part_handle.file_mut().write_all(&buf[..n]).await {
                part_handle.cleanup().await;
                drop(remote_file);
                return Err(SolariusError::Io(err.to_string()));
            }

            bytes_transferred = bytes_transferred.saturating_add(n as u64);
            sink.send(TransferProgress {
                transfer_id,
                direction: TransferDirection::Download,
                bytes_transferred,
                total_bytes,
                done: false,
            });
        }

        let close_cancelled = tokio::select! {
            biased;
            _ = transfer_cancel.cancelled() => true,
            _ = tokio::time::timeout(DISCONNECT_TIMEOUT, remote_file.close()) => false,
        };

        if close_cancelled || transfer_cancel.is_cancelled() {
            part_handle.cleanup().await;
            return Err(SolariusError::TransferCancelled);
        }

        part_handle.commit(local_path).await?;

        sink.send(TransferProgress {
            transfer_id,
            direction: TransferDirection::Download,
            bytes_transferred,
            total_bytes: total_bytes.or(Some(bytes_transferred)),
            done: true,
        });

        Ok(transfer_id)
    }

    /// Cancels an active file transfer by `transfer_id`. Returns `true` if an active, uncancelled
    /// transfer was found and cancelled.
    pub fn cancel_transfer(&self, transfer_id: Uuid) -> bool {
        let guard = self
            .transfers
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let Some(entry) = guard.get(&transfer_id) else {
            return false;
        };
        if entry.cancel.is_cancelled() {
            return false;
        }
        entry.cancel.cancel();
        true
    }
}

fn build_part_path(local_path: &Path) -> PathBuf {
    let mut os = local_path.as_os_str().to_os_string();
    os.push(".part");
    PathBuf::from(os)
}

fn validate_local_file_path(local_path: &Path) -> Result<(), SolariusError> {
    if local_path.as_os_str().is_empty() {
        return Err(SolariusError::InvalidInput(
            "local path cannot be empty".to_string(),
        ));
    }
    let lossy = local_path.to_string_lossy();
    if lossy.contains('\0') {
        return Err(SolariusError::InvalidInput(
            "local path cannot contain NUL bytes".to_string(),
        ));
    }
    if lossy.ends_with('/') || lossy.ends_with('\\') || local_path.file_name().is_none() {
        return Err(SolariusError::InvalidInput(
            "local path must refer to a file, not a directory".to_string(),
        ));
    }
    Ok(())
}

async fn validate_local_destination(local_path: &Path) -> Result<PathBuf, SolariusError> {
    validate_local_file_path(local_path)?;
    if let Ok(meta) = tokio::fs::metadata(local_path).await {
        if meta.is_dir() {
            return Err(SolariusError::InvalidInput(
                "local destination must be a file path, not a directory".to_string(),
            ));
        }
    }
    let part_path = build_part_path(local_path);
    if let Ok(meta) = tokio::fs::metadata(&part_path).await {
        if meta.is_dir() {
            return Err(SolariusError::InvalidInput(
                "temporary .part path is a directory".to_string(),
            ));
        }
    }
    Ok(part_path)
}

fn map_sftp_io_error(path: &str, err: std::io::Error) -> SolariusError {
    if let Some(sftp_err) = err.get_ref().and_then(|inner| inner.downcast_ref::<SftpClientError>())
    {
        return map_sftp_error(Some(path), sftp_err.clone());
    }
    SolariusError::SftpError(err.to_string())
}

#[cfg(test)]
mod tests {
    use std::path::{Path, PathBuf};
    use std::sync::Arc;
    use std::time::Duration;

    use tokio::sync::mpsc;
    use uuid::Uuid;

    use super::{
        build_part_path, TransferDirection, TransferProgress, TransferProgressSink, CHUNK_SIZE,
    };
    use crate::error::SolariusError;
    use crate::security_key::mock::MockSecurityKeyProvider;
    use crate::sftp::test_server::{TestSftpServer, TestSftpServerConfig};
    use crate::sftp::{HostKeyPromptSink, SftpManager};
    use crate::ssh::known_hosts::{HostKeyPromptPayload, PendingHostKeyRegistry};
    use crate::vault::manager::VaultManager;
    use crate::vault::models::{HostAuthMethod, HostEntry};

    async fn setup_vault_with_host(
        hostname: &str,
        port: u16,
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
                label: "SFTP Transfer Host".to_string(),
                hostname: hostname.to_string(),
                port,
                username: "testuser".to_string(),
                auth: HostAuthMethod::Password {
                    password: "testpass".to_string(),
                },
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
        acceptor.abort();
        sftp_id
    }

    fn make_deterministic_payload(len: usize) -> Vec<u8> {
        (0..len).map(|i| ((i * 31 + 17) % 251) as u8).collect()
    }

    #[test]
    fn build_part_path_appends_part_without_replacing_extension() {
        assert_eq!(
            build_part_path(Path::new("/tmp/archive.tar.gz")),
            PathBuf::from("/tmp/archive.tar.gz.part")
        );
        assert_eq!(
            build_part_path(Path::new("/tmp/README")),
            PathBuf::from("/tmp/README.part")
        );
        assert_eq!(
            build_part_path(Path::new("/tmp/rapor şğıöü.txt")),
            PathBuf::from("/tmp/rapor şğıöü.txt.part")
        );
    }

    #[tokio::test]
    async fn upload_and_download_stream_accurately_and_cancel_cleans_part_file() {
        let root_dir = tempfile::tempdir().expect("sftp root tempdir");
        let local_dir = tempfile::tempdir().expect("local tempdir");

        let (addr, _server) = TestSftpServer::spawn(TestSftpServerConfig {
            root_dir: root_dir.path().to_path_buf(),
            read_chunk_delay: Some(Duration::from_millis(80)),
            ..Default::default()
        })
        .await;

        let (_vault_dir, vault, host_id) =
            setup_vault_with_host(&addr.ip().to_string(), addr.port()).await;
        let manager = Arc::new(SftpManager::new(vault, PendingHostKeyRegistry::new()));
        let sftp_id = open_accepting_tofu(&manager, host_id).await;

        let payload = make_deterministic_payload(512 * 1024);
        let local_src = local_dir.path().join("yerel yükleme şğıöü 2026.bin");
        std::fs::write(&local_src, &payload).expect("write local src");

        manager
            .mkdir(sftp_id, "/uzak klasör şğı")
            .await
            .expect("mkdir utf8");
        let remote_path = "/uzak klasör şğı/dosya şğıöü 2026.tar.gz";

        let (up_tx, mut up_rx) = mpsc::unbounded_channel::<TransferProgress>();
        let upload_id = manager
            .upload_file(
                sftp_id,
                &local_src,
                remote_path,
                None,
                TransferProgressSink::Mpsc(up_tx),
            )
            .await
            .expect("upload_file");

        let mut up_events = Vec::new();
        while let Ok(ev) = up_rx.try_recv() {
            up_events.push(ev);
        }
        assert!(up_events.len() >= 2);
        assert_eq!(up_events[0].transfer_id, upload_id);
        assert_eq!(up_events[0].direction, TransferDirection::Upload);
        assert_eq!(up_events[0].bytes_transferred, 0);
        assert_eq!(up_events[0].total_bytes, Some(payload.len() as u64));
        assert!(!up_events[0].done);

        for pair in up_events.windows(2) {
            assert!(pair[1].bytes_transferred >= pair[0].bytes_transferred);
            assert!(pair[1].bytes_transferred - pair[0].bytes_transferred <= CHUNK_SIZE as u64);
        }
        let last_up = up_events.last().unwrap();
        assert_eq!(last_up.bytes_transferred, payload.len() as u64);
        assert_eq!(last_up.total_bytes, Some(payload.len() as u64));
        assert!(last_up.done);

        let server_bytes =
            std::fs::read(root_dir.path().join("uzak klasör şğı/dosya şğıöü 2026.tar.gz"))
                .expect("read uploaded file on server");
        assert_eq!(server_bytes, payload);

        // Start download to local_dest and cancel mid-flight via cancel_transfer(id).
        let local_dest = local_dir.path().join("hedef dosya şğıöü.tar.gz");
        let part_path = local_dir.path().join("hedef dosya şğıöü.tar.gz.part");
        let cancel_id = Uuid::new_v4();

        let (dl_tx, mut dl_rx) = mpsc::unbounded_channel::<TransferProgress>();
        let mgr_clone = Arc::clone(&manager);
        let dest_clone = local_dest.clone();
        let dl_task = tokio::spawn(async move {
            mgr_clone
                .download_file(
                    sftp_id,
                    remote_path,
                    &dest_clone,
                    Some(cancel_id),
                    TransferProgressSink::Mpsc(dl_tx),
                )
                .await
        });

        let mut saw_chunk = false;
        while let Some(ev) = tokio::time::timeout(Duration::from_secs(5), dl_rx.recv())
            .await
            .expect("timed out waiting for download progress")
        {
            assert_eq!(ev.transfer_id, cancel_id);
            assert_eq!(ev.direction, TransferDirection::Download);
            if ev.bytes_transferred > 0 && !ev.done {
                saw_chunk = true;
                assert!(manager.cancel_transfer(cancel_id));
                assert!(!manager.cancel_transfer(cancel_id));
                break;
            }
        }
        assert!(saw_chunk, "must observe at least one chunk before cancel");

        let dl_err = tokio::time::timeout(Duration::from_secs(5), dl_task)
            .await
            .expect("download task must exit promptly on cancel")
            .expect("join dl_task")
            .expect_err("expected TransferCancelled");
        assert!(matches!(dl_err, SolariusError::TransferCancelled));
        assert!(!local_dest.exists(), "local_dest must not exist");
        assert!(!part_path.exists(), "local_dest.part must be removed");

        // Session must remain usable after cancellation.
        let listed = manager
            .list_dir(sftp_id, "/uzak klasör şğı")
            .await
            .expect("session stays open after cancel");
        assert_eq!(listed.len(), 1);
        manager.close(sftp_id).await.unwrap();
    }

    #[tokio::test]
    async fn download_completes_utf8_spaced_file_and_empty_file_cleanly() {
        let root_dir = tempfile::tempdir().expect("sftp root tempdir");
        let local_dir = tempfile::tempdir().expect("local tempdir");

        let payload = make_deterministic_payload(300 * 1024 + 137);
        let remote_name = "rapor şğıöü 2026.tar.gz";
        std::fs::write(root_dir.path().join(remote_name), &payload).expect("seed remote file");
        std::fs::write(root_dir.path().join("boş şğı.txt"), b"").expect("seed empty file");

        let (addr, _server) = TestSftpServer::spawn(TestSftpServerConfig {
            root_dir: root_dir.path().to_path_buf(),
            ..Default::default()
        })
        .await;

        let (_vault_dir, vault, host_id) =
            setup_vault_with_host(&addr.ip().to_string(), addr.port()).await;
        let manager = SftpManager::new(vault, PendingHostKeyRegistry::new());
        let sftp_id = open_accepting_tofu(&manager, host_id).await;

        let local_dest = local_dir.path().join("indirilen şğıöü.tar.gz");
        let part_path = build_part_path(&local_dest);
        let (tx, mut rx) = mpsc::unbounded_channel::<TransferProgress>();
        let dl_id = manager
            .download_file(
                sftp_id,
                &format!("/{remote_name}"),
                &local_dest,
                None,
                TransferProgressSink::Mpsc(tx),
            )
            .await
            .expect("download_file");

        let mut events = Vec::new();
        while let Ok(ev) = rx.try_recv() {
            events.push(ev);
        }
        assert!(events.len() >= 2);
        let last = events.last().unwrap();
        assert_eq!(last.transfer_id, dl_id);
        assert_eq!(last.direction, TransferDirection::Download);
        assert_eq!(last.bytes_transferred, payload.len() as u64);
        assert_eq!(last.total_bytes, Some(payload.len() as u64));
        assert!(last.done);

        assert!(!part_path.exists());
        assert_eq!(std::fs::read(&local_dest).unwrap(), payload);

        // 0-byte file download
        let empty_dest = local_dir.path().join("empty şğı.txt");
        let (etx, mut erx) = mpsc::unbounded_channel::<TransferProgress>();
        let empty_id = manager
            .download_file(
                sftp_id,
                "/boş şğı.txt",
                &empty_dest,
                None,
                TransferProgressSink::Mpsc(etx),
            )
            .await
            .expect("empty download");
        let mut empty_events = Vec::new();
        while let Ok(ev) = erx.try_recv() {
            empty_events.push(ev);
        }
        assert_eq!(empty_events.len(), 2);
        assert_eq!(empty_events[0].transfer_id, empty_id);
        assert!(!empty_events[0].done);
        assert_eq!(empty_events[1].bytes_transferred, 0);
        assert_eq!(empty_events[1].total_bytes, Some(0));
        assert!(empty_events[1].done);
        assert_eq!(std::fs::read(&empty_dest).unwrap(), b"");
        assert!(!build_part_path(&empty_dest).exists());

        manager.close(sftp_id).await.unwrap();
    }

    #[tokio::test]
    async fn permission_denied_download_and_upload_leave_no_part_file_and_preserve_session() {
        let root_dir = tempfile::tempdir().expect("sftp root tempdir");
        let local_dir = tempfile::tempdir().expect("local tempdir");

        let denied_dir = root_dir.path().join("denied");
        std::fs::create_dir(&denied_dir).expect("create denied dir");
        std::fs::write(denied_dir.join("secret.bin"), b"top-secret").expect("write denied file");

        let unreadable_file = root_dir.path().join("no-read.bin");
        std::fs::write(&unreadable_file, b"cant-read").expect("write unreadable file");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&unreadable_file, std::fs::Permissions::from_mode(0o000))
                .expect("chmod 000");
        }

        let (addr, _server) = TestSftpServer::spawn(TestSftpServerConfig {
            root_dir: root_dir.path().to_path_buf(),
            denied_paths: vec!["/denied".to_string()],
            ..Default::default()
        })
        .await;

        let (_vault_dir, vault, host_id) =
            setup_vault_with_host(&addr.ip().to_string(), addr.port()).await;
        let manager = SftpManager::new(vault, PendingHostKeyRegistry::new());
        let sftp_id = open_accepting_tofu(&manager, host_id).await;

        // 1. Denied by virtual denied_paths
        let dest1 = local_dir.path().join("secret.bin");
        let (tx1, _rx1) = mpsc::unbounded_channel();
        let err1 = manager
            .download_file(
                sftp_id,
                "/denied/secret.bin",
                &dest1,
                None,
                TransferProgressSink::Mpsc(tx1),
            )
            .await
            .expect_err("expected SftpPermissionDenied");
        assert!(matches!(err1, SolariusError::SftpPermissionDenied(_)));
        assert!(!dest1.exists());
        assert!(!build_part_path(&dest1).exists());

        // 2. Denied at open time (0o000 mode after metadata succeeds)
        #[cfg(unix)]
        {
            let dest2 = local_dir.path().join("no-read.bin");
            let (tx2, _rx2) = mpsc::unbounded_channel();
            let err2 = manager
                .download_file(
                    sftp_id,
                    "/no-read.bin",
                    &dest2,
                    None,
                    TransferProgressSink::Mpsc(tx2),
                )
                .await
                .expect_err("expected SftpPermissionDenied for 0o000 file");
            assert!(matches!(err2, SolariusError::SftpPermissionDenied(_)));
            assert!(!dest2.exists());
            assert!(!build_part_path(&dest2).exists());
        }

        // 3. Denied upload
        let src = local_dir.path().join("local.bin");
        std::fs::write(&src, b"upload-data").unwrap();
        let (tx3, _rx3) = mpsc::unbounded_channel();
        let err3 = manager
            .upload_file(
                sftp_id,
                &src,
                "/denied/upload.bin",
                None,
                TransferProgressSink::Mpsc(tx3),
            )
            .await
            .expect_err("expected SftpPermissionDenied on upload");
        assert!(matches!(err3, SolariusError::SftpPermissionDenied(_)));

        // Session stays alive
        let entries = manager.list_dir(sftp_id, "/").await.expect("session alive");
        assert!(!entries.is_empty());

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ =
                std::fs::set_permissions(&unreadable_file, std::fs::Permissions::from_mode(0o644));
        }
        manager.close(sftp_id).await.unwrap();
    }

    #[tokio::test]
    async fn vault_lock_mid_transfer_and_close_session_cancel_active_transfer() {
        let root_dir = tempfile::tempdir().expect("sftp root tempdir");
        let local_dir = tempfile::tempdir().expect("local tempdir");
        let payload = make_deterministic_payload(512 * 1024);
        std::fs::write(root_dir.path().join("big.bin"), &payload).expect("write big.bin");

        let (addr, _server) = TestSftpServer::spawn(TestSftpServerConfig {
            root_dir: root_dir.path().to_path_buf(),
            read_chunk_delay: Some(Duration::from_millis(80)),
            ..Default::default()
        })
        .await;

        let (_vault_dir, vault, host_id) =
            setup_vault_with_host(&addr.ip().to_string(), addr.port()).await;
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

        let sftp_id = open_accepting_tofu(&manager, host_id).await;

        // 1. Vault lock mid-transfer cancels download and removes .part
        let dest1 = local_dir.path().join("lock-abort.bin");
        let (tx1, mut rx1) = mpsc::unbounded_channel::<TransferProgress>();
        let mgr1 = Arc::clone(&manager);
        let d1 = dest1.clone();
        let task1 = tokio::spawn(async move {
            mgr1.download_file(
                sftp_id,
                "/big.bin",
                &d1,
                None,
                TransferProgressSink::Mpsc(tx1),
            )
            .await
        });

        while let Some(ev) = tokio::time::timeout(Duration::from_secs(5), rx1.recv())
            .await
            .expect("progress timeout")
        {
            if ev.bytes_transferred > 0 {
                vault.lock().await;
                break;
            }
        }
        let err1 = tokio::time::timeout(Duration::from_secs(5), task1)
            .await
            .expect("task1 finish")
            .expect("join task1")
            .expect_err("expected TransferCancelled on vault lock");
        assert!(
            matches!(err1, SolariusError::TransferCancelled),
            "expected TransferCancelled on vault lock, got {err1:?}"
        );
        assert!(!dest1.exists());
        assert!(!build_part_path(&dest1).exists());

        // 2. Starting transfer while locked returns VaultLocked
        let (tx_locked, _rx_locked) = mpsc::unbounded_channel();
        let err_locked = manager
            .download_file(
                sftp_id,
                "/big.bin",
                &dest1,
                None,
                TransferProgressSink::Mpsc(tx_locked),
            )
            .await
            .expect_err("expected VaultLocked");
        assert!(matches!(err_locked, SolariusError::VaultLocked));

        // 3. Unlock, open session, close(sftp_id) mid-transfer cancels transfer
        vault
            .unlock_with_password("test-master-password")
            .await
            .expect("unlock");
        let sftp_id_2 = open_accepting_tofu(&manager, host_id).await;

        let dest2 = local_dir.path().join("close-abort.bin");
        let (tx2, mut rx2) = mpsc::unbounded_channel::<TransferProgress>();
        let mgr2 = Arc::clone(&manager);
        let d2 = dest2.clone();
        let task2 = tokio::spawn(async move {
            mgr2.download_file(
                sftp_id_2,
                "/big.bin",
                &d2,
                None,
                TransferProgressSink::Mpsc(tx2),
            )
            .await
        });

        while let Some(ev) = tokio::time::timeout(Duration::from_secs(5), rx2.recv())
            .await
            .expect("progress timeout")
        {
            if ev.bytes_transferred > 0 {
                manager.close(sftp_id_2).await.expect("close session");
                break;
            }
        }
        let err2 = tokio::time::timeout(Duration::from_secs(5), task2)
            .await
            .expect("task2 finish")
            .expect("join task2")
            .expect_err("expected TransferCancelled on session close");
        assert!(
            matches!(err2, SolariusError::TransferCancelled),
            "expected TransferCancelled on session close, got {err2:?}"
        );
        assert!(!dest2.exists());
        assert!(!build_part_path(&dest2).exists());
    }

    #[tokio::test]
    async fn transfer_rejects_invalid_paths_duplicate_id_and_missing_session() {
        let root_dir = tempfile::tempdir().expect("sftp root tempdir");
        let local_dir = tempfile::tempdir().expect("local tempdir");
        let payload = make_deterministic_payload(512 * 1024);
        std::fs::write(root_dir.path().join("big.bin"), &payload).unwrap();
        std::fs::create_dir(root_dir.path().join("subdir")).unwrap();

        let (addr, _server) = TestSftpServer::spawn(TestSftpServerConfig {
            root_dir: root_dir.path().to_path_buf(),
            read_chunk_delay: Some(Duration::from_millis(80)),
            ..Default::default()
        })
        .await;

        let (_vault_dir, vault, host_id) =
            setup_vault_with_host(&addr.ip().to_string(), addr.port()).await;
        let manager = Arc::new(SftpManager::new(vault, PendingHostKeyRegistry::new()));
        let sftp_id = open_accepting_tofu(&manager, host_id).await;

        let (tx, _rx) = mpsc::unbounded_channel();
        // Empty local path
        assert!(matches!(
            manager
                .download_file(
                    sftp_id,
                    "/big.bin",
                    Path::new(""),
                    None,
                    TransferProgressSink::Mpsc(tx.clone()),
                )
                .await,
            Err(SolariusError::InvalidInput(_))
        ));
        // Directory local path
        assert!(matches!(
            manager
                .download_file(
                    sftp_id,
                    "/big.bin",
                    local_dir.path(),
                    None,
                    TransferProgressSink::Mpsc(tx.clone()),
                )
                .await,
            Err(SolariusError::InvalidInput(_))
        ));
        // Trailing slash local path
        assert!(matches!(
            manager
                .download_file(
                    sftp_id,
                    "/big.bin",
                    Path::new("/tmp/some_dir/"),
                    None,
                    TransferProgressSink::Mpsc(tx.clone()),
                )
                .await,
            Err(SolariusError::InvalidInput(_))
        ));
        // Remote "/" and remote directory
        assert!(matches!(
            manager
                .download_file(
                    sftp_id,
                    "/",
                    &local_dir.path().join("root.bin"),
                    None,
                    TransferProgressSink::Mpsc(tx.clone()),
                )
                .await,
            Err(SolariusError::InvalidInput(_))
        ));
        assert!(matches!(
            manager
                .download_file(
                    sftp_id,
                    "/subdir",
                    &local_dir.path().join("subdir.bin"),
                    None,
                    TransferProgressSink::Mpsc(tx.clone()),
                )
                .await,
            Err(SolariusError::InvalidInput(_))
        ));
        // Unknown session
        let missing_session = Uuid::new_v4();
        assert!(matches!(
            manager
                .download_file(
                    missing_session,
                    "/big.bin",
                    &local_dir.path().join("missing.bin"),
                    None,
                    TransferProgressSink::Mpsc(tx.clone()),
                )
                .await,
            Err(SolariusError::SessionNotFound(id)) if id == missing_session
        ));

        // Duplicate active transfer_id rejected while first transfer completes
        let dup_id = Uuid::new_v4();
        let (tx_first, mut rx_first) = mpsc::unbounded_channel::<TransferProgress>();
        let mgr_first = Arc::clone(&manager);
        let dest_first = local_dir.path().join("first.bin");
        let first_task = tokio::spawn(async move {
            mgr_first
                .download_file(
                    sftp_id,
                    "/big.bin",
                    &dest_first,
                    Some(dup_id),
                    TransferProgressSink::Mpsc(tx_first),
                )
                .await
        });

        // Wait for initial progress confirming dup_id is registered
        let first_ev = tokio::time::timeout(Duration::from_secs(5), rx_first.recv())
            .await
            .expect("initial progress timeout")
            .expect("channel closed");
        assert_eq!(first_ev.transfer_id, dup_id);

        let dup_err = manager
            .download_file(
                sftp_id,
                "/big.bin",
                &local_dir.path().join("second.bin"),
                Some(dup_id),
                TransferProgressSink::Mpsc(tx),
            )
            .await
            .expect_err("expected InvalidInput for duplicate active transfer_id");
        assert!(matches!(dup_err, SolariusError::InvalidInput(_)));

        let completed_id = first_task.await.unwrap().expect("first transfer completes");
        assert_eq!(completed_id, dup_id);
        assert!(!manager.cancel_transfer(dup_id));
        manager.close(sftp_id).await.unwrap();
    }

    #[tokio::test]
    async fn download_cancel_during_remote_close_cleans_part_and_does_not_commit() {
        let root_dir = tempfile::tempdir().expect("sftp root tempdir");
        let local_dir = tempfile::tempdir().expect("local tempdir");
        std::fs::write(root_dir.path().join("small.bin"), b"payload-bytes").expect("seed file");

        let close_started = Arc::new(tokio::sync::Notify::new());
        let (addr, _server) = TestSftpServer::spawn(TestSftpServerConfig {
            root_dir: root_dir.path().to_path_buf(),
            close_delay: Some(Duration::from_millis(400)),
            on_file_close_started: Some(Arc::clone(&close_started)),
            ..Default::default()
        })
        .await;

        let (_vault_dir, vault, host_id) =
            setup_vault_with_host(&addr.ip().to_string(), addr.port()).await;
        let manager = Arc::new(SftpManager::new(vault, PendingHostKeyRegistry::new()));
        let sftp_id = open_accepting_tofu(&manager, host_id).await;

        let local_dest = local_dir.path().join("cancelled-at-close.bin");
        let part_path = build_part_path(&local_dest);
        let dl_id = Uuid::new_v4();
        let (tx, _rx) = mpsc::unbounded_channel::<TransferProgress>();

        let mgr = Arc::clone(&manager);
        let dest_clone = local_dest.clone();
        let dl_task = tokio::spawn(async move {
            mgr.download_file(
                sftp_id,
                "/small.bin",
                &dest_clone,
                Some(dl_id),
                TransferProgressSink::Mpsc(tx),
            )
            .await
        });

        tokio::time::timeout(Duration::from_secs(5), close_started.notified())
            .await
            .expect("server should reach remote_file.close()");
        assert!(manager.cancel_transfer(dl_id));

        let err = tokio::time::timeout(Duration::from_secs(5), dl_task)
            .await
            .expect("download task finishes promptly")
            .expect("join dl_task")
            .expect_err("expected TransferCancelled when cancelled during remote_file.close()");
        assert!(matches!(err, SolariusError::TransferCancelled));
        assert!(!local_dest.exists(), "local_dest must not be committed");
        assert!(!part_path.exists(), "temporary .part file must be removed");

        manager.close(sftp_id).await.unwrap();
    }
}
