use std::collections::{HashMap, HashSet};
use std::path::Path;

use serde::{Deserialize, Serialize};
use uuid::Uuid;
use zeroize::{Zeroize, Zeroizing};

use crate::error::SolariusError;
use crate::vault::crypto::{derive_argon2id_kek, unwrap_key};
use crate::vault::format::read_vault_envelope;
use crate::vault::manager::{decrypt_payload, VaultManager, VaultStatus};
use crate::vault::models::{HostAuthMethod, VaultPayload};

/// Strategy for importing entries from an external `.solarius` vault file.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ImportMode {
    /// Replaces the active vault payload with the imported payload.
    Replace,
    /// Merges imported groups, keys, hosts, and known hosts into the active vault.
    Merge,
}

/// Summary of entries added or renamed during a vault import operation.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct ImportReport {
    /// Number of host entries added to the active vault.
    pub added_hosts: usize,
    /// Number of imported host entries renamed with `" (Imported)"` due to UUID collisions.
    pub renamed_hosts: usize,
    /// Number of SSH key entries added to the active vault.
    pub added_keys: usize,
    /// Number of host groups added to the active vault.
    pub added_groups: usize,
}

/// Exports the currently unlocked vault to `dest_path` using a fresh payload nonce
/// while preserving the active vault's encryption and key slots.
pub async fn export_vault(manager: &VaultManager, dest_path: &Path) -> Result<(), SolariusError> {
    manager.export_to_path(dest_path).await
}

/// Imports an existing `.solarius` vault from `source_path` as the initial local vault
/// when no vault exists yet at `manager.vault_path()`, unlocking it on success.
pub async fn import_initial_vault(
    manager: &VaultManager,
    source_path: &Path,
    password: &str,
    recovery_key: Option<&str>,
) -> Result<VaultStatus, SolariusError> {
    manager
        .import_initial(source_path, password, recovery_key)
        .await
}

/// Imports entries from an external `.solarius` vault at `source_path` into the active unlocked vault.
///
/// The source vault is read, authenticated, and decrypted before any mutation to the active vault.
pub async fn import_vault(
    manager: &VaultManager,
    source_path: &Path,
    source_password: &str,
    mode: ImportMode,
) -> Result<ImportReport, SolariusError> {
    manager.ensure_unlocked().await?;

    let (aad, header, ciphertext) = read_vault_envelope(source_path)?;
    let salt = header.kdf.salt_bytes()?;
    let argon2_kek = derive_argon2id_kek(source_password, &salt, &header.kdf)?;

    let source_mek = if !header.fido2_slots.is_empty() {
        manager.unwrap_mek_with_fido2(&header, &argon2_kek).await?
    } else {
        let slot = header.password_slot.as_ref().ok_or_else(|| {
            SolariusError::VaultFormat("vault has neither password nor FIDO2 slot".to_string())
        })?;
        unwrap_key(&argon2_kek, &slot.wrapped_mek_b64)
            .map_err(|_| SolariusError::InvalidCredentials("invalid master password".into()))?
    };

    let source_payload = Zeroizing::new(decrypt_payload(&source_mek, &header, &ciphertext, &aad)?);

    manager
        .mutate_and_save(|target| match mode {
            ImportMode::Replace => {
                let report = ImportReport {
                    added_hosts: source_payload.hosts.len(),
                    renamed_hosts: 0,
                    added_keys: source_payload.keys.len(),
                    added_groups: source_payload.groups.len(),
                };
                target.zeroize();
                *target = (*source_payload).clone();
                Ok(report)
            }
            ImportMode::Merge => Ok(merge_payloads(target, &source_payload)),
        })
        .await
}

