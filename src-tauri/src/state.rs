use std::path::{Path, PathBuf};
use std::sync::Arc;

use crate::error::SolariusError;
use crate::local_pty::LocalPtyManager;
use crate::metrics::collector::MetricsCollector;
use crate::security_key::SecurityKeyProvider;
use crate::sftp::SftpManager;
use crate::ssh::known_hosts::PendingHostKeyRegistry;
use crate::ssh::session::SshSessionManager;
use crate::vault::manager::VaultManager;

/// Shared application state managed by Tauri.
#[derive(Debug, Clone)]
pub struct AppState {
    vault_path: PathBuf,
    vault: Arc<VaultManager>,
    ssh: Arc<SshSessionManager>,
    sftp: Arc<SftpManager>,
    local_pty: Arc<LocalPtyManager>,
    metrics: Arc<MetricsCollector>,
}

impl AppState {
    /// Creates a new [`AppState`] configured with the given vault file path and default security key provider.
    pub fn new(vault_path: PathBuf) -> Self {
        Self::with_security_key_provider(vault_path, default_security_key_provider())
    }

    /// Creates a new [`AppState`] with an explicit [`SecurityKeyProvider`] (useful for deterministic tests).
    pub fn with_security_key_provider(
        vault_path: PathBuf,
        security_key: Arc<dyn SecurityKeyProvider>,
    ) -> Self {
        let vault = Arc::new(VaultManager::new(vault_path.clone(), security_key));
        let pending_host_keys = PendingHostKeyRegistry::new();
        let ssh = Arc::new(SshSessionManager::with_host_key_registry(
            Arc::clone(&vault),
            pending_host_keys.clone(),
        ));
        let sftp = Arc::new(SftpManager::new(Arc::clone(&vault), pending_host_keys));
        let local_pty = Arc::new(LocalPtyManager::new());
        let metrics = Arc::new(MetricsCollector::new());

        let listener_metrics = Arc::clone(&metrics);
        ssh.add_session_closed_listener(Arc::new(move |session_id| {
            listener_metrics.clear_session(session_id);
        }));

        let weak_metrics = Arc::downgrade(&metrics);
        vault.register_lock_hook(move || {
            let weak = weak_metrics.clone();
            async move {
                if let Some(collector) = weak.upgrade() {
                    collector.clear_all();
                }
            }
        });

        let weak_ssh = Arc::downgrade(&ssh);
        vault.register_lock_hook(move || {
            let weak = weak_ssh.clone();
            async move {
                if let Some(manager) = weak.upgrade() {
                    manager.disconnect_all().await;
                }
            }
        });

        let weak_sftp = Arc::downgrade(&sftp);
        vault.register_lock_hook(move || {
            let weak = weak_sftp.clone();
            async move {
                if let Some(manager) = weak.upgrade() {
                    manager.close_all().await;
                }
            }
        });

        let weak_local_pty = Arc::downgrade(&local_pty);
        vault.register_lock_hook(move || {
            let weak = weak_local_pty.clone();
            async move {
                if let Some(manager) = weak.upgrade() {
                    manager.close_all().await;
                }
            }
        });

        Self {
            vault_path,
            vault,
            ssh,
            sftp,
            local_pty,
            metrics,
        }
    }

    /// Returns the resolved vault file path.
    pub fn vault_path(&self) -> &Path {
        &self.vault_path
    }

    /// Returns the shared [`VaultManager`].
    pub fn vault(&self) -> &Arc<VaultManager> {
        &self.vault
    }

    /// Returns the shared [`SshSessionManager`].
    pub fn ssh(&self) -> &Arc<SshSessionManager> {
        &self.ssh
    }

    /// Returns the shared [`SftpManager`].
    pub fn sftp(&self) -> &Arc<SftpManager> {
        &self.sftp
    }

    /// Returns the shared [`LocalPtyManager`].
    pub fn local_pty(&self) -> &Arc<LocalPtyManager> {
        &self.local_pty
    }

    /// Returns the shared [`MetricsCollector`].
    pub fn metrics(&self) -> &Arc<MetricsCollector> {
        &self.metrics
    }

    /// Resolves the vault file path from an optional environment override or falls back
    /// to `<app_data_dir>/default.solarius`.
    pub fn resolve_vault_path(
        env_override: Option<&str>,
        app_data_dir: &Path,
    ) -> Result<PathBuf, SolariusError> {
        match env_override {
            None => Ok(app_data_dir.join("default.solarius")),
            Some(raw) => {
                let trimmed = raw.trim();
                if trimmed.is_empty() {
                    return Err(SolariusError::InvalidConfig(
                        "SOLARIUS_VAULT_PATH cannot be empty".to_string(),
                    ));
                }
                if trimmed.contains('\0') {
                    return Err(SolariusError::InvalidConfig(
                        "SOLARIUS_VAULT_PATH cannot contain NUL bytes".to_string(),
                    ));
                }
                let candidate = PathBuf::from(trimmed);
                if trimmed.ends_with('/')
                    || trimmed.ends_with('\\')
                    || candidate.file_name().is_none()
                {
                    return Err(SolariusError::InvalidConfig(
                        "SOLARIUS_VAULT_PATH must be a file path, not a directory".to_string(),
                    ));
                }
                validate_override_path(&candidate)?;
                Ok(candidate)
            }
        }
    }
}

