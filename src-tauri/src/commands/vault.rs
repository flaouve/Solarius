use std::path::Path;

use serde::{Deserialize, Serialize};
use tauri::State;
use uuid::Uuid;
use zeroize::{Zeroize, Zeroizing};

use crate::error::SolariusError;
use crate::state::AppState;
use crate::vault::manager::VaultStatus;
use crate::vault::models::{HostAuthMethod, HostEntry, HostGroup, SshKeyEntry, SshKeyKind};
use crate::vault::portability::{
    export_vault, import_initial_vault, import_vault, ImportMode, ImportReport,
};

/// Masked authentication metadata for [`HostSummary`].
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum HostAuthSummary {
    /// Password authentication (raw password omitted).
    Password {
        /// Whether a non-empty password is stored.
        has_password: bool,
    },
    /// Key-based authentication referencing a key in the vault.
    Key {
        /// Identifier of the referenced [`SshKeyEntry`].
        key_id: Uuid,
    },
    /// No pre-configured credentials.
    None,
}

/// Safe host metadata DTO returned to the frontend (omits raw passwords).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct HostSummary {
    /// Unique identifier for this host.
    pub id: Uuid,
    /// Optional containing group identifier.
    pub group_id: Option<Uuid>,
    /// User-friendly host label.
    pub label: String,
    /// Hostname or IP address.
    pub hostname: String,
    /// SSH TCP port.
    pub port: u16,
    /// SSH login username.
    pub username: String,
    /// Masked authentication method.
    pub auth: HostAuthSummary,
    /// Free-form notes associated with this host.
    pub notes: String,
    /// Searchable tags.
    pub tags: Vec<String>,
    /// Optional Prometheus exporter HTTP URL for live system metrics.
    #[serde(default)]
    pub metrics_url: Option<String>,
}

impl From<&HostEntry> for HostSummary {
    fn from(host: &HostEntry) -> Self {
        let auth = match &host.auth {
            HostAuthMethod::Password { password } => HostAuthSummary::Password {
                has_password: !password.is_empty(),
            },
            HostAuthMethod::Key { key_id } => HostAuthSummary::Key { key_id: *key_id },
            HostAuthMethod::None => HostAuthSummary::None,
        };
        Self {
            id: host.id,
            group_id: host.group_id,
            label: host.label.clone(),
            hostname: host.hostname.clone(),
            port: host.port,
            username: host.username.clone(),
            auth,
            notes: host.notes.clone(),
            tags: host.tags.clone(),
            metrics_url: host.metrics_url.clone(),
        }
    }
}

/// Safe SSH key kind metadata for [`SshKeySummary`] (omits raw private key PEMs and passphrases).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum SshKeyKindSummary {
    /// Traditional PEM or OpenSSH private key (material omitted).
    PrivateKey {
        /// Whether the private key has a stored passphrase.
        has_passphrase: bool,
    },
    /// Hardware FIDO2 security-key (`sk-*`) handle.
    Fido2Sk {
        /// Base64-encoded FIDO2 key handle.
        key_handle_b64: String,
        /// OpenSSH-formatted public key line.
        public_key_openssh: String,
        /// Relying Party ID.
        rp_id: String,
        /// SSH application string.
        application: String,
    },
    /// Delegate authentication to the local `SSH_AUTH_SOCK` agent.
    Agent,
}

/// Safe SSH key metadata DTO returned to the frontend (omits raw private key material).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SshKeySummary {
    /// Unique identifier for this key.
    pub id: Uuid,
    /// User-friendly label for this key.
    pub label: String,
    /// Safe key kind metadata.
    pub kind: SshKeyKindSummary,
    /// RFC 3339 UTC creation timestamp.
    pub created_at_utc: String,
}

impl From<&SshKeyEntry> for SshKeySummary {
    fn from(entry: &SshKeyEntry) -> Self {
        let kind = match &entry.kind {
            SshKeyKind::PrivateKey { passphrase, .. } => SshKeyKindSummary::PrivateKey {
                has_passphrase: passphrase.as_ref().is_some_and(|p| !p.is_empty()),
            },
            SshKeyKind::Fido2Sk {
                key_handle_b64,
                public_key_openssh,
                rp_id,
                application,
            } => SshKeyKindSummary::Fido2Sk {
                key_handle_b64: key_handle_b64.clone(),
                public_key_openssh: public_key_openssh.clone(),
                rp_id: rp_id.clone(),
                application: application.clone(),
            },
            SshKeyKind::Agent => SshKeyKindSummary::Agent,
        };
        Self {
            id: entry.id,
            label: entry.label.clone(),
            kind,
            created_at_utc: entry.created_at_utc.clone(),
        }
    }
}

