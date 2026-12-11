use std::path::{Path, PathBuf};
use std::sync::Arc;

use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use rand::rngs::OsRng;
use rand::RngCore;
use serde::{Deserialize, Serialize};
use tokio::sync::RwLock;
use uuid::Uuid;
use zeroize::{Zeroize, Zeroizing};

use crate::error::SolariusError;
use crate::security_key::SecurityKeyProvider;
use crate::vault::crypto::{
    decode_fixed_b64, derive_argon2id_kek, derive_fido2_kek, derive_recovery_kek,
    generate_recovery_key, open_with_aad, parse_recovery_key, unwrap_key, wrap_key, KdfParams,
};
use crate::vault::format::{
    read_vault_envelope, write_vault_file_atomic, Fido2Slot, PasswordSlot, RecoverySlot,
    VaultHeader,
};
use crate::vault::models::{
    AppSettings, HostEntry, HostGroup, KnownHostEntry, SshKeyEntry, VaultPayload,
};

/// Summary of an enrolled FIDO2 security key slot (safe to expose while locked).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct Fido2SlotSummary {
    /// Unique identifier for this enrolled FIDO2 slot.
    pub id: Uuid,
    /// User-assigned label for the security key.
    pub label: String,
}

/// Current vault lock and FIDO2 enrollment status.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct VaultStatus {
    /// Whether a vault file exists at the configured path.
    pub exists: bool,
    /// Whether the vault is currently unlocked in memory.
    pub unlocked: bool,
    /// Whether FIDO2 2FA is active on this vault.
    pub fido2_enabled: bool,
    /// Enrolled FIDO2 key summaries.
    pub fido2_keys: Vec<Fido2SlotSummary>,
}

struct UnlockedVaultState {
    header: VaultHeader,
    payload: VaultPayload,
    mek: Zeroizing<[u8; 32]>,
    argon2_kek: Zeroizing<[u8; 32]>,
}

impl Drop for UnlockedVaultState {
    fn drop(&mut self) {
        self.payload.zeroize();
    }
}

type LockHook = Box<
    dyn Fn() -> std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send>> + Send + Sync,
>;

/// Thread-safe manager for `.solarius` vault lifecycle, FIDO2 2FA, recovery, and CRUD.
pub struct VaultManager {
    vault_path: PathBuf,
    security_key: Arc<dyn SecurityKeyProvider>,
    state: RwLock<Option<UnlockedVaultState>>,
    lock_hooks: std::sync::Mutex<Vec<LockHook>>,
}

impl std::fmt::Debug for VaultManager {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("VaultManager")
            .field("vault_path", &self.vault_path)
            .finish_non_exhaustive()
    }
}

impl VaultManager {
    /// Creates a new [`VaultManager`] targeting `vault_path` with the given `security_key` provider.
    pub fn new(vault_path: PathBuf, security_key: Arc<dyn SecurityKeyProvider>) -> Self {
        Self {
            vault_path,
            security_key,
            state: RwLock::new(None),
            lock_hooks: std::sync::Mutex::new(Vec::new()),
        }
    }

    /// Returns the configured [`SecurityKeyProvider`].
    pub fn security_key(&self) -> &Arc<dyn SecurityKeyProvider> {
        &self.security_key
    }

    /// Registers an async callback invoked whenever [`VaultManager::lock`] is called.
    pub fn register_lock_hook<F, Fut>(&self, hook: F)
    where
        F: Fn() -> Fut + Send + Sync + 'static,
        Fut: std::future::Future<Output = ()> + Send + 'static,
    {
        let mut hooks = self
            .lock_hooks
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        hooks.push(Box::new(move || Box::pin(hook())));
    }

    /// Returns the configured `.solarius` vault file path.
    pub fn vault_path(&self) -> &Path {
        &self.vault_path
    }

    /// Returns the current lock/existence/FIDO2 status of the vault.
    pub async fn status(&self) -> Result<VaultStatus, SolariusError> {
        let guard = self.state.read().await;
        if let Some(unlocked) = guard.as_ref() {
            return Ok(VaultStatus {
                exists: true,
                unlocked: true,
                fido2_enabled: !unlocked.header.fido2_slots.is_empty(),
                fido2_keys: summarize_fido2_slots(&unlocked.header),
            });
        }
        drop(guard);

        match read_vault_envelope(&self.vault_path) {
            Ok((_aad, header, _ct)) => Ok(VaultStatus {
                exists: true,
                unlocked: false,
                fido2_enabled: !header.fido2_slots.is_empty(),
                fido2_keys: summarize_fido2_slots(&header),
            }),
            Err(SolariusError::VaultNotFound) => Ok(VaultStatus {
                exists: false,
                unlocked: false,
                fido2_enabled: false,
                fido2_keys: Vec::new(),
            }),
            Err(err) => Err(err),
        }
    }