fn merge_payloads(target: &mut VaultPayload, source: &VaultPayload) -> ImportReport {
    let mut report = ImportReport::default();

    let mut existing_group_ids: HashSet<Uuid> = target.groups.iter().map(|g| g.id).collect();
    let mut group_id_map: HashMap<Uuid, Uuid> = HashMap::new();
    let mut pending_groups = Vec::with_capacity(source.groups.len());

    for group in &source.groups {
        let mut cloned = group.clone();
        if existing_group_ids.contains(&cloned.id) {
            let new_id = Uuid::new_v4();
            group_id_map.insert(cloned.id, new_id);
            cloned.id = new_id;
            cloned.name = format!("{} (Imported)", cloned.name);
        }
        existing_group_ids.insert(cloned.id);
        pending_groups.push(cloned);
    }

    for mut group in pending_groups {
        if let Some(parent_id) = group.parent_id {
            if let Some(&remapped) = group_id_map.get(&parent_id) {
                group.parent_id = Some(remapped);
            }
        }
        target.groups.push(group);
        report.added_groups += 1;
    }

    let mut existing_key_ids: HashSet<Uuid> = target.keys.iter().map(|k| k.id).collect();
    let mut key_id_map: HashMap<Uuid, Uuid> = HashMap::new();

    for key in &source.keys {
        let mut cloned = key.clone();
        if existing_key_ids.contains(&cloned.id) {
            let new_id = Uuid::new_v4();
            key_id_map.insert(cloned.id, new_id);
            cloned.id = new_id;
            cloned.label = format!("{} (Imported)", cloned.label);
        }
        existing_key_ids.insert(cloned.id);
        target.keys.push(cloned);
        report.added_keys += 1;
    }

    let mut existing_host_ids: HashSet<Uuid> = target.hosts.iter().map(|h| h.id).collect();

    for host in &source.hosts {
        let mut cloned = host.clone();
        if let Some(group_id) = cloned.group_id {
            if let Some(&remapped) = group_id_map.get(&group_id) {
                cloned.group_id = Some(remapped);
            }
        }
        if let HostAuthMethod::Key { key_id } = &mut cloned.auth {
            if let Some(&remapped) = key_id_map.get(key_id) {
                *key_id = remapped;
            }
        }
        if existing_host_ids.contains(&cloned.id) {
            cloned.id = Uuid::new_v4();
            cloned.label = format!("{} (Imported)", cloned.label);
            report.renamed_hosts += 1;
        }
        existing_host_ids.insert(cloned.id);
        target.hosts.push(cloned);
        report.added_hosts += 1;
    }

    for kh in &source.known_hosts {
        let already_pinned = target
            .known_hosts
            .iter()
            .any(|existing| existing.host == kh.host && existing.port == kh.port);
        if !already_pinned {
            target.known_hosts.push(kh.clone());
        }
    }

    report
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use uuid::Uuid;

    use super::*;
    use crate::error::SolariusError;
    use crate::security_key::mock::MockSecurityKeyProvider;
    use crate::vault::format::read_vault_envelope;
    use crate::vault::manager::VaultManager;
    use crate::vault::models::{
        HostAuthMethod, HostEntry, HostGroup, KnownHostEntry, SshKeyEntry, SshKeyKind,
    };

    #[tokio::test]
    async fn merge_import_clones_duplicate_uuid_with_imported_suffix() {
        let dir = tempfile::tempdir().unwrap();
        let source_path = dir.path().join("source.solarius");
        let target_path = dir.path().join("target.solarius");

        let shared_host_id = Uuid::new_v4();
        let shared_group_id = Uuid::new_v4();
        let shared_key_id = Uuid::new_v4();

        let source_sk = Arc::new(MockSecurityKeyProvider::with_default_device("SourceMock"));
        let source_mgr = VaultManager::new(source_path.clone(), source_sk);
        source_mgr.create("source-pass").await.unwrap();
        source_mgr
            .upsert_group(HostGroup {
                id: shared_group_id,
                name: "Prod".into(),
                parent_id: None,
            })
            .await
            .unwrap();
        source_mgr
            .upsert_key(SshKeyEntry {
                id: shared_key_id,
                label: "deploy-key".into(),
                kind: SshKeyKind::Agent,
                created_at_utc: "2026-12-09T00:00:00Z".into(),
            })
            .await
            .unwrap();
        source_mgr
            .upsert_host(HostEntry {
                id: shared_host_id,
                group_id: Some(shared_group_id),
                label: "web-01".into(),
                hostname: "10.0.0.2".into(),
                port: 22,
                username: "deploy".into(),
                auth: HostAuthMethod::Key {
                    key_id: shared_key_id,
                },
                notes: "from source".into(),
                tags: vec![],
                metrics_url: None,
            })
            .await
            .unwrap();

        let target_sk = Arc::new(MockSecurityKeyProvider::with_default_device("TargetMock"));
        let target_mgr = VaultManager::new(target_path, target_sk);
        target_mgr.create("target-pass").await.unwrap();
        target_mgr
            .upsert_group(HostGroup {
                id: shared_group_id,
                name: "Prod".into(),
                parent_id: None,
            })
            .await
            .unwrap();
        target_mgr
            .upsert_key(SshKeyEntry {
                id: shared_key_id,
                label: "deploy-key".into(),
                kind: SshKeyKind::Agent,
                created_at_utc: "2026-12-09T00:00:00Z".into(),
            })
            .await
            .unwrap();
        target_mgr
            .upsert_host(HostEntry {
                id: shared_host_id,
                group_id: Some(shared_group_id),
                label: "web-01".into(),
                hostname: "10.0.0.1".into(),
                port: 22,
                username: "admin".into(),
                auth: HostAuthMethod::Key {
                    key_id: shared_key_id,
                },
                notes: "original".into(),
                tags: vec![],
                metrics_url: None,
            })
            .await
            .unwrap();

        let report = import_vault(&target_mgr, &source_path, "source-pass", ImportMode::Merge)
            .await
            .unwrap();

        assert_eq!(report.added_hosts, 1);
        assert_eq!(report.renamed_hosts, 1);
        assert_eq!(report.added_keys, 1);
        assert_eq!(report.added_groups, 1);

        let hosts = target_mgr.list_hosts().await.unwrap();
        assert_eq!(hosts.len(), 2);
        let original = hosts.iter().find(|h| h.id == shared_host_id).unwrap();
        assert_eq!(original.label, "web-01");
        let imported = hosts.iter().find(|h| h.id != shared_host_id).unwrap();
        assert_eq!(imported.label, "web-01 (Imported)");

        let groups = target_mgr.list_groups().await.unwrap();
        assert_eq!(groups.len(), 2);
        let imported_group = groups.iter().find(|g| g.id != shared_group_id).unwrap();
        assert_eq!(imported_group.name, "Prod (Imported)");
        assert_eq!(imported.group_id, Some(imported_group.id));

        let keys = target_mgr.list_keys().await.unwrap();
        assert_eq!(keys.len(), 2);
        let imported_key = keys.iter().find(|k| k.id != shared_key_id).unwrap();
        assert_eq!(imported_key.label, "deploy-key (Imported)");
        assert_eq!(
            imported.auth,
            HostAuthMethod::Key {
                key_id: imported_key.id
            }
        );
    }

    #[tokio::test]
    async fn import_with_wrong_password_leaves_active_vault_untouched() {
        let dir = tempfile::tempdir().unwrap();
        let source_path = dir.path().join("source.solarius");
        let target_path = dir.path().join("target.solarius");

        let source_sk = Arc::new(MockSecurityKeyProvider::with_default_device("SourceMock"));
        let source_mgr = VaultManager::new(source_path.clone(), source_sk);
        source_mgr.create("correct-source-pass").await.unwrap();
        source_mgr
            .upsert_host(HostEntry {
                id: Uuid::new_v4(),
                group_id: None,
                label: "src-host".into(),
                hostname: "10.0.0.99".into(),
                port: 22,
                username: "root".into(),
                auth: HostAuthMethod::None,
                notes: String::new(),
                tags: vec![],
                metrics_url: None,
            })
            .await
            .unwrap();

        let target_sk = Arc::new(MockSecurityKeyProvider::with_default_device("TargetMock"));
        let target_mgr = VaultManager::new(target_path, target_sk);
        target_mgr.create("target-pass").await.unwrap();
        let existing_id = Uuid::new_v4();
        target_mgr
            .upsert_host(HostEntry {
                id: existing_id,
                group_id: None,
                label: "existing-host".into(),
                hostname: "10.0.0.1".into(),
                port: 22,
                username: "admin".into(),
                auth: HostAuthMethod::None,
                notes: String::new(),
                tags: vec![],
                metrics_url: None,
            })
            .await
            .unwrap();

        let err = import_vault(
            &target_mgr,
            &source_path,
            "wrong-password",
            ImportMode::Replace,
        )
        .await
        .unwrap_err();
        assert!(matches!(err, SolariusError::InvalidCredentials(_)));

        let hosts = target_mgr.list_hosts().await.unwrap();
        assert_eq!(hosts.len(), 1);
        assert_eq!(hosts[0].id, existing_id);
        assert_eq!(hosts[0].label, "existing-host");
    }

    #[tokio::test]
    async fn export_and_replace_import_roundtrip_uses_fresh_nonce() {
        let dir = tempfile::tempdir().unwrap();
        let source_path = dir.path().join("source.solarius");
        let exported_path = dir.path().join("exported.solarius");
        let target_path = dir.path().join("target.solarius");

        let source_sk = Arc::new(MockSecurityKeyProvider::with_default_device("SourceMock"));
        let source_mgr = VaultManager::new(source_path.clone(), source_sk);
        source_mgr.create("source-pass").await.unwrap();
        let src_host_id = Uuid::new_v4();
        source_mgr
            .upsert_host(HostEntry {
                id: src_host_id,
                group_id: None,
                label: "exported-host".into(),
                hostname: "10.1.2.3".into(),
                port: 22,
                username: "ops".into(),
                auth: HostAuthMethod::None,
                notes: String::new(),
                tags: vec![],
                metrics_url: None,
            })
            .await
            .unwrap();

        export_vault(&source_mgr, &exported_path).await.unwrap();

        let (_, src_header, _) = read_vault_envelope(&source_path).unwrap();
        let (_, exp_header, _) = read_vault_envelope(&exported_path).unwrap();
        assert_ne!(src_header.nonce_b64, exp_header.nonce_b64);

        let target_sk = Arc::new(MockSecurityKeyProvider::with_default_device("TargetMock"));
        let target_mgr = VaultManager::new(target_path, target_sk);
        target_mgr.create("target-pass").await.unwrap();
        target_mgr
            .upsert_host(HostEntry {
                id: Uuid::new_v4(),
                group_id: None,
                label: "old-host".into(),
                hostname: "10.0.0.1".into(),
                port: 22,
                username: "old".into(),
                auth: HostAuthMethod::None,
                notes: String::new(),
                tags: vec![],
                metrics_url: None,
            })
            .await
            .unwrap();

        let report = import_vault(
            &target_mgr,
            &exported_path,
            "source-pass",
            ImportMode::Replace,
        )
        .await
        .unwrap();
        assert_eq!(report.added_hosts, 1);
        assert_eq!(report.renamed_hosts, 0);

        let hosts = target_mgr.list_hosts().await.unwrap();
        assert_eq!(hosts.len(), 1);
        assert_eq!(hosts[0].id, src_host_id);
        assert_eq!(hosts[0].label, "exported-host");
    }

    #[tokio::test]
    async fn export_and_import_require_unlocked_vault() {
        let dir = tempfile::tempdir().unwrap();
        let vault_path = dir.path().join("vault.solarius");
        let export_path = dir.path().join("export.solarius");

        let sk = Arc::new(MockSecurityKeyProvider::with_default_device("Mock"));
        let mgr = VaultManager::new(vault_path.clone(), sk);
        mgr.create("pass").await.unwrap();
        mgr.lock().await;

        assert!(matches!(
            export_vault(&mgr, &export_path).await,
            Err(SolariusError::VaultLocked)
        ));
        assert!(matches!(
            import_vault(&mgr, &vault_path, "pass", ImportMode::Merge).await,
            Err(SolariusError::VaultLocked)
        ));
    }

    #[tokio::test]
    async fn merge_import_preserves_existing_known_hosts_and_adds_new_ones() {
        let dir = tempfile::tempdir().unwrap();
        let source_path = dir.path().join("source.solarius");
        let target_path = dir.path().join("target.solarius");

        let source_sk = Arc::new(MockSecurityKeyProvider::with_default_device("SourceMock"));
        let source_mgr = VaultManager::new(source_path.clone(), source_sk);
        source_mgr.create("source-pass").await.unwrap();
        source_mgr
            .upsert_known_host(KnownHostEntry {
                host: "10.0.0.1".into(),
                port: 22,
                key_type: "ssh-ed25519".into(),
                fingerprint_sha256: "SHA256:source-fp".into(),
                public_key_b64: "c291cmNl".into(),
                first_seen_utc: "2026-12-09T01:00:00Z".into(),
            })
            .await
            .unwrap();
        source_mgr
            .upsert_known_host(KnownHostEntry {
                host: "10.0.0.2".into(),
                port: 22,
                key_type: "ssh-ed25519".into(),
                fingerprint_sha256: "SHA256:new-fp".into(),
                public_key_b64: "bmV3".into(),
                first_seen_utc: "2026-12-09T01:00:00Z".into(),
            })
            .await
            .unwrap();

        let target_sk = Arc::new(MockSecurityKeyProvider::with_default_device("TargetMock"));
        let target_mgr = VaultManager::new(target_path, target_sk);
        target_mgr.create("target-pass").await.unwrap();
        target_mgr
            .upsert_known_host(KnownHostEntry {
                host: "10.0.0.1".into(),
                port: 22,
                key_type: "ssh-ed25519".into(),
                fingerprint_sha256: "SHA256:target-fp".into(),
                public_key_b64: "dGFyZ2V0".into(),
                first_seen_utc: "2026-12-09T00:00:00Z".into(),
            })
            .await
            .unwrap();

        import_vault(&target_mgr, &source_path, "source-pass", ImportMode::Merge)
            .await
            .unwrap();

        let known = target_mgr.list_known_hosts().await.unwrap();
        assert_eq!(known.len(), 2);
        let existing = known.iter().find(|k| k.host == "10.0.0.1").unwrap();
        assert_eq!(existing.fingerprint_sha256, "SHA256:target-fp");
        let added = known.iter().find(|k| k.host == "10.0.0.2").unwrap();
        assert_eq!(added.fingerprint_sha256, "SHA256:new-fp");
    }

    #[tokio::test]
    async fn import_initial_vault_rejects_when_vault_already_exists() {
        let dir = tempfile::tempdir().unwrap();
        let source_path = dir.path().join("source.solarius");
        let target_path = dir.path().join("target.solarius");

        let source_sk = Arc::new(MockSecurityKeyProvider::with_default_device("SourceMock"));
        let source_mgr = VaultManager::new(source_path.clone(), source_sk);
        source_mgr.create("source-pass").await.unwrap();

        let target_sk = Arc::new(MockSecurityKeyProvider::with_default_device("TargetMock"));
        let target_mgr = VaultManager::new(target_path, target_sk);
        target_mgr.create("target-pass").await.unwrap();

        let err = import_initial_vault(&target_mgr, &source_path, "source-pass", None)
            .await
            .unwrap_err();
        assert!(matches!(err, SolariusError::VaultAlreadyExists));
    }

    #[tokio::test]
    async fn import_initial_vault_rejects_wrong_password_and_corrupt_file_leaving_target_nonexistent()
    {
        let dir = tempfile::tempdir().unwrap();
        let source_path = dir.path().join("source.solarius");
        let corrupt_path = dir.path().join("corrupt.solarius");
        let target_path = dir.path().join("target.solarius");

        let source_sk = Arc::new(MockSecurityKeyProvider::with_default_device("SourceMock"));
        let source_mgr = VaultManager::new(source_path.clone(), source_sk);
        source_mgr.create("source-pass").await.unwrap();

        std::fs::write(&corrupt_path, b"not-a-valid-solarius-vault").unwrap();

        let target_sk = Arc::new(MockSecurityKeyProvider::with_default_device("TargetMock"));
        let target_mgr = VaultManager::new(target_path.clone(), target_sk);

        let wrong_pw_err = import_initial_vault(&target_mgr, &source_path, "wrong-pass", None)
            .await
            .unwrap_err();
        assert!(matches!(wrong_pw_err, SolariusError::InvalidCredentials(_)));
        assert!(!target_path.exists());
        assert!(!target_mgr.status().await.unwrap().exists);

        let corrupt_err = import_initial_vault(&target_mgr, &corrupt_path, "source-pass", None)
            .await
            .unwrap_err();
        assert!(matches!(corrupt_err, SolariusError::VaultFormat(_)));
        assert!(!target_path.exists());
        assert!(!target_mgr.status().await.unwrap().exists);
    }

    #[tokio::test]
    async fn import_initial_vault_copies_valid_vault_and_unlocks() {
        let dir = tempfile::tempdir().unwrap();
        let source_path = dir.path().join("source.solarius");
        let target_path = dir.path().join("target.solarius");

        let host_id = Uuid::new_v4();
        let source_sk = Arc::new(MockSecurityKeyProvider::with_default_device("SourceMock"));
        let source_mgr = VaultManager::new(source_path.clone(), source_sk);
        source_mgr.create("source-pass").await.unwrap();
        source_mgr
            .upsert_host(HostEntry {
                id: host_id,
                group_id: None,
                label: "imported-host".into(),
                hostname: "10.0.0.42".into(),
                port: 22,
                username: "admin".into(),
                auth: HostAuthMethod::None,
                notes: "backup".into(),
                tags: vec!["prod".into()],
                metrics_url: None,
            })
            .await
            .unwrap();

        let target_sk = Arc::new(MockSecurityKeyProvider::with_default_device("TargetMock"));
        let target_mgr = VaultManager::new(target_path.clone(), target_sk);

        let status = import_initial_vault(&target_mgr, &source_path, "source-pass", None)
            .await
            .unwrap();
        assert!(status.exists);
        assert!(status.unlocked);
        assert!(target_path.exists());

        let (_, source_header, _) = read_vault_envelope(&source_path).unwrap();
        let (_, target_header, _) = read_vault_envelope(&target_path).unwrap();
        assert_ne!(
            target_header.nonce_b64, source_header.nonce_b64,
            "imported vault must rotate nonce_b64 to avoid (MEK, nonce) reuse"
        );

        let hosts = target_mgr.list_hosts().await.unwrap();
        assert_eq!(hosts.len(), 1);
        assert_eq!(hosts[0].id, host_id);
        assert_eq!(hosts[0].label, "imported-host");

        target_mgr.lock().await;
        target_mgr.unlock_with_password("source-pass").await.unwrap();
        assert!(target_mgr.status().await.unwrap().unlocked);
    }

    #[tokio::test]
    async fn import_initial_vault_supports_recovery_key_for_fido2_vault() {
        let dir = tempfile::tempdir().unwrap();
        let source_path = dir.path().join("source-fido2.solarius");
        let target_path = dir.path().join("target-fido2.solarius");

        let source_sk = Arc::new(MockSecurityKeyProvider::with_default_device("SourceKey"));
        let source_mgr = VaultManager::new(source_path.clone(), source_sk);
        source_mgr.create("source-pass").await.unwrap();
        let recovery_key = source_mgr.enroll_fido2("SourceKey").await.unwrap();

        // Target has no matching hardware key enrolled, so recovery key is used.
        let target_sk = Arc::new(MockSecurityKeyProvider::with_default_device("OtherKey"));
        let target_mgr = VaultManager::new(target_path.clone(), target_sk);

        let status = import_initial_vault(&target_mgr, &source_path, "", Some(&recovery_key))
            .await
            .unwrap();
        assert!(status.exists);
        assert!(status.unlocked);
        assert!(status.fido2_enabled);
        assert!(target_path.exists());
    }
}