/// Returns current vault existence, lock state, and enrolled FIDO2 keys.
#[tauri::command]
pub async fn vault_status(state: State<'_, AppState>) -> Result<VaultStatus, SolariusError> {
    state.vault().status().await
}

/// Creates and unlocks a new password-protected `.solarius` vault.
#[tauri::command]
pub async fn vault_create(
    state: State<'_, AppState>,
    password: String,
) -> Result<(), SolariusError> {
    let password = Zeroizing::new(password);
    state.vault().create(&password).await
}

/// Unlocks the vault using the master password (and FIDO2 key if 2FA is active).
#[tauri::command]
pub async fn vault_unlock(
    state: State<'_, AppState>,
    password: String,
) -> Result<(), SolariusError> {
    let password = Zeroizing::new(password);
    state.vault().unlock_with_password(&password).await
}

/// Unlocks the vault using a `SOL-...` recovery key.
#[tauri::command]
pub async fn vault_unlock_recovery(
    state: State<'_, AppState>,
    recovery_key: String,
) -> Result<(), SolariusError> {
    let recovery_key = Zeroizing::new(recovery_key);
    state.vault().unlock_with_recovery(&recovery_key).await
}

/// Locks the vault and zeroizes all decrypted in-memory secrets.
#[tauri::command]
pub async fn vault_lock(state: State<'_, AppState>) -> Result<(), SolariusError> {
    state.vault().lock().await;
    Ok(())
}

/// Enrolls a FIDO2 security key as 2FA and returns the generated `SOL-...` recovery key.
#[tauri::command]
pub async fn vault_enroll_fido2(
    state: State<'_, AppState>,
    label: String,
) -> Result<String, SolariusError> {
    let recovery = state.vault().enroll_fido2(&label).await?;
    Ok((*recovery).clone())
}

/// Lists all hosts in the unlocked vault using masked [`HostSummary`] DTOs.
#[tauri::command]
pub async fn vault_list_hosts(
    state: State<'_, AppState>,
) -> Result<Vec<HostSummary>, SolariusError> {
    let mut hosts = state.vault().list_hosts().await?;
    let summaries = hosts.iter().map(HostSummary::from).collect();
    hosts.zeroize();
    Ok(summaries)
}

/// Inserts or updates a host entry and returns its masked [`HostSummary`].
#[tauri::command]
pub async fn vault_upsert_host(
    state: State<'_, AppState>,
    host: HostEntry,
) -> Result<HostSummary, SolariusError> {
    let mut saved = state.vault().upsert_host(host).await?;
    let summary = HostSummary::from(&saved);
    saved.zeroize();
    Ok(summary)
}

/// Deletes a host entry by ID.
#[tauri::command]
pub async fn vault_delete_host(state: State<'_, AppState>, id: Uuid) -> Result<(), SolariusError> {
    state.vault().delete_host(id).await
}

/// Lists all host groups in the unlocked vault.
#[tauri::command]
pub async fn vault_list_groups(
    state: State<'_, AppState>,
) -> Result<Vec<HostGroup>, SolariusError> {
    state.vault().list_groups().await
}

/// Inserts or updates a host group.
#[tauri::command]
pub async fn vault_upsert_group(
    state: State<'_, AppState>,
    group: HostGroup,
) -> Result<HostGroup, SolariusError> {
    state.vault().upsert_group(group).await
}

/// Deletes a host group by ID.
#[tauri::command]
pub async fn vault_delete_group(state: State<'_, AppState>, id: Uuid) -> Result<(), SolariusError> {
    state.vault().delete_group(id).await
}