    /// Creates and unlocks a new password-protected `.solarius` vault at `vault_path`.
    pub async fn create(&self, password: &str) -> Result<(), SolariusError> {
        let mut guard = self.state.write().await;
        if self.vault_path.exists() {
            return Err(SolariusError::VaultAlreadyExists);
        }

        let mut mek = Zeroizing::new([0u8; 32]);
        OsRng.fill_bytes(&mut *mek);

        let kdf = KdfParams::new_random();
        let salt = kdf.salt_bytes()?;
        let argon2_kek = derive_argon2id_kek(password, &salt, &kdf)?;
        let wrapped_mek_b64 = wrap_key(&argon2_kek, &mek)?;
        let wrapped_kek_b64 = wrap_key(&mek, &argon2_kek)?;

        let mut nonce = [0u8; 12];
        OsRng.fill_bytes(&mut nonce);

        let header = VaultHeader {
            kdf,
            nonce_b64: BASE64.encode(nonce),
            password_slot: Some(PasswordSlot { wrapped_mek_b64 }),
            fido2_slots: Vec::new(),
            recovery_slot: None,
            wrapped_kek_b64: Some(wrapped_kek_b64),
        };
        let payload = VaultPayload::default();

        write_vault_file_atomic(&self.vault_path, &header, &payload, &mek)?;

        *guard = Some(UnlockedVaultState {
            header,
            payload,
            mek,
            argon2_kek,
        });
        Ok(())
    }

    /// Imports an existing `.solarius` vault file on first launch when no vault exists yet,
    /// verifying credentials and decrypting before atomically writing to `vault_path`.
    pub async fn import_initial(
        &self,
        source_path: &Path,
        password: &str,
        recovery_key: Option<&str>,
    ) -> Result<VaultStatus, SolariusError> {
        let mut guard = self.state.write().await;
        if guard.is_some() || self.vault_path.exists() {
            return Err(SolariusError::VaultAlreadyExists);
        }

        let (aad, mut header, ciphertext) = read_vault_envelope(source_path)?;

        let (mek, argon2_kek) =
            if let Some(rec_key) = recovery_key.map(str::trim).filter(|k| !k.is_empty()) {
                let raw_recovery = parse_recovery_key(rec_key)?;
                let recovery_slot = header.recovery_slot.as_ref().ok_or_else(|| {
                    SolariusError::InvalidCredentials(
                        "no recovery key configured for vault".to_string(),
                    )
                })?;
                let rec_salt: [u8; 16] =
                    decode_fixed_b64(&recovery_slot.salt_b64, "recovery_slot.salt_b64")?;
                let rec_kek = derive_recovery_kek(&raw_recovery, &rec_salt)?;
                let mek = unwrap_key(&rec_kek, &recovery_slot.wrapped_mek_b64).map_err(|_| {
                    SolariusError::InvalidCredentials("invalid recovery key".to_string())
                })?;
                let wrapped_kek_b64 = header.wrapped_kek_b64.as_deref().ok_or_else(|| {
                    SolariusError::VaultFormat(
                        "missing wrapped_kek_b64 for recovery unlock".to_string(),
                    )
                })?;
                let argon2_kek = unwrap_key(&mek, wrapped_kek_b64)?;
                (mek, argon2_kek)
            } else {
                let salt = header.kdf.salt_bytes()?;
                let argon2_kek = derive_argon2id_kek(password, &salt, &header.kdf)?;
                let mek = if !header.fido2_slots.is_empty() {
                    self.unwrap_mek_with_fido2(&header, &argon2_kek).await?
                } else {
                    let slot = header.password_slot.as_ref().ok_or_else(|| {
                        SolariusError::VaultFormat(
                            "vault has neither password nor FIDO2 slot".to_string(),
                        )
                    })?;
                    unwrap_key(&argon2_kek, &slot.wrapped_mek_b64).map_err(|_| {
                        SolariusError::InvalidCredentials("invalid master password".into())
                    })?
                };
                (mek, argon2_kek)
            };

        let mut payload = Zeroizing::new(decrypt_payload(&mek, &header, &ciphertext, &aad)?);
        header.refresh_nonce();
        write_vault_file_atomic(&self.vault_path, &header, &payload, &mek)?;

        let status = VaultStatus {
            exists: true,
            unlocked: true,
            fido2_enabled: !header.fido2_slots.is_empty(),
            fido2_keys: summarize_fido2_slots(&header),
        };
        *guard = Some(UnlockedVaultState {
            header,
            payload: std::mem::take(&mut *payload),
            mek,
            argon2_kek,
        });
        Ok(status)
    }