fn validate_override_path(candidate: &Path) -> Result<(), SolariusError> {
    match std::fs::metadata(candidate) {
        Ok(meta) => {
            if meta.is_dir() {
                return Err(SolariusError::InvalidConfig(
                    "SOLARIUS_VAULT_PATH must be a file path, not a directory".to_string(),
                ));
            }
            if let Err(err) = std::fs::File::open(candidate) {
                return Err(SolariusError::InvalidConfig(format!(
                    "SOLARIUS_VAULT_PATH is not readable: {err}"
                )));
            }
            Ok(())
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            validate_nearest_existing_ancestor(candidate)
        }
        Err(err) => Err(SolariusError::InvalidConfig(format!(
            "invalid SOLARIUS_VAULT_PATH: {err}"
        ))),
    }
}

fn validate_nearest_existing_ancestor(candidate: &Path) -> Result<(), SolariusError> {
    let mut current = candidate.parent();
    while let Some(dir) = current {
        let check_dir = if dir.as_os_str().is_empty() {
            Path::new(".")
        } else {
            dir
        };
        match std::fs::metadata(check_dir) {
            Ok(meta) => {
                if !meta.is_dir() {
                    return Err(SolariusError::InvalidConfig(
                        "SOLARIUS_VAULT_PATH parent is not a directory".to_string(),
                    ));
                }
                if let Err(err) = std::fs::read_dir(check_dir) {
                    return Err(SolariusError::InvalidConfig(format!(
                        "SOLARIUS_VAULT_PATH parent directory is not readable: {err}"
                    )));
                }
                return Ok(());
            }
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                if dir.as_os_str().is_empty() {
                    break;
                }
                current = dir.parent();
            }
            Err(err) => {
                return Err(SolariusError::InvalidConfig(format!(
                    "invalid SOLARIUS_VAULT_PATH parent directory: {err}"
                )));
            }
        }
    }
    Ok(())
}

#[cfg(feature = "hardware-fido2")]
fn default_security_key_provider() -> Arc<dyn SecurityKeyProvider> {
    Arc::new(crate::security_key::fido2::HardwareFido2Provider::default())
}

#[cfg(not(feature = "hardware-fido2"))]
fn default_security_key_provider() -> Arc<dyn SecurityKeyProvider> {
    Arc::new(disabled_sk::DisabledSecurityKeyProvider)
}

#[cfg(not(feature = "hardware-fido2"))]
mod disabled_sk {
    use async_trait::async_trait;
    use zeroize::Zeroizing;

    use crate::error::SolariusError;
    use crate::security_key::{
        Fido2CredentialInfo, Fido2SshKeyData, Fido2SshSignature, SecurityKeyProvider, SkAlgorithm,
    };

    pub struct DisabledSecurityKeyProvider;

    #[async_trait]
    impl SecurityKeyProvider for DisabledSecurityKeyProvider {
        async fn enroll_hmac_secret(
            &self,
            _label: &str,
        ) -> Result<Fido2CredentialInfo, SolariusError> {
            Err(SolariusError::SecurityKeyFailed(
                "hardware FIDO2 support is not enabled in this build".to_string(),
            ))
        }

        async fn evaluate_hmac_secret(
            &self,
            _credential_id: &[u8],
            _salt: &[u8; 32],
        ) -> Result<Zeroizing<[u8; 32]>, SolariusError> {
            Err(SolariusError::SecurityKeyFailed(
                "hardware FIDO2 support is not enabled in this build".to_string(),
            ))
        }

        async fn generate_ssh_key(
            &self,
            _algorithm: SkAlgorithm,
            _rp_id: &str,
        ) -> Result<Fido2SshKeyData, SolariusError> {
            Err(SolariusError::SecurityKeyFailed(
                "hardware FIDO2 support is not enabled in this build".to_string(),
            ))
        }

