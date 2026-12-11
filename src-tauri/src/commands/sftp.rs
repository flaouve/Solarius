use std::path::Path;

use tauri::ipc::Channel;
use tauri::State;
use uuid::Uuid;

use crate::error::SolariusError;
use crate::sftp::transfer::{TransferProgress, TransferProgressSink};
use crate::sftp::{HostKeyPromptSink, RemoteFileEntry};
use crate::ssh::known_hosts::HostKeyPromptPayload;
use crate::state::AppState;

/// Opens an authenticated SFTP session to the vault host identified by `host_id` and streams
/// TOFU host-key confirmation prompts over `on_host_key_prompt`.
#[tauri::command]
pub async fn sftp_open(
    state: State<'_, AppState>,
    host_id: Uuid,
    on_host_key_prompt: Channel<HostKeyPromptPayload>,
) -> Result<Uuid, SolariusError> {
    state
        .sftp()
        .open(host_id, HostKeyPromptSink::from(on_host_key_prompt))
        .await
}

/// Lists remote directory entries at `path` for an active SFTP session.
#[tauri::command]
pub async fn sftp_list_dir(
    state: State<'_, AppState>,
    sftp_id: Uuid,
    path: String,
) -> Result<Vec<RemoteFileEntry>, SolariusError> {
    state.sftp().list_dir(sftp_id, &path).await
}

/// Creates a directory at `path` on the remote SFTP server.
#[tauri::command]
pub async fn sftp_mkdir(
    state: State<'_, AppState>,
    sftp_id: Uuid,
    path: String,
) -> Result<(), SolariusError> {
    state.sftp().mkdir(sftp_id, &path).await
}

/// Renames or moves a remote file or directory from `old_path` to `new_path`.
#[tauri::command]
pub async fn sftp_rename(
    state: State<'_, AppState>,
    sftp_id: Uuid,
    old_path: String,
    new_path: String,
) -> Result<(), SolariusError> {
    state.sftp().rename(sftp_id, &old_path, &new_path).await
}

/// Deletes a remote file, symlink, or empty directory without following symlinks.
#[tauri::command]
pub async fn sftp_delete(
    state: State<'_, AppState>,
    sftp_id: Uuid,
    path: String,
) -> Result<(), SolariusError> {
    state.sftp().delete(sftp_id, &path).await
}

/// Updates Unix permission bits on a remote file or directory.
#[tauri::command]
pub async fn sftp_chmod(
    state: State<'_, AppState>,
    sftp_id: Uuid,
    path: String,
    mode: u32,
) -> Result<(), SolariusError> {
    state.sftp().chmod(sftp_id, &path, mode).await
}

/// Uploads a local file to `remote_path` in 64 KiB chunks while streaming [`TransferProgress`].
#[tauri::command]
pub async fn sftp_upload(
    state: State<'_, AppState>,
    sftp_id: Uuid,
    local_path: String,
    remote_path: String,
    transfer_id: Option<Uuid>,
    on_progress: Channel<TransferProgress>,
) -> Result<Uuid, SolariusError> {
    state
        .sftp()
        .upload_file(
            sftp_id,
            Path::new(&local_path),
            &remote_path,
            transfer_id,
            TransferProgressSink::from(on_progress),
        )
        .await
}

/// Downloads a remote file from `remote_path` to `local_path` via `<local_path>.part` while
/// streaming [`TransferProgress`].
#[tauri::command]
pub async fn sftp_download(
    state: State<'_, AppState>,
    sftp_id: Uuid,
    remote_path: String,
    local_path: String,
    transfer_id: Option<Uuid>,
    on_progress: Channel<TransferProgress>,
) -> Result<Uuid, SolariusError> {
    state
        .sftp()
        .download_file(
            sftp_id,
            &remote_path,
            Path::new(&local_path),
            transfer_id,
            TransferProgressSink::from(on_progress),
        )
        .await
}

/// Cancels an active SFTP file transfer by `transfer_id`.
#[tauri::command]
pub async fn sftp_cancel_transfer(
    state: State<'_, AppState>,
    transfer_id: Uuid,
) -> Result<bool, SolariusError> {
    Ok(state.sftp().cancel_transfer(transfer_id))
}