    /// Unlocks the vault using the master password (and an enrolled FIDO2 key if 2FA is active).
    pub async fn unlock_with_password(&self, password: &str) -> Result<(), SolariusError> {
        let (aad, header, ciphertext) = read_vault_envelope(&self.vault_path)?;

        let salt = header.kdf.salt_bytes()?;
        let argon2_kek = derive_argon2id_kek(password, &salt, &header.kdf)?;

        let mek = if !header.fido2_slots.is_empty() {
            self.unwrap_mek_with_fido2(&header, &argon2_kek).await?
        } else {
            let slot = header.password_slot.as_ref().ok_or_else(|| {
                SolariusError::VaultFormat("vault has neither password nor FIDO2 slot".to_string())
            })?;
            unwrap_key(&argon2_kek, &slot.wrapped_mek_b64)
                .map_err(|_| SolariusError::InvalidCredentials("invalid master password".into()))?
        };

        let payload = decrypt_payload(&mek, &header, &ciphertext, &aad)?;
        let mut guard = self.state.write().await;
        *guard = Some(UnlockedVaultState {
            header,
            payload,
            mek,
            argon2_kek,
        });
        Ok(())
    }

    /// Unlocks the vault using a `SOL-...` recovery key when hardware keys are unavailable.
    pub async fn unlock_with_recovery(&self, recovery_key: &str) -> Result<(), SolariusError> {
        let raw_recovery = parse_recovery_key(recovery_key)?;
        let (aad, header, ciphertext) = read_vault_envelope(&self.vault_path)?;

        let recovery_slot = header.recovery_slot.as_ref().ok_or_else(|| {
            SolariusError::InvalidCredentials("no recovery key configured for vault".to_string())
        })?;
        let rec_salt: [u8; 16] =
            decode_fixed_b64(&recovery_slot.salt_b64, "recovery_slot.salt_b64")?;
        let rec_kek = derive_recovery_kek(&raw_recovery, &rec_salt)?;

        let mek = unwrap_key(&rec_kek, &recovery_slot.wrapped_mek_b64)
            .map_err(|_| SolariusError::InvalidCredentials("invalid recovery key".to_string()))?;

        let wrapped_kek_b64 = header.wrapped_kek_b64.as_deref().ok_or_else(|| {
            SolariusError::VaultFormat("missing wrapped_kek_b64 for recovery unlock".to_string())
        })?;
        let argon2_kek = unwrap_key(&mek, wrapped_kek_b64)?;

        let payload = decrypt_payload(&mek, &header, &ciphertext, &aad)?;
        let mut guard = self.state.write().await;
        *guard = Some(UnlockedVaultState {
            header,
            payload,
            mek,
            argon2_kek,
        });
        Ok(())
    }

    /// Enrolls a FIDO2 security key as 2FA, disables `password_slot`, rotates `recovery_slot`,
    /// and returns the new `SOL-...` recovery key.
    pub async fn enroll_fido2(&self, label: &str) -> Result<Zeroizing<String>, SolariusError> {
        // Read key material under a short read lock so concurrent `status()`/`lock()` are not
        // blocked while waiting on hardware FIDO2 touch.
        let (argon2_kek, mek) = {
            let guard = self.state.read().await;
            let state = guard.as_ref().ok_or(SolariusError::VaultLocked)?;
            (state.argon2_kek.clone(), state.mek.clone())
        };

        let cred = self.security_key.enroll_hmac_secret(label).await?;
        let mut hmac_salt = [0u8; 32];
        OsRng.fill_bytes(&mut hmac_salt);

        let hmac_secret = self
            .security_key
            .evaluate_hmac_secret(&cred.credential_id, &hmac_salt)
            .await?;
        let fido2_kek = derive_fido2_kek(&argon2_kek, &hmac_secret)?;
        let wrapped_mek_b64 = wrap_key(&fido2_kek, &mek)?;

        let slot = Fido2Slot {
            id: Uuid::new_v4(),
            label: cred.label,
            credential_id_b64: BASE64.encode(&cred.credential_id),
            salt_b64: BASE64.encode(hmac_salt),
            wrapped_mek_b64,
        };

        let (raw_recovery, formatted_recovery) = generate_recovery_key();
        let mut rec_salt = [0u8; 16];
        OsRng.fill_bytes(&mut rec_salt);
        let rec_kek = derive_recovery_kek(&raw_recovery, &rec_salt)?;
        let rec_wrapped_mek = wrap_key(&rec_kek, &mek)?;

        let mut guard = self.state.write().await;
        let state = guard.as_mut().ok_or(SolariusError::VaultLocked)?;

        let mut next_header = state.header.clone();
        if next_header.wrapped_kek_b64.is_none() {
            next_header.wrapped_kek_b64 = Some(wrap_key(&state.mek, &state.argon2_kek)?);
        }
        next_header.fido2_slots.push(slot);
        next_header.password_slot = None;
        next_header.recovery_slot = Some(RecoverySlot {
            salt_b64: BASE64.encode(rec_salt),
            wrapped_mek_b64: rec_wrapped_mek,
        });

        save_staged(
            &self.vault_path,
            &mut next_header,
            &state.payload,
            &state.mek,
        )?;
        state.header = next_header;
        Ok(formatted_recovery)
    }

