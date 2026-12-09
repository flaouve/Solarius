use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::engine::general_purpose::STANDARD_NO_PAD;
use base64::Engine;
use jiff::Timestamp;
use russh::keys::{PublicKey, PublicKeyBase64};
use serde::Serialize;
use sha2::{Digest, Sha256};
use tokio::sync::oneshot;
use uuid::Uuid;

use crate::error::SolariusError;
use crate::vault::manager::VaultManager;
use crate::vault::models::KnownHostEntry;

const HOST_KEY_PROMPT_TIMEOUT: Duration = Duration::from_secs(120);

/// Payload emitted when an unknown SSH host key is encountered during TOFU verification.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct HostKeyPromptPayload {
    pub request_id: Uuid,
    pub host: String,
    pub port: u16,
    pub key_type: String,
    pub fingerprint_sha256: String,
}

/// Thread-safe registry of pending TOFU host-key confirmation prompts.
#[derive(Debug, Default, Clone)]
pub struct PendingHostKeyRegistry {
    pending: Arc<Mutex<HashMap<Uuid, oneshot::Sender<bool>>>>,
}

impl PendingHostKeyRegistry {
    /// Creates an empty registry.
    pub fn new() -> Self {
        Self::default()
    }

    /// Registers a new host-key prompt and returns its correlation ID and decision receiver.
    pub fn register_prompt(&self) -> (Uuid, oneshot::Receiver<bool>) {
        let request_id = Uuid::new_v4();
        let (tx, rx) = oneshot::channel();
        let mut guard = self
            .pending
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.insert(request_id, tx);
        (request_id, rx)
    }

    /// Resolves a pending host-key prompt with the user's accept/reject decision.
    pub fn resolve(&self, request_id: Uuid, accept: bool) -> Result<(), SolariusError> {
        let sender = {
            let mut guard = self
                .pending
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            guard.remove(&request_id)
        };
        let tx = sender.ok_or_else(|| {
            SolariusError::InvalidInput(format!("unknown or expired host key prompt: {request_id}"))
        })?;
        tx.send(accept).map_err(|_| {
            SolariusError::InvalidInput(format!("host key prompt {request_id} already closed"))
        })
    }

    fn remove(&self, request_id: Uuid) {
        let mut guard = self
            .pending
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.remove(&request_id);
    }

    /// Cancels all pending host-key prompts by draining the registry and dropping their senders.
    pub fn cancel_all(&self) {
        let mut guard = self
            .pending
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.clear();
    }
}

struct PendingPromptGuard<'a> {
    registry: &'a PendingHostKeyRegistry,
    request_id: Uuid,
}

impl Drop for PendingPromptGuard<'_> {
    fn drop(&mut self) {
        self.registry.remove(self.request_id);
    }
}

/// Computes the `SHA256:<unpadded_b64>` fingerprint of an SSH public key's wire encoding.
pub fn compute_sha256_fingerprint(key: &PublicKey) -> String {
    let wire_bytes = key.public_key_bytes();
    let digest = Sha256::digest(wire_bytes);
    let encoded = STANDARD_NO_PAD.encode(digest);
    format!("SHA256:{encoded}")
}