/// Closes an active SFTP session and terminates its underlying SSH connection.
#[tauri::command]
pub async fn sftp_close(state: State<'_, AppState>, sftp_id: Uuid) -> Result<(), SolariusError> {
    state.sftp().close(sftp_id).await
}

#[cfg(test)]
mod tests {
    use std::sync::{Arc, Mutex};
    use std::time::Duration;

    use tauri::ipc::{Channel, InvokeResponseBody};
    use tauri::Manager;
    use tokio::sync::mpsc;
    use uuid::Uuid;

    use super::*;
    use crate::commands::ssh::ssh_accept_host_key;
    use crate::commands::vault::{vault_create, vault_lock, vault_upsert_host};
    use crate::security_key::mock::MockSecurityKeyProvider;
    use crate::sftp::test_server::{TestSftpServer, TestSftpServerConfig};
    use crate::sftp::transfer::TransferDirection;
    use crate::vault::models::{HostAuthMethod, HostEntry};

    #[tokio::test]
    async fn sftp_ipc_commands_end_to_end_via_app_state() {
        let root_dir = tempfile::tempdir().expect("sftp root");
        let local_dir = tempfile::tempdir().expect("local dir");
        let vault_dir = tempfile::tempdir().expect("vault dir");

        let (addr, _server) = TestSftpServer::spawn(TestSftpServerConfig {
            root_dir: root_dir.path().to_path_buf(),
            read_chunk_delay: Some(Duration::from_millis(60)),
            ..Default::default()
        })
        .await;

        let sk = Arc::new(MockSecurityKeyProvider::with_default_device("Mock"));
        let app = tauri::test::mock_builder()
            .plugin(tauri_plugin_dialog::init())
            .manage(AppState::with_security_key_provider(
                vault_dir.path().join("vault.solarius"),
                sk,
            ))
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .expect("build mock app");

        vault_create(app.state::<AppState>(), "test-master-password".to_string())
            .await
            .expect("create vault");

        let host_id = Uuid::new_v4();
        vault_upsert_host(
            app.state::<AppState>(),
            HostEntry {
                id: host_id,
                group_id: None,
                label: "IPC Host".to_string(),
                hostname: addr.ip().to_string(),
                port: addr.port(),
                username: "testuser".to_string(),
                auth: HostAuthMethod::Password {
                    password: "testpass".to_string(),
                },
                notes: String::new(),
                tags: Vec::new(),
                metrics_url: None,
            },
        )
        .await
        .expect("upsert host");

        // Open SFTP session via IPC command and accept TOFU via ssh_accept_host_key!
        let (prompt_tx, mut prompt_rx) = mpsc::unbounded_channel::<Uuid>();
        let prompt_channel = Channel::new(move |body| {
            if let InvokeResponseBody::Json(json) = body {
                if let Ok(val) = serde_json::from_str::<serde_json::Value>(&json) {
                    if let Some(id_str) = val.get("request_id").and_then(|v| v.as_str()) {
                        if let Ok(req_id) = Uuid::parse_str(id_str) {
                            let _ = prompt_tx.send(req_id);
                        }
                    }
                }
            }
            Ok(())
        });

        let app_handle = app.handle().clone();
        let acceptor = tokio::spawn(async move {
            if let Some(req_id) = prompt_rx.recv().await {
                let _ = ssh_accept_host_key(app_handle.state::<AppState>(), req_id, true).await;
            }
        });

        let sftp_id = sftp_open(app.state::<AppState>(), host_id, prompt_channel)
            .await
            .expect("sftp_open");
        acceptor.abort();

        // Directory operations
        sftp_mkdir(app.state::<AppState>(), sftp_id, "/ipc dir".to_string())
            .await
            .expect("sftp_mkdir");

        // Upload via IPC command
        let payload = vec![0xABu8; 128 * 1024];
        let src_path = local_dir.path().join("ipc upload.bin");
        std::fs::write(&src_path, &payload).unwrap();

        let up_events = Arc::new(Mutex::new(Vec::<TransferProgress>::new()));
        let up_events_ref = Arc::clone(&up_events);
        let up_channel = Channel::new(move |body| {
            if let InvokeResponseBody::Json(json) = body {
                if let Ok(ev) = serde_json::from_str::<TransferProgress>(&json) {
                    up_events_ref.lock().unwrap().push(ev);
                }
            }
            Ok(())
        });

        let up_id = sftp_upload(
            app.state::<AppState>(),
            sftp_id,
            src_path.to_string_lossy().into_owned(),
            "/ipc dir/uploaded.bin".to_string(),
            None,
            up_channel,
        )
        .await
        .expect("sftp_upload");
        {
            let events = up_events.lock().unwrap();
            assert_eq!(events.first().unwrap().transfer_id, up_id);
            assert_eq!(events.first().unwrap().direction, TransferDirection::Upload);
            assert!(events.last().unwrap().done);
        }

        // Rename, chmod, list_dir
        sftp_rename(
            app.state::<AppState>(),
            sftp_id,
            "/ipc dir/uploaded.bin".to_string(),
            "/ipc dir/renamed.bin".to_string(),
        )
        .await
        .expect("sftp_rename");
        sftp_chmod(
            app.state::<AppState>(),
            sftp_id,
            "/ipc dir/renamed.bin".to_string(),
            0o640,
        )
        .await
        .expect("sftp_chmod");
        let entries = sftp_list_dir(app.state::<AppState>(), sftp_id, "/ipc dir".to_string())
            .await
            .expect("sftp_list_dir");
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].name, "renamed.bin");
        assert_eq!(entries[0].permissions.map(|p| p & 0o777), Some(0o640));

        // Download via IPC command
        let dst_path = local_dir.path().join("ipc download.bin");
        let dl_events = Arc::new(Mutex::new(Vec::<TransferProgress>::new()));
        let dl_events_ref = Arc::clone(&dl_events);
        let dl_channel = Channel::new(move |body| {
            if let InvokeResponseBody::Json(json) = body {
                if let Ok(ev) = serde_json::from_str::<TransferProgress>(&json) {
                    dl_events_ref.lock().unwrap().push(ev);
                }
            }
            Ok(())
        });
        let dl_id = sftp_download(
            app.state::<AppState>(),
            sftp_id,
            "/ipc dir/renamed.bin".to_string(),
            dst_path.to_string_lossy().into_owned(),
            None,
            dl_channel,
        )
        .await
        .expect("sftp_download");
        assert_eq!(std::fs::read(&dst_path).unwrap(), payload);
        assert!(dl_events.lock().unwrap().last().unwrap().done);
        assert!(!sftp_cancel_transfer(app.state::<AppState>(), dl_id)
            .await
            .expect("sftp_cancel_transfer"));

        // Verify ssh_accept_host_key rejects expired prompt cleanly
        assert!(matches!(
            ssh_accept_host_key(app.state::<AppState>(), Uuid::new_v4(), true).await,
            Err(SolariusError::InvalidInput(_))
        ));

        // Delete & close
        sftp_delete(
            app.state::<AppState>(),
            sftp_id,
            "/ipc dir/renamed.bin".to_string(),
        )
        .await
        .expect("sftp_delete file");
        sftp_delete(app.state::<AppState>(), sftp_id, "/ipc dir".to_string())
            .await
            .expect("sftp_delete dir");
        sftp_close(app.state::<AppState>(), sftp_id)
            .await
            .expect("sftp_close");

        // Re-open (key already pinned) and verify vault_lock closes SFTP session via lock hook
        let dummy_channel = Channel::new(|_| Ok(()));
        let sftp_id_2 = sftp_open(app.state::<AppState>(), host_id, dummy_channel)
            .await
            .expect("sftp_open pinned");
        vault_lock(app.state::<AppState>()).await.expect("vault_lock");
        let after_lock = sftp_list_dir(app.state::<AppState>(), sftp_id_2, "/".to_string())
            .await
            .expect_err("expected SessionNotFound after vault_lock");
        assert!(matches!(after_lock, SolariusError::SessionNotFound(id) if id == sftp_id_2));
    }
}