    /// Removes an enrolled FIDO2 slot; restores password-only mode if no FIDO2 slots remain.
    pub async fn remove_fido2(&self, slot_id: Uuid) -> Result<(), SolariusError> {
        let mut guard = self.state.write().await;
        let state = guard.as_mut().ok_or(SolariusError::VaultLocked)?;

        let mut next_header = state.header.clone();
        let orig_len = next_header.fido2_slots.len();
        next_header.fido2_slots.retain(|s| s.id != slot_id);
        if next_header.fido2_slots.len() == orig_len {
            return Err(SolariusError::InvalidConfig(format!(
                "FIDO2 slot {slot_id} not found"
            )));
        }

        if next_header.fido2_slots.is_empty() {
            next_header.password_slot = Some(PasswordSlot {
                wrapped_mek_b64: wrap_key(&state.argon2_kek, &state.mek)?,
            });
            next_header.recovery_slot = None;
        }

        save_staged(
            &self.vault_path,
            &mut next_header,
            &state.payload,
            &state.mek,
        )?;
        state.header = next_header;
        Ok(())
    }

    /// Locks the vault, zeroizes all decrypted payload and key material in memory,
    /// and invokes any registered lock hooks (e.g., disconnecting active SSH sessions).
    pub async fn lock(&self) {
        {
            let mut guard = self.state.write().await;
            *guard = None;
        }
        let futures: Vec<_> = {
            let hooks = self
                .lock_hooks
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            hooks.iter().map(|hook| hook()).collect()
        };
        for fut in futures {
            fut.await;
        }
    }

    /// Lists all host groups in the unlocked vault.
    pub async fn list_groups(&self) -> Result<Vec<HostGroup>, SolariusError> {
        self.read_payload(|p| p.groups.clone()).await
    }

    /// Inserts or updates a host group and persists the vault.
    pub async fn upsert_group(&self, mut group: HostGroup) -> Result<HostGroup, SolariusError> {
        let res = self
            .mutate_and_save(|p| upsert_by_id(&mut p.groups, group.clone(), |g| g.id))
            .await;
        group.zeroize();
        res
    }

    /// Deletes a host group by ID and persists the vault.
    pub async fn delete_group(&self, id: Uuid) -> Result<(), SolariusError> {
        self.mutate_and_save(|p| delete_by_id(&mut p.groups, id, |g| g.id, "group"))
            .await
    }

    /// Lists all SSH hosts in the unlocked vault.
    pub async fn list_hosts(&self) -> Result<Vec<HostEntry>, SolariusError> {
        self.read_payload(|p| p.hosts.clone()).await
    }

    /// Inserts or updates an SSH host entry and persists the vault.
    pub async fn upsert_host(&self, mut host: HostEntry) -> Result<HostEntry, SolariusError> {
        let res = self
            .mutate_and_save(|p| upsert_by_id(&mut p.hosts, host.clone(), |h| h.id))
            .await;
        host.zeroize();
        res
    }

    /// Deletes an SSH host entry by ID and persists the vault.
    pub async fn delete_host(&self, id: Uuid) -> Result<(), SolariusError> {
        self.mutate_and_save(|p| delete_by_id(&mut p.hosts, id, |h| h.id, "host"))
            .await
    }

    /// Lists all SSH keys in the unlocked vault.
    pub async fn list_keys(&self) -> Result<Vec<SshKeyEntry>, SolariusError> {
        self.read_payload(|p| p.keys.clone()).await
    }

    /// Inserts or updates an SSH key entry and persists the vault.
    pub async fn upsert_key(&self, mut key: SshKeyEntry) -> Result<SshKeyEntry, SolariusError> {
        let res = self
            .mutate_and_save(|p| upsert_by_id(&mut p.keys, key.clone(), |k| k.id))
            .await;
        key.zeroize();
        res
    }

    /// Deletes an SSH key entry by ID and persists the vault.
    pub async fn delete_key(&self, id: Uuid) -> Result<(), SolariusError> {
        self.mutate_and_save(|p| delete_by_id(&mut p.keys, id, |k| k.id, "SSH key"))
            .await
    }