/// Verifies a server's SSH public key against the vault's TOFU `known_hosts` store.
///
/// - If `(host, port)` is already pinned and matches, returns `Ok(())`.
/// - If `(host, port)` is pinned with a different key, returns
///   [`SolariusError::HostKeyMismatch`] immediately without modifying the vault.
/// - If `(host, port)` is unknown, emits a TOFU prompt via `on_prompt`, awaits user
///   confirmation up to 120 seconds, and persists the key on acceptance.
pub async fn verify_server_key(
    vault: &VaultManager,
    host: &str,
    port: u16,
    key: &PublicKey,
    registry: &PendingHostKeyRegistry,
    on_prompt: impl FnOnce(HostKeyPromptPayload),
) -> Result<(), SolariusError> {
    let host = host.trim();
    let actual_fp = compute_sha256_fingerprint(key);
    let actual_b64 = key.public_key_base64();
    let key_type = key.algorithm().as_str().to_string();

    let known_hosts = vault.list_known_hosts().await?;
    if let Some(existing) = known_hosts
        .into_iter()
        .find(|entry| entry.host == host && entry.port == port)
    {
        if existing.fingerprint_sha256 == actual_fp && existing.public_key_b64 == actual_b64 {
            return Ok(());
        }
        return Err(SolariusError::HostKeyMismatch {
            expected: existing.fingerprint_sha256,
            actual: actual_fp,
        });
    }

    let (request_id, rx) = registry.register_prompt();
    let _prompt_guard = PendingPromptGuard {
        registry,
        request_id,
    };
    on_prompt(HostKeyPromptPayload {
        request_id,
        host: host.to_string(),
        port,
        key_type: key_type.clone(),
        fingerprint_sha256: actual_fp.clone(),
    });

    match tokio::time::timeout(HOST_KEY_PROMPT_TIMEOUT, rx).await {
        Ok(Ok(true)) => {
            vault
                .upsert_known_host(KnownHostEntry {
                    host: host.to_string(),
                    port,
                    key_type,
                    fingerprint_sha256: actual_fp,
                    public_key_b64: actual_b64,
                    first_seen_utc: Timestamp::now().to_string(),
                })
                .await?;
            Ok(())
        }
        Ok(Ok(false)) => Err(SolariusError::SshProtocol(format!(
            "host key rejected by user for {host}:{port}"
        ))),
        Ok(Err(_)) => Err(SolariusError::SshProtocol(format!(
            "host key prompt cancelled for {host}:{port}"
        ))),
        Err(_) => {
            registry.remove(request_id);
            Err(SolariusError::SshProtocol(format!(
                "host key verification timed out for {host}:{port}"
            )))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::security_key::mock::MockSecurityKeyProvider;
    use crate::vault::models::KnownHostEntry;
    use crate::ssh::test_server::TestOsRng;
    use russh::keys::{Algorithm, HashAlg, PrivateKey, PublicKeyBase64};

    async fn create_unlocked_vault() -> (tempfile::TempDir, VaultManager) {
        let dir = tempfile::tempdir().expect("create tempdir");
        let path = dir.path().join("vault.solarius");
        let sk = Arc::new(MockSecurityKeyProvider::with_default_device("Mock"));
        let mgr = VaultManager::new(path, sk);
        mgr.create("test-master-password")
            .await
            .expect("create vault");
        (dir, mgr)
    }

    fn generate_test_public_key() -> PublicKey {
        PrivateKey::random(&mut TestOsRng, Algorithm::Ed25519)
            .expect("generate ed25519 key")
            .public_key()
            .clone()
    }

    #[test]
    fn compute_sha256_fingerprint_matches_russh_sha256_format() {
        let key = generate_test_public_key();
        let fp = compute_sha256_fingerprint(&key);
        assert!(fp.starts_with("SHA256:"));
        assert!(!fp.contains('='));
        assert_eq!(fp, key.fingerprint(HashAlg::Sha256).to_string());
    }

    #[tokio::test]
    async fn unknown_host_prompts_and_persists_on_accept() {
        let (_dir, vault) = create_unlocked_vault().await;
        let key = generate_test_public_key();
        let expected_fp = compute_sha256_fingerprint(&key);
        let expected_key_type = key.algorithm().as_str().to_string();
        let registry = PendingHostKeyRegistry::new();
        let (prompt_tx, prompt_rx) = oneshot::channel::<HostKeyPromptPayload>();

        let reg_clone = registry.clone();
        let fp_clone = expected_fp.clone();
        let key_type_clone = expected_key_type.clone();
        let resolver = tokio::spawn(async move {
            let payload = prompt_rx.await.expect("receive prompt");
            assert_eq!(payload.host, "127.0.0.1");
            assert_eq!(payload.port, 2222);
            assert_eq!(payload.key_type, key_type_clone);
            assert_eq!(payload.fingerprint_sha256, fp_clone);
            reg_clone
                .resolve(payload.request_id, true)
                .expect("resolve prompt");
        });

        let result = verify_server_key(&vault, "127.0.0.1", 2222, &key, &registry, |payload| {
            let _ = prompt_tx.send(payload);
        })
        .await;

        resolver.await.expect("resolver task");
        assert!(result.is_ok(), "expected Ok(()), got {result:?}");

        let known = vault.list_known_hosts().await.expect("list known hosts");
        assert_eq!(known.len(), 1);
        assert_eq!(known[0].host, "127.0.0.1");
        assert_eq!(known[0].port, 2222);
        assert_eq!(known[0].key_type, key.algorithm().as_str());
        assert_eq!(known[0].fingerprint_sha256, expected_fp);
        assert_eq!(known[0].public_key_b64, key.public_key_base64());
        assert!(!known[0].first_seen_utc.is_empty());
    }

    #[tokio::test]
    async fn unknown_host_rejected_when_user_declines() {
        let (_dir, vault) = create_unlocked_vault().await;
        let key = generate_test_public_key();
        let registry = PendingHostKeyRegistry::new();
        let (prompt_tx, prompt_rx) = oneshot::channel::<HostKeyPromptPayload>();

        let reg_clone = registry.clone();
        let resolver = tokio::spawn(async move {
            let payload = prompt_rx.await.expect("receive prompt");
            reg_clone
                .resolve(payload.request_id, false)
                .expect("resolve prompt");
        });

        let result = verify_server_key(&vault, "127.0.0.1", 2222, &key, &registry, |payload| {
            let _ = prompt_tx.send(payload);
        })
        .await;

        resolver.await.expect("resolver task");
        assert!(matches!(result, Err(SolariusError::SshProtocol(_))));
        assert!(vault.list_known_hosts().await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn known_host_matching_key_succeeds_without_prompt() {
        let (_dir, vault) = create_unlocked_vault().await;
        let key = generate_test_public_key();
        let fp = compute_sha256_fingerprint(&key);
        vault
            .upsert_known_host(KnownHostEntry {
                host: "127.0.0.1".to_string(),
                port: 2222,
                key_type: key.algorithm().as_str().to_string(),
                fingerprint_sha256: fp,
                public_key_b64: key.public_key_base64(),
                first_seen_utc: "2026-12-09T00:00:00Z".to_string(),
            })
            .await
            .expect("seed known host");

        let registry = PendingHostKeyRegistry::new();
        let mut prompted = false;
        let result = verify_server_key(&vault, "127.0.0.1", 2222, &key, &registry, |_| {
            prompted = true;
        })
        .await;

        assert!(result.is_ok());
        assert!(!prompted, "known host should not trigger TOFU prompt");
    }

    #[tokio::test]
    async fn mismatched_host_key_returns_mitm_error_and_preserves_existing() {
        let (_dir, vault) = create_unlocked_vault().await;
        let key_a = generate_test_public_key();
        let key_b = generate_test_public_key();
        let fp_a = compute_sha256_fingerprint(&key_a);
        let fp_b = compute_sha256_fingerprint(&key_b);

        let entry_a = KnownHostEntry {
            host: "127.0.0.1".to_string(),
            port: 2222,
            key_type: key_a.algorithm().as_str().to_string(),
            fingerprint_sha256: fp_a.clone(),
            public_key_b64: key_a.public_key_base64(),
            first_seen_utc: "2026-12-09T00:00:00Z".to_string(),
        };
        vault
            .upsert_known_host(entry_a.clone())
            .await
            .expect("seed key_a");

        let registry = PendingHostKeyRegistry::new();
        let mut prompted = false;
        let result = verify_server_key(&vault, "127.0.0.1", 2222, &key_b, &registry, |_| {
            prompted = true;
        })
        .await;

        assert!(!prompted, "MITM mismatch must abort without prompting");
        assert_eq!(
            result,
            Err(SolariusError::HostKeyMismatch {
                expected: fp_a,
                actual: fp_b,
            })
        );
        let stored = vault.list_known_hosts().await.expect("list known hosts");
        assert_eq!(stored, vec![entry_a]);
    }

    #[test]
    fn pending_registry_resolve_unknown_id_returns_invalid_input() {
        let registry = PendingHostKeyRegistry::new();
        let err = registry
            .resolve(Uuid::new_v4(), true)
            .expect_err("unknown id should fail");
        assert!(matches!(err, SolariusError::InvalidInput(_)));
    }

    #[tokio::test]
    async fn dropped_verify_server_key_future_cleans_up_pending_registry() {
        let (_dir, vault) = create_unlocked_vault().await;
        let vault = Arc::new(vault);
        let key = generate_test_public_key();
        let registry = PendingHostKeyRegistry::new();
        let (prompt_tx, prompt_rx) = oneshot::channel::<HostKeyPromptPayload>();

        let vault_clone = Arc::clone(&vault);
        let key_clone = key.clone();
        let reg_clone = registry.clone();
        let handle = tokio::spawn(async move {
            let _ = verify_server_key(&vault_clone, "127.0.0.1", 2222, &key_clone, &reg_clone, |payload| {
                let _ = prompt_tx.send(payload);
            })
            .await;
        });

        let payload = prompt_rx.await.expect("receive prompt");
        handle.abort();
        let _ = handle.await;

        let err = registry
            .resolve(payload.request_id, true)
            .expect_err("aborted prompt must be removed from registry");
        assert!(matches!(err, SolariusError::InvalidInput(_)));
    }
}