        async fn sign_ssh_challenge(
            &self,
            _key_handle: &[u8],
            _rp_id: &str,
            _flags: u8,
            _challenge: &[u8],
        ) -> Result<Fido2SshSignature, SolariusError> {
            Err(SolariusError::SecurityKeyFailed(
                "hardware FIDO2 support is not enabled in this build".to_string(),
            ))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    #[test]
    fn resolve_vault_path_uses_default_when_env_none() {
        let dir = PathBuf::from("/tmp/solarius-data");
        let resolved = AppState::resolve_vault_path(None, &dir).unwrap();
        assert_eq!(resolved, dir.join("default.solarius"));
    }

    #[test]
    fn resolve_vault_path_uses_valid_env_override() {
        let dir = PathBuf::from("/tmp/solarius-data");
        let resolved = AppState::resolve_vault_path(Some(" /tmp/custom.solarius "), &dir).unwrap();
        assert_eq!(resolved, PathBuf::from("/tmp/custom.solarius"));
    }

    #[test]
    fn resolve_vault_path_rejects_empty_or_dir_override() {
        let dir = PathBuf::from("/tmp/solarius-data");
        assert!(matches!(
            AppState::resolve_vault_path(Some("   "), &dir),
            Err(SolariusError::InvalidConfig(_))
        ));
        assert!(matches!(
            AppState::resolve_vault_path(Some("/tmp/"), &dir),
            Err(SolariusError::InvalidConfig(_))
        ));
        assert!(matches!(
            AppState::resolve_vault_path(Some("/tmp"), &dir),
            Err(SolariusError::InvalidConfig(_))
        ));
    }

    #[test]
    fn resolve_vault_path_rejects_nul_byte_override() {
        let dir = PathBuf::from("/tmp/solarius-data");
        assert!(matches!(
            AppState::resolve_vault_path(Some("/tmp/bad\0.solarius"), &dir),
            Err(SolariusError::InvalidConfig(_))
        ));
    }

    #[cfg(unix)]
    #[test]
    fn resolve_vault_path_rejects_unreadable_file_and_unreadable_ancestor() {
        use std::os::unix::fs::PermissionsExt;

        let base = std::env::temp_dir().join(format!("solarius-state-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&base).unwrap();

        let locked_file = base.join("locked.solarius");
        std::fs::write(&locked_file, b"data").unwrap();
        std::fs::set_permissions(&locked_file, std::fs::Permissions::from_mode(0o000)).unwrap();

        let locked_dir = base.join("locked-dir");
        std::fs::create_dir_all(&locked_dir).unwrap();
        std::fs::set_permissions(&locked_dir, std::fs::Permissions::from_mode(0o000)).unwrap();

        let exec_only_dir = base.join("exec-only-dir");
        std::fs::create_dir_all(&exec_only_dir).unwrap();
        std::fs::set_permissions(&exec_only_dir, std::fs::Permissions::from_mode(0o111)).unwrap();

        let regular_parent = base.join("regular-file");
        std::fs::write(&regular_parent, b"not a dir").unwrap();

        let nested_in_locked = locked_dir.join("sub/vault.solarius");
        let nested_in_exec_only = exec_only_dir.join("sub/vault.solarius");
        let nested_in_file = regular_parent.join("vault.solarius");

        let locked_file_res =
            AppState::resolve_vault_path(Some(locked_file.to_str().unwrap()), &base);
        let locked_dir_res =
            AppState::resolve_vault_path(Some(nested_in_locked.to_str().unwrap()), &base);
        let exec_only_res =
            AppState::resolve_vault_path(Some(nested_in_exec_only.to_str().unwrap()), &base);
        let regular_parent_res =
            AppState::resolve_vault_path(Some(nested_in_file.to_str().unwrap()), &base);

        // Restore permissions before asserting so cleanup always runs.
        let _ = std::fs::set_permissions(&locked_file, std::fs::Permissions::from_mode(0o600));
        let _ = std::fs::set_permissions(&locked_dir, std::fs::Permissions::from_mode(0o700));
        let _ = std::fs::set_permissions(&exec_only_dir, std::fs::Permissions::from_mode(0o700));
        let _ = std::fs::remove_dir_all(&base);

        assert!(matches!(
            locked_file_res,
            Err(SolariusError::InvalidConfig(_))
        ));
        assert!(matches!(
            locked_dir_res,
            Err(SolariusError::InvalidConfig(_))
        ));
        assert!(matches!(
            exec_only_res,
            Err(SolariusError::InvalidConfig(_))
        ));
        assert!(matches!(
            regular_parent_res,
            Err(SolariusError::InvalidConfig(_))
        ));
    }

    #[tokio::test]
    async fn vault_lock_clears_metrics_collector_state() {
        use crate::metrics::CpuSample;
        use crate::security_key::mock::MockSecurityKeyProvider;

        let dir = tempfile::tempdir().expect("tempdir");
        let state = AppState::with_security_key_provider(
            dir.path().join("vault.solarius"),
            Arc::new(MockSecurityKeyProvider::with_default_device("Mock")),
        );
        state
            .vault()
            .create("test-master-password")
            .await
            .expect("create");
        state
            .metrics()
            .insert_sample_for_test(uuid::Uuid::new_v4(), CpuSample { total: 10, idle: 5 });
        assert_eq!(state.metrics().tracked_sessions(), 1);
        state.vault().lock().await;
        assert_eq!(state.metrics().tracked_sessions(), 0);
    }

    #[tokio::test]
    async fn app_state_shares_host_key_registry_between_ssh_and_sftp() {
        let dir = tempfile::tempdir().expect("tempdir");
        let state = AppState::new(dir.path().join("vault.solarius"));
        let (request_id, rx) = state.sftp().pending_host_keys().register_prompt();
        state
            .ssh()
            .accept_host_key(request_id, true)
            .expect("ssh_accept_host_key resolves prompt registered by sftp");
        assert!(rx.await.expect("receiver gets decision"));
    }
}