    /// Lists all TOFU-pinned known hosts in the unlocked vault.
    pub async fn list_known_hosts(&self) -> Result<Vec<KnownHostEntry>, SolariusError> {
        self.read_payload(|p| p.known_hosts.clone()).await
    }

    /// Inserts or updates a known-host entry keyed by `(host, port)` and persists the vault.
    pub async fn upsert_known_host(
        &self,
        entry: KnownHostEntry,
    ) -> Result<KnownHostEntry, SolariusError> {
        self.mutate_and_save(|p| {
            if let Some(existing) = p
                .known_hosts
                .iter_mut()
                .find(|k| k.host == entry.host && k.port == entry.port)
            {
                *existing = entry.clone();
            } else {
                p.known_hosts.push(entry.clone());
            }
            Ok(entry)
        })
        .await
    }

    /// Deletes a known-host entry by `(host, port)` and persists the vault.
    pub async fn delete_known_host(&self, host: &str, port: u16) -> Result<(), SolariusError> {
        self.mutate_and_save(|p| {
            let orig_len = p.known_hosts.len();
            p.known_hosts
                .retain(|k| !(k.host == host && k.port == port));
            if p.known_hosts.len() == orig_len {
                return Err(SolariusError::InvalidConfig(format!(
                    "known host {host}:{port} not found"
                )));
            }
            Ok(())
        })
        .await
    }

    /// Returns a clone of the unlocked vault's application settings.
    pub async fn settings(&self) -> Result<AppSettings, SolariusError> {
        self.read_payload(|p| p.settings.clone()).await
    }

    /// Updates and persists the unlocked vault's application settings.
    pub async fn update_settings(
        &self,
        settings: AppSettings,
    ) -> Result<AppSettings, SolariusError> {
        self.mutate_and_save(|p| {
            p.settings = settings.clone();
            Ok(settings)
        })
        .await
    }

    pub(crate) async fn ensure_unlocked(&self) -> Result<(), SolariusError> {
        let guard = self.state.read().await;
        if guard.is_none() {
            return Err(SolariusError::VaultLocked);
        }
        Ok(())
    }

    pub(crate) async fn export_to_path(&self, dest_path: &Path) -> Result<(), SolariusError> {
        let guard = self.state.read().await;
        let state = guard.as_ref().ok_or(SolariusError::VaultLocked)?;
        let mut export_header = state.header.clone();
        export_header.refresh_nonce();
        write_vault_file_atomic(dest_path, &export_header, &state.payload, &state.mek)
    }

    async fn read_payload<T>(
        &self,
        f: impl FnOnce(&VaultPayload) -> T,
    ) -> Result<T, SolariusError> {
        let guard = self.state.read().await;
        let state = guard.as_ref().ok_or(SolariusError::VaultLocked)?;
        Ok(f(&state.payload))
    }

    pub(crate) async fn mutate_and_save<T>(
        &self,
        f: impl FnOnce(&mut VaultPayload) -> Result<T, SolariusError>,
    ) -> Result<T, SolariusError> {
        let mut guard = self.state.write().await;
        let state = guard.as_mut().ok_or(SolariusError::VaultLocked)?;

        let mut next_payload = Zeroizing::new(state.payload.clone());
        let out = f(&mut next_payload)?;
        let mut next_header = state.header.clone();
        save_staged(
            &self.vault_path,
            &mut next_header,
            &next_payload,
            &state.mek,
        )?;

        state.header = next_header;
        state.payload.zeroize();
        state.payload = std::mem::take(&mut *next_payload);
        Ok(out)
    }

    pub(crate) async fn unwrap_mek_with_fido2(
        &self,
        header: &VaultHeader,
        argon2_kek: &[u8; 32],
    ) -> Result<Zeroizing<[u8; 32]>, SolariusError> {
        let mut any_key_responded = false;
        let mut last_sk_err: Option<String> = None;

        for slot in &header.fido2_slots {
            let cred_id = BASE64.decode(&slot.credential_id_b64).map_err(|e| {
                SolariusError::VaultFormat(format!("invalid fido2 credential_id_b64: {e}"))
            })?;
            let salt: [u8; 32] = decode_fixed_b64(&slot.salt_b64, "fido2_slots.salt_b64")?;

            match self
                .security_key
                .evaluate_hmac_secret(&cred_id, &salt)
                .await
            {
                Ok(hmac_secret) => {
                    any_key_responded = true;
                    let fido2_kek = derive_fido2_kek(argon2_kek, &hmac_secret)?;
                    if let Ok(mek) = unwrap_key(&fido2_kek, &slot.wrapped_mek_b64) {
                        return Ok(mek);
                    }
                }
                Err(SolariusError::SecurityKeyRequired) => {
                    last_sk_err = Some("security key required".to_string());
                }
                Err(SolariusError::SecurityKeyFailed(msg)) => {
                    last_sk_err = Some(msg);
                }
                Err(other) => return Err(other),
            }
        }

        if any_key_responded {
            Err(SolariusError::InvalidCredentials(
                "invalid master password".to_string(),
            ))
        } else {
            Err(SolariusError::SecurityKeyFailed(
                last_sk_err.unwrap_or_else(|| "enrolled security key did not respond".to_string()),
            ))
        }
    }
}