/// Lists all SSH keys in the unlocked vault using safe [`SshKeySummary`] DTOs.
#[tauri::command]
pub async fn vault_list_keys(
    state: State<'_, AppState>,
) -> Result<Vec<SshKeySummary>, SolariusError> {
    let mut keys = state.vault().list_keys().await?;
    let summaries = keys.iter().map(SshKeySummary::from).collect();
    keys.zeroize();
    Ok(summaries)
}

/// Inserts or updates an SSH key entry and returns its safe [`SshKeySummary`].
#[tauri::command]
pub async fn vault_upsert_key(
    state: State<'_, AppState>,
    key: SshKeyEntry,
) -> Result<SshKeySummary, SolariusError> {
    let mut saved = state.vault().upsert_key(key).await?;
    let summary = SshKeySummary::from(&saved);
    saved.zeroize();
    Ok(summary)
}

/// Deletes an SSH key entry by ID.
#[tauri::command]
pub async fn vault_delete_key(state: State<'_, AppState>, id: Uuid) -> Result<(), SolariusError> {
    state.vault().delete_key(id).await
}

/// Exports the active unlocked vault to `dest_path`.
#[tauri::command]
pub async fn vault_export(
    state: State<'_, AppState>,
    dest_path: String,
) -> Result<(), SolariusError> {
    export_vault(state.vault(), Path::new(&dest_path)).await
}

/// Imports entries from an external `.solarius` file into the active unlocked vault.
#[tauri::command]
pub async fn vault_import(
    state: State<'_, AppState>,
    source_path: String,
    source_password: String,
    mode: ImportMode,
) -> Result<ImportReport, SolariusError> {
    let source_password = Zeroizing::new(source_password);
    import_vault(
        state.vault(),
        Path::new(&source_path),
        &source_password,
        mode,
    )
    .await
}

