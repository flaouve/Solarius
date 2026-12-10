use tauri::Manager;

pub mod commands;
pub mod error;
pub mod local_pty;
pub mod metrics;
pub mod security_key;
pub mod sftp;
pub mod ssh;
pub mod state;
pub mod vault;

/// Resolves the vault file path from an optional OS environment variable value.
fn resolve_vault_path_from_env(
    env_value: Option<std::ffi::OsString>,
    app_data_dir: &std::path::Path,
) -> Result<std::path::PathBuf, error::SolariusError> {
    match env_value {
        None => state::AppState::resolve_vault_path(None, app_data_dir),
        Some(os_val) => {
            let utf8 = os_val.to_str().ok_or_else(|| {
                error::SolariusError::InvalidConfig(
                    "SOLARIUS_VAULT_PATH is not valid UTF-8".to_string(),
                )
            })?;
            state::AppState::resolve_vault_path(Some(utf8), app_data_dir)
        }
    }
}

/// Configures and runs the Tauri desktop application.
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            let app_data_dir = app.path().app_data_dir()?;
            let env_override = std::env::var_os("SOLARIUS_VAULT_PATH");
            let vault_path = resolve_vault_path_from_env(env_override, &app_data_dir)?;
            if let Some(parent) = vault_path.parent() {
                if !parent.as_os_str().is_empty() {
                    std::fs::create_dir_all(parent)?;
                }
            }
            app.manage(state::AppState::new(vault_path));
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::app::app_info,
            commands::vault::vault_status,
            commands::vault::vault_create,
            commands::vault::vault_unlock,
            commands::vault::vault_unlock_recovery,
            commands::vault::vault_lock,
            commands::vault::vault_enroll_fido2,
            commands::vault::vault_list_hosts,
            commands::vault::vault_upsert_host,
            commands::vault::vault_delete_host,
            commands::vault::vault_list_groups,
            commands::vault::vault_upsert_group,
            commands::vault::vault_delete_group,
            commands::vault::vault_list_keys,
            commands::vault::vault_upsert_key,
            commands::vault::vault_delete_key,
            commands::vault::vault_export,
            commands::vault::vault_import,
            commands::vault::vault_import_initial,
            commands::ssh::ssh_connect,
            commands::ssh::ssh_send_input,
            commands::ssh::ssh_resize,
            commands::ssh::ssh_disconnect,
            commands::ssh::ssh_accept_host_key,
            commands::sftp::sftp_open,
            commands::sftp::sftp_list_dir,
            commands::sftp::sftp_mkdir,
            commands::sftp::sftp_rename,
            commands::sftp::sftp_delete,
            commands::sftp::sftp_chmod,
            commands::sftp::sftp_upload,
            commands::sftp::sftp_download,
            commands::sftp::sftp_cancel_transfer,
            commands::sftp::sftp_close,
            commands::local_pty::local_pty_spawn,
            commands::local_pty::local_pty_send_input,
            commands::local_pty::local_pty_resize,
            commands::local_pty::local_pty_close,
            commands::metrics::metrics_poll_local,
            commands::metrics::metrics_poll_ssh,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::state::AppState;
    use std::path::{Path, PathBuf};
    use tauri::Manager;

    #[test]
    fn app_info_command_returns_package_metadata() {
        let app = tauri::test::mock_builder()
            .plugin(tauri_plugin_dialog::init())
            .manage(AppState::new(PathBuf::from("/tmp/test.solarius")))
            .invoke_handler(tauri::generate_handler![
                commands::app::app_info,
                commands::vault::vault_status,
                commands::vault::vault_create,
                commands::vault::vault_unlock,
                commands::vault::vault_unlock_recovery,
                commands::vault::vault_lock,
                commands::vault::vault_enroll_fido2,
                commands::vault::vault_list_hosts,
                commands::vault::vault_upsert_host,
                commands::vault::vault_delete_host,
                commands::vault::vault_list_groups,
                commands::vault::vault_upsert_group,
                commands::vault::vault_delete_group,
                commands::vault::vault_list_keys,
                commands::vault::vault_upsert_key,
                commands::vault::vault_delete_key,
                commands::vault::vault_export,
                commands::vault::vault_import,
                commands::ssh::ssh_connect,
                commands::ssh::ssh_send_input,
                commands::ssh::ssh_resize,
                commands::ssh::ssh_disconnect,
                commands::ssh::ssh_accept_host_key,
                commands::sftp::sftp_open,
                commands::sftp::sftp_list_dir,
                commands::sftp::sftp_mkdir,
                commands::sftp::sftp_rename,
                commands::sftp::sftp_delete,
                commands::sftp::sftp_chmod,
                commands::sftp::sftp_upload,
                commands::sftp::sftp_download,
                commands::sftp::sftp_cancel_transfer,
                commands::sftp::sftp_close,
                commands::local_pty::local_pty_spawn,
                commands::local_pty::local_pty_send_input,
                commands::local_pty::local_pty_resize,
                commands::local_pty::local_pty_close,
                commands::metrics::metrics_poll_local,
                commands::metrics::metrics_poll_ssh,
            ])
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .unwrap();
        let state = app.state::<AppState>();
        let info = commands::app::app_info(state).unwrap();
        assert_eq!(info.name, "solarius");
        assert!(info.vault_path.ends_with("test.solarius"));
    }

    #[test]
    fn resolve_vault_path_from_env_uses_default_when_none() {
        let dir = Path::new("/tmp/solarius-data");
        let resolved = resolve_vault_path_from_env(None, dir).unwrap();
        assert_eq!(
            resolved,
            PathBuf::from("/tmp/solarius-data/default.solarius")
        );
    }

    #[cfg(unix)]
    #[test]
    fn resolve_vault_path_from_env_rejects_non_utf8() {
        use std::ffi::OsString;
        use std::os::unix::ffi::OsStringExt;

        let dir = Path::new("/tmp/solarius-data");
        let bad_env = OsString::from_vec(vec![0xff, 0xfe]);
        assert!(matches!(
            resolve_vault_path_from_env(Some(bad_env), dir),
            Err(error::SolariusError::InvalidConfig(_))
        ));
    }
}