fn summarize_fido2_slots(header: &VaultHeader) -> Vec<Fido2SlotSummary> {
    header
        .fido2_slots
        .iter()
        .map(|s| Fido2SlotSummary {
            id: s.id,
            label: s.label.clone(),
        })
        .collect()
}

fn save_staged(
    path: &Path,
    header: &mut VaultHeader,
    payload: &VaultPayload,
    mek: &[u8; 32],
) -> Result<(), SolariusError> {
    header.refresh_nonce();
    write_vault_file_atomic(path, header, payload, mek)
}

pub(crate) fn decrypt_payload(
    mek: &[u8; 32],
    header: &VaultHeader,
    ciphertext: &[u8],
    aad: &[u8],
) -> Result<VaultPayload, SolariusError> {
    let nonce = header.nonce_bytes()?;
    let pt = open_with_aad(mek, &nonce, ciphertext, aad)?;
    serde_json::from_slice(&pt)
        .map_err(|e| SolariusError::VaultFormat(format!("invalid vault payload JSON: {e}")))
}

fn upsert_by_id<T: Clone + Zeroize>(
    items: &mut Vec<T>,
    item: T,
    id_of: impl Fn(&T) -> Uuid,
) -> Result<T, SolariusError> {
    let target_id = id_of(&item);
    if let Some(existing) = items.iter_mut().find(|x| id_of(x) == target_id) {
        existing.zeroize();
        *existing = item.clone();
    } else {
        items.push(item.clone());
    }
    Ok(item)
}