/// Imports an existing `.solarius` vault file on first launch when no vault exists yet.
#[tauri::command]
pub async fn vault_import_initial(
    state: State<'_, AppState>,
    source_path: String,
    password: String,
    recovery_key: Option<String>,
) -> Result<VaultStatus, SolariusError> {
    let password = Zeroizing::new(password);
    let recovery_key = recovery_key.map(Zeroizing::new);
    import_initial_vault(
        state.vault(),
        Path::new(&source_path),
        &password,
        recovery_key.as_deref().map(|s| s.as_str()),
    )
    .await
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use tauri::Manager;
    use uuid::Uuid;

    use super::*;
    use crate::security_key::mock::MockSecurityKeyProvider;
    use crate::state::AppState;

    fn mock_app(state: AppState) -> tauri::App<tauri::test::MockRuntime> {
        tauri::test::mock_builder()
            .manage(state)
            .invoke_handler(tauri::generate_handler![
                vault_status,
                vault_create,
                vault_unlock,
                vault_unlock_recovery,
                vault_lock,
                vault_enroll_fido2,
                vault_list_hosts,
                vault_upsert_host,
                vault_delete_host,
                vault_list_groups,
                vault_upsert_group,
                vault_delete_group,
                vault_list_keys,
                vault_upsert_key,
                vault_delete_key,
                vault_export,
                vault_import,
            ])
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .unwrap()
    }

    #[tokio::test]
    async fn vault_list_commands_omit_raw_passwords_and_private_key_pems() {
        let dir = tempfile::tempdir().unwrap();
        let vault_path = dir.path().join("vault.solarius");
        let sk = Arc::new(MockSecurityKeyProvider::with_default_device("Mock"));
        let app = mock_app(AppState::with_security_key_provider(vault_path, sk));
        let state = app.state::<AppState>();

        vault_create(state.clone(), "master-pass".into())
            .await
            .unwrap();

        let host_id = Uuid::new_v4();
        let saved_host = vault_upsert_host(
            state.clone(),
            HostEntry {
                id: host_id,
                group_id: None,
                label: "prod-db".into(),
                hostname: "10.0.0.10".into(),
                port: 22,
                username: "postgres".into(),
                auth: HostAuthMethod::Password {
                    password: "super-secret-db-password".into(),
                },
                notes: String::new(),
                tags: vec![],
                metrics_url: Some("http://127.0.0.1:9100/metrics".into()),
            },
        )
        .await
        .unwrap();
        assert_eq!(
            saved_host.auth,
            HostAuthSummary::Password { has_password: true }
        );
        assert_eq!(
            saved_host.metrics_url.as_deref(),
            Some("http://127.0.0.1:9100/metrics")
        );

        let key_id = Uuid::new_v4();
        let saved_key = vault_upsert_key(
            state.clone(),
            SshKeyEntry {
                id: key_id,
                label: "id_ed25519".into(),
                kind: SshKeyKind::PrivateKey {
                    pem_or_openssh: "-----BEGIN OPENSSH PRIVATE KEY-----\nSECRET_KEY_MATERIAL"
                        .into(),
                    passphrase: Some("key-passphrase-secret".into()),
                },
                created_at_utc: "2026-12-09T00:00:00Z".into(),
            },
        )
        .await
        .unwrap();
        assert_eq!(
            saved_key.kind,
            SshKeyKindSummary::PrivateKey {
                has_passphrase: true
            }
        );

        let hosts_json = serde_json::to_string(&vault_list_hosts(state.clone()).await.unwrap())
            .expect("serialize hosts");
        assert!(!hosts_json.contains("super-secret-db-password"));
        assert!(hosts_json.contains("\"has_password\":true"));
        assert!(hosts_json.contains("http://127.0.0.1:9100/metrics"));

        let keys_json =
            serde_json::to_string(&vault_list_keys(state).await.unwrap()).expect("serialize keys");
        assert!(!keys_json.contains("SECRET_KEY_MATERIAL"));
        assert!(!keys_json.contains("key-passphrase-secret"));
        assert!(keys_json.contains("\"has_passphrase\":true"));
    }

    #[tokio::test]
    async fn vault_ipc_commands_cover_lifecycle_fido2_and_portability() {
        let dir = tempfile::tempdir().unwrap();
        let vault_path = dir.path().join("vault.solarius");
        let export_path = dir.path().join("backup.solarius");
        let sk = Arc::new(MockSecurityKeyProvider::with_default_device("MockYK"));
        let app = mock_app(AppState::with_security_key_provider(vault_path, sk));
        let state = app.state::<AppState>();

        assert!(!vault_status(state.clone()).await.unwrap().exists);
        vault_create(state.clone(), "pass123".into()).await.unwrap();

        let group_id = Uuid::new_v4();
        vault_upsert_group(
            state.clone(),
            HostGroup {
                id: group_id,
                name: "Infra".into(),
                parent_id: None,
            },
        )
        .await
        .unwrap();
        assert_eq!(vault_list_groups(state.clone()).await.unwrap().len(), 1);

        let host_id = Uuid::new_v4();
        vault_upsert_host(
            state.clone(),
            HostEntry {
                id: host_id,
                group_id: Some(group_id),
                label: "bastion".into(),
                hostname: "10.0.0.1".into(),
                port: 22,
                username: "ubuntu".into(),
                auth: HostAuthMethod::None,
                notes: String::new(),
                tags: vec![],
                metrics_url: None,
            },
        )
        .await
        .unwrap();

        let recovery = vault_enroll_fido2(state.clone(), "MockYK".into())
            .await
            .unwrap();
        assert!(recovery.starts_with("SOL-"));

        vault_export(state.clone(), export_path.to_string_lossy().into_owned())
            .await
            .unwrap();

        vault_lock(state.clone()).await.unwrap();
        assert!(!vault_status(state.clone()).await.unwrap().unlocked);

        vault_unlock_recovery(state.clone(), recovery)
            .await
            .unwrap();
        assert!(vault_status(state.clone()).await.unwrap().unlocked);

        vault_lock(state.clone()).await.unwrap();
        vault_unlock(state.clone(), "pass123".into()).await.unwrap();

        let report = vault_import(
            state.clone(),
            export_path.to_string_lossy().into_owned(),
            "pass123".into(),
            ImportMode::Merge,
        )
        .await
        .unwrap();
        assert_eq!(report.added_hosts, 1);
        assert_eq!(report.renamed_hosts, 1);
        assert_eq!(report.added_groups, 1);

        vault_delete_host(state.clone(), host_id).await.unwrap();
        vault_delete_group(state.clone(), group_id).await.unwrap();
        assert_eq!(vault_list_hosts(state.clone()).await.unwrap().len(), 1);
        assert_eq!(vault_list_groups(state).await.unwrap().len(), 1);
    }
}