fn delete_by_id<T: Zeroize>(
    items: &mut Vec<T>,
    id: Uuid,
    id_of: impl Fn(&T) -> Uuid,
    kind: &str,
) -> Result<(), SolariusError> {
    let mut idx = 0;
    let mut found = false;
    while idx < items.len() {
        if id_of(&items[idx]) == id {
            let mut removed = items.remove(idx);
            removed.zeroize();
            found = true;
        } else {
            idx += 1;
        }
    }
    if !found {
        return Err(SolariusError::InvalidConfig(format!(
            "{kind} {id} not found"
        )));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use uuid::Uuid;

    use crate::error::SolariusError;
    use crate::security_key::mock::MockSecurityKeyProvider;
    use crate::vault::format::read_vault_envelope;
    use crate::vault::manager::VaultManager;
    use crate::vault::models::{HostAuthMethod, HostEntry, HostGroup, KnownHostEntry};

    #[tokio::test]
    async fn password_only_create_unlock_lock_and_crud_persist() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("vault.solarius");
        let sk = Arc::new(MockSecurityKeyProvider::with_default_device("Mock"));
        let mgr = VaultManager::new(path.clone(), sk);

        assert!(!mgr.status().await.unwrap().exists);

        mgr.create("master-pw").await.unwrap();
        let status = mgr.status().await.unwrap();
        assert!(status.exists && status.unlocked && !status.fido2_enabled);

        // Creating again fails
        assert!(matches!(
            mgr.create("master-pw").await,
            Err(SolariusError::VaultAlreadyExists)
        ));

        let group = HostGroup {
            id: Uuid::new_v4(),
            name: "Prod".to_string(),
            parent_id: None,
        };
        mgr.upsert_group(group.clone()).await.unwrap();

        let host = HostEntry {
            id: Uuid::new_v4(),
            group_id: Some(group.id),
            label: "web-1".to_string(),
            hostname: "10.0.0.1".to_string(),
            port: 22,
            username: "root".to_string(),
            auth: HostAuthMethod::None,
            notes: "primary".to_string(),
            tags: vec!["prod".to_string()],
            metrics_url: None,
        };
        mgr.upsert_host(host.clone()).await.unwrap();

        let kh = KnownHostEntry {
            host: "10.0.0.1".to_string(),
            port: 22,
            key_type: "ssh-ed25519".to_string(),
            fingerprint_sha256: "SHA256:abc".to_string(),
            public_key_b64: "AAAA".to_string(),
            first_seen_utc: "2026-12-09T00:00:00Z".to_string(),
        };
        mgr.upsert_known_host(kh.clone()).await.unwrap();

        mgr.lock().await;
        assert!(matches!(
            mgr.list_hosts().await,
            Err(SolariusError::VaultLocked)
        ));

        // Wrong password rejected
        assert!(matches!(
            mgr.unlock_with_password("wrong").await,
            Err(SolariusError::InvalidCredentials(_))
        ));

        // Correct password restores all persisted records
        mgr.unlock_with_password("master-pw").await.unwrap();
        assert_eq!(mgr.list_groups().await.unwrap(), vec![group]);
        assert_eq!(mgr.list_hosts().await.unwrap(), vec![host]);
        assert_eq!(mgr.list_known_hosts().await.unwrap(), vec![kh]);
    }

    #[tokio::test]
    async fn fido2_2fa_blocks_password_only_and_recovers_via_recovery_key() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("vault.solarius");
        let sk = Arc::new(MockSecurityKeyProvider::with_default_device("YubiKey Mock"));
        let mgr = VaultManager::new(path.clone(), sk.clone());

        mgr.create("master-pw").await.unwrap();
        let recovery = mgr.enroll_fido2("My Key").await.unwrap();
        mgr.lock().await;

        // Verify password_slot was cleared on disk
        let (_aad, hdr, _ct) = read_vault_envelope(&path).unwrap();
        assert!(hdr.password_slot.is_none());
        assert_eq!(hdr.fido2_slots.len(), 1);
        assert!(hdr.recovery_slot.is_some());

        // Missing hardware key -> SecurityKeyRequired / SecurityKeyFailed
        sk.set_present(false);
        let err = mgr.unlock_with_password("master-pw").await.unwrap_err();
        assert!(matches!(err, SolariusError::SecurityKeyFailed(_)));

        // Wrong password with key present -> InvalidCredentials
        sk.set_present(true);
        let err = mgr.unlock_with_password("wrong-pw").await.unwrap_err();
        assert!(matches!(err, SolariusError::InvalidCredentials(_)));

        // Lost key -> unlock with recovery key and enroll replacement key
        sk.set_present(false);
        mgr.unlock_with_recovery(&recovery).await.unwrap();
        sk.set_present(true);
        let replacement_recovery = mgr.enroll_fido2("Replacement Key").await.unwrap();
        assert_ne!(*replacement_recovery, *recovery);

        // Old recovery key no longer works after rotation; new one works
        mgr.lock().await;
        assert!(matches!(
            mgr.unlock_with_recovery(&recovery).await,
            Err(SolariusError::InvalidCredentials(_))
        ));
        mgr.unlock_with_recovery(&replacement_recovery)
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn removing_last_fido2_slot_restores_password_only_mode() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("vault.solarius");
        let sk = Arc::new(MockSecurityKeyProvider::with_default_device("YubiKey Mock"));
        let mgr = VaultManager::new(path.clone(), sk.clone());

        mgr.create("master-pw").await.unwrap();
        mgr.enroll_fido2("My Key").await.unwrap();
        let status = mgr.status().await.unwrap();
        assert!(status.fido2_enabled);
        let slot_id = status.fido2_keys[0].id;

        mgr.remove_fido2(slot_id).await.unwrap();
        mgr.lock().await;

        sk.set_present(false);
        mgr.unlock_with_password("master-pw").await.unwrap();
        assert!(!mgr.status().await.unwrap().fido2_enabled);
    }

    #[tokio::test]
    async fn every_save_rotates_payload_nonce() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("vault.solarius");
        let sk = Arc::new(MockSecurityKeyProvider::with_default_device("Mock"));
        let mgr = VaultManager::new(path.clone(), sk);

        mgr.create("master-pw").await.unwrap();
        let (_aad1, hdr1, _ct1) = read_vault_envelope(&path).unwrap();

        mgr.upsert_group(HostGroup {
            id: Uuid::new_v4(),
            name: "G1".to_string(),
            parent_id: None,
        })
        .await
        .unwrap();
        let (_aad2, hdr2, _ct2) = read_vault_envelope(&path).unwrap();
        assert_ne!(hdr1.nonce_b64, hdr2.nonce_b64);
    }

    #[tokio::test]
    async fn failed_save_does_not_mutate_in_memory_state() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("vault.solarius");
        let tmp_dir = dir.path().join("vault.solarius.tmp");
        let sk = Arc::new(MockSecurityKeyProvider::with_default_device("Mock"));
        let mgr = VaultManager::new(path.clone(), sk);

        mgr.create("master-pw").await.unwrap();

        // Force write_vault_file_atomic to fail by placing a directory at <vault>.tmp
        std::fs::create_dir(&tmp_dir).unwrap();

        let err_enroll = mgr.enroll_fido2("My Key").await.unwrap_err();
        assert!(matches!(err_enroll, SolariusError::Io(_)));
        assert!(!mgr.status().await.unwrap().fido2_enabled);

        let group = HostGroup {
            id: Uuid::new_v4(),
            name: "Unsaved".to_string(),
            parent_id: None,
        };
        let err_upsert = mgr.upsert_group(group).await.unwrap_err();
        assert!(matches!(err_upsert, SolariusError::Io(_)));
        assert!(mgr.list_groups().await.unwrap().is_empty());

        // Remove blocker and verify subsequent save preserves password-only mode
        std::fs::remove_dir(&tmp_dir).unwrap();
        let saved_group = HostGroup {
            id: Uuid::new_v4(),
            name: "Saved".to_string(),
            parent_id: None,
        };
        mgr.upsert_group(saved_group.clone()).await.unwrap();
        let (_aad, hdr, _ct) = read_vault_envelope(&path).unwrap();
        assert!(hdr.password_slot.is_some());
        assert!(hdr.fido2_slots.is_empty());
        assert!(hdr.recovery_slot.is_none());
        assert_eq!(mgr.list_groups().await.unwrap(), vec![saved_group]);
    }

    #[tokio::test]
    async fn status_is_not_blocked_while_security_key_touch_is_pending() {
        use async_trait::async_trait;
        use tokio::sync::Notify;
        use zeroize::Zeroizing;

        use crate::security_key::{
            Fido2CredentialInfo, Fido2SshKeyData, Fido2SshSignature, SecurityKeyProvider,
            SkAlgorithm,
        };

        struct BlockingSkProvider {
            inner: MockSecurityKeyProvider,
            started: Notify,
            release: Notify,
        }

        #[async_trait]
        impl SecurityKeyProvider for BlockingSkProvider {
            async fn enroll_hmac_secret(
                &self,
                label: &str,
            ) -> Result<Fido2CredentialInfo, SolariusError> {
                self.inner.enroll_hmac_secret(label).await
            }

            async fn evaluate_hmac_secret(
                &self,
                credential_id: &[u8],
                salt: &[u8; 32],
            ) -> Result<Zeroizing<[u8; 32]>, SolariusError> {
                self.started.notify_one();
                self.release.notified().await;
                self.inner.evaluate_hmac_secret(credential_id, salt).await
            }

            async fn generate_ssh_key(
                &self,
                algorithm: SkAlgorithm,
                rp_id: &str,
            ) -> Result<Fido2SshKeyData, SolariusError> {
                self.inner.generate_ssh_key(algorithm, rp_id).await
            }

            async fn sign_ssh_challenge(
                &self,
                key_handle: &[u8],
                rp_id: &str,
                flags: u8,
                challenge: &[u8],
            ) -> Result<Fido2SshSignature, SolariusError> {
                self.inner
                    .sign_ssh_challenge(key_handle, rp_id, flags, challenge)
                    .await
            }
        }

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("vault.solarius");
        let sk = Arc::new(BlockingSkProvider {
            inner: MockSecurityKeyProvider::with_default_device("Blocking Mock"),
            started: Notify::new(),
            release: Notify::new(),
        });
        let mgr = Arc::new(VaultManager::new(path, sk.clone()));

        mgr.create("master-pw").await.unwrap();
        // Release the initial evaluate_hmac_secret inside enroll_fido2
        let enroll_handle = {
            let mgr = mgr.clone();
            tokio::spawn(async move { mgr.enroll_fido2("Key").await })
        };
        sk.started.notified().await;
        // status() must complete without hanging while enroll_fido2 awaits touch
        let during_enroll = tokio::time::timeout(std::time::Duration::from_secs(1), mgr.status())
            .await
            .expect("status() blocked during enroll_fido2")
            .unwrap();
        assert!(during_enroll.unlocked);
        sk.release.notify_one();
        enroll_handle.await.unwrap().unwrap();
        mgr.lock().await;

        let unlock_handle = {
            let mgr = mgr.clone();
            tokio::spawn(async move { mgr.unlock_with_password("master-pw").await })
        };
        sk.started.notified().await;
        let during_unlock = tokio::time::timeout(std::time::Duration::from_secs(1), mgr.status())
            .await
            .expect("status() blocked during unlock_with_password")
            .unwrap();
        assert!(!during_unlock.unlocked);
        sk.release.notify_one();
        unlock_handle.await.unwrap().unwrap();
        assert!(mgr.status().await.unwrap().unlocked);
    }
}
