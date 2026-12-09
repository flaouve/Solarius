# Phase 2: Encrypted `.solarius` Vault & FIDO2 `hmac-secret` Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Implement the single-file encrypted `.solarius` vault engine (`Argon2id` + `AES-256-GCM` envelope encryption), FIDO2 `hmac-secret` 2FA with multi-key enrollment and 256-bit recovery key fallback, `SecurityKeyProvider` abstraction (`MockSecurityKeyProvider` + `HardwareFido2Provider`), vault CRUD IPC commands, and Export/Import (`Replace` / `Merge`).

**Architecture:** A random 256-bit Master Encryption Key (MEK) encrypts the `VaultPayload` JSON with AES-256-GCM using the binary+JSON header bytes as Additional Authenticated Data (AAD). The MEK is wrapped either in `password_slot` (Argon2id KEK) or in `fido2_slots` (`HKDF-SHA256(argon2id_kek || hmac_secret_output)`) plus a 256-bit `recovery_slot`. Hardware FIDO2 operations sit behind `SecurityKeyProvider` so every test runs deterministically offline in Podman.

**Tech Stack:** Rust (`argon2`, `aes-gcm`, `hkdf`, `sha2`, `zeroize`, `rand`, `base64`, `uuid`, `ctap-hid-fido2`), Tauri v2 IPC.

**Spec:** [2026-12-09-solarius-spec.md](../specs/2026-12-09-solarius-spec.md)

## Global Constraints

- Host OS MUST remain 100% clean; all `cargo` commands run via `./scripts/podman-dev.sh run <cmd>`.
- Rootless Podman with `--userns=keep-id` and persistent cache volumes.
- Rust edition `2021`, MSRV `1.82+`, `cargo clippy --all-targets -- -D warnings` clean.
- All in-memory cryptographic secrets (`Zeroizing<Vec<u8>>`, `Zeroizing<[u8; 32]>`, `Zeroizing<String>`) MUST use `zeroize`.
- Cross-platform path handling (`std::path::PathBuf`); no platform-specific assumptions in vault logic.
- All unit and integration tests MUST pass 100% offline inside headless Podman using `MockSecurityKeyProvider`.
- Heavy compilation/test/bundle runs MAY be offloaded to Google Colab via `./scripts/colab-build.sh` (CPU runtime default, strict <= 2 compute units/hour cap: only `cpu` or `t4` allowed, never `L4`/`G4`/`A100`/`H100`/`TPU`; VM MUST be stopped immediately after each run). Local execution remains strictly inside Podman (`./scripts/podman-dev.sh`).

## Review Focus

1. Truncated, corrupt magic, or tampered unencrypted `VaultHeader` bytes (AAD mismatch) MUST fail cleanly with `SolariusError::Crypto` or `SolariusError::VaultFormat` without panicking.
2. Wrong master password vs wrong/missing YubiKey MUST return distinct `SolariusError` variants (`InvalidCredentials` vs `SecurityKeyRequired` / `SecurityKeyFailed`) so the UI can guide the user accurately.
3. Simulated crash or write failure during atomic save MUST leave `.tmp` without corrupting the existing `.solarius` file.
4. Duplicate host or key UUIDs during `Merge` import MUST resolve cleanly (keeping existing or cloning with `" (Imported)"` suffix) without overwriting silently or panicking.
5. Unlocking with the 256-bit Recovery Key when all enrolled YubiKeys are lost MUST succeed and allow enrolling a new FIDO2 key.

---

## File Structure

| File | Responsibility |
| :--- | :--- |
| `src-tauri/src/error.rs` | Add `VaultLocked`, `VaultAlreadyExists`, `VaultNotFound`, `VaultFormat`, `Crypto`, `InvalidCredentials`, `SecurityKeyRequired`, `SecurityKeyFailed` variants. |
| `src-tauri/src/vault/models.rs` | `VaultPayload`, `HostGroup`, `HostEntry`, `HostAuthMethod`, `SshKeyEntry`, `SshKeyKind`, `KnownHostEntry`, `AppSettings`, `ThemeMode`, `Language`. |
| `src-tauri/src/vault/crypto.rs` | Argon2id KDF (`m=65536, t=3, p=4`), AES-256-GCM seal/open with AAD, HKDF-SHA256 key derivation, recovery key formatting/parsing. |
| `src-tauri/src/vault/format.rs` | Binary `.solarius` reader/writer (`b"SOLARIUS"`, version `1`, header len, `VaultHeader` JSON, atomic `.tmp` + `sync_all` + `rename`). |
| `src-tauri/src/security_key/mod.rs` | `SecurityKeyProvider` async trait (`enroll_hmac_secret`, `evaluate_hmac_secret`, `generate_ssh_key`, `sign_ssh_challenge`). |
| `src-tauri/src/security_key/mock.rs` | Deterministic in-memory `MockSecurityKeyProvider` for offline Podman tests. |
| `src-tauri/src/security_key/fido2.rs` | `HardwareFido2Provider` (`#[cfg(feature = "hardware-fido2")]` using `ctap-hid-fido2`). |
| `src-tauri/src/vault/manager.rs` | `VaultManager` managing unlocked `VaultState`, MEK, password/FIDO2/recovery unlock, host/group/key/known_host CRUD, and auto-lock timestamp. |
| `src-tauri/src/vault/portability.rs` | `export_vault` and `import_vault` (`Replace` / `Merge` conflict resolution). |
| `src-tauri/src/commands/vault.rs` | Tauri IPC commands for vault lifecycle, FIDO2 enrollment, CRUD, and export/import. |

---

### Task 1: Vault Data Models & Extended `SolariusError`

**Files:**
- Modify: `src-tauri/Cargo.toml` (add `argon2`, `aes-gcm`, `hkdf`, `sha2`, `zeroize`, `rand`, `base64`, `uuid`, `async-trait`, `ctap-hid-fido2` optional under `hardware-fido2` feature)
- Modify: `src-tauri/src/error.rs`
- Create: `src-tauri/src/vault/mod.rs`
- Create: `src-tauri/src/vault/models.rs`

**Interfaces:**
- Produces:
  - `VaultPayload`, `HostGroup`, `HostEntry`, `HostAuthMethod`, `SshKeyEntry`, `SshKeyKind`, `KnownHostEntry`, `AppSettings`, `ThemeMode`, `Language` in `src-tauri/src/vault/models.rs`

- [ ] **Step 1: Write failing serialization & default payload test in `src-tauri/src/vault/models.rs`**

```rust
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn vault_payload_roundtrip_preserves_all_fields() {
        let mut payload = VaultPayload::default();
        let group = HostGroup { id: Uuid::new_v4(), name: "Prod".into(), parent_id: None };
        let host = HostEntry {
            id: Uuid::new_v4(),
            group_id: Some(group.id),
            label: "web-01".into(),
            hostname: "10.0.0.5".into(),
            port: 22,
            username: "deploy".into(),
            auth: HostAuthMethod::Password { password: "secret".into() },
            notes: String::new(),
            tags: vec!["linux".into()],
        };
        payload.groups.push(group);
        payload.hosts.push(host);

        let json = serde_json::to_string(&payload).unwrap();
        let decoded: VaultPayload = serde_json::from_str(&json).unwrap();
        assert_eq!(decoded.schema_version, 1);
        assert_eq!(decoded.hosts.len(), 1);
        assert_eq!(decoded.hosts[0].label, "web-01");
    }
}
```

- [ ] **Step 2: Run test to verify it fails**

Run: `./scripts/podman-dev.sh run cargo test --manifest-path src-tauri/Cargo.toml vault::models`
Expected: FAIL (module `vault` not found).

- [ ] **Step 3: Add crypto/vault dependencies to `src-tauri/Cargo.toml` and fetch**

Add `argon2 = "0.5"`, `aes-gcm = "0.10"`, `hkdf = "0.12"`, `sha2 = "0.10"`, `zeroize = { version = "1", features = ["derive"] }`, `rand = "0.8"`, `base64 = "0.22"`, `uuid = { version = "1", features = ["v4", "serde"] }`, `async-trait = "0.1"`, `chrono = { version = "0.4", features = ["serde"] }`. Add `ctap-hid-fido2 = { version = "3.5", optional = true }` under `[features] hardware-fido2 = ["dep:ctap-hid-fido2"]`. Run `SOLARIUS_NET=1 ./scripts/podman-dev.sh run cargo fetch --manifest-path src-tauri/Cargo.toml`.

- [ ] **Step 4: Implement `SolariusError` additions and `src-tauri/src/vault/models.rs`**

Define all structs matching Spec Section 5 with `#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]` and `VaultPayload::default()` (`schema_version: 1`, `ThemeMode::Dark`, `Language::En`, `font_size: 14`, `auto_lock_minutes: 15`).

- [ ] **Step 5: Run test to verify it passes**

Run: `./scripts/podman-dev.sh run cargo test --manifest-path src-tauri/Cargo.toml vault::models`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add src-tauri/Cargo.toml src-tauri/Cargo.lock src-tauri/src/error.rs src-tauri/src/vault/
git commit -m "feat: add vault data models and cryptographic dependencies"
```

---

### Task 2: Envelope Crypto (`Argon2id` + `AES-256-GCM` + AAD) & `.solarius` Binary Format

**Files:**
- Create: `src-tauri/src/vault/crypto.rs`
- Create: `src-tauri/src/vault/format.rs`
- Modify: `src-tauri/src/vault/mod.rs`

**Interfaces:**
- Produces:
  - `derive_argon2id_kek(password: &str, salt: &[u8; 16], params: &KdfParams) -> Result<Zeroizing<[u8; 32]>, SolariusError>`
  - `derive_fido2_kek(argon2_kek: &[u8; 32], hmac_secret: &[u8; 32]) -> Result<Zeroizing<[u8; 32]>, SolariusError>`
  - `seal_with_aad(key: &[u8; 32], nonce: &[u8; 12], plaintext: &[u8], aad: &[u8]) -> Result<Vec<u8>, SolariusError>`
  - `open_with_aad(key: &[u8; 32], nonce: &[u8; 12], ciphertext: &[u8], aad: &[u8]) -> Result<Zeroizing<Vec<u8>>, SolariusError>`
  - `generate_recovery_key() -> (Zeroizing<[u8; 32]>, Zeroizing<String>)` and `parse_recovery_key(formatted: &str) -> Result<Zeroizing<[u8; 32]>, SolariusError>`
  - `write_vault_file_atomic(path: &Path, header: &VaultHeader, payload: &VaultPayload, mek: &[u8; 32]) -> Result<(), SolariusError>`
  - `read_vault_envelope(path: &Path) -> Result<(Vec<u8>, VaultHeader, Vec<u8>), SolariusError>` (returns `(raw_aad_bytes, header, ciphertext)`)

- [ ] **Step 1: Write failing tests in `crypto.rs` and `format.rs` (including Review Focus items #1 and #3)**

```rust
#[test]
fn tampered_header_aad_fails_decryption() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("test.solarius");
    let mek = [7u8; 32];
    let header = VaultHeader::new_password_only(&mek, "pass123").unwrap();
    write_vault_file_atomic(&path, &header, &VaultPayload::default(), &mek).unwrap();

    // Flip a byte inside the unencrypted header JSON
    let mut bytes = std::fs::read(&path).unwrap();
    bytes[20] ^= 0x01;
    std::fs::write(&path, &bytes).unwrap();

    let (aad, _hdr, ct) = read_vault_envelope(&path).unwrap();
    let err = open_with_aad(&mek, &header.nonce_bytes().unwrap(), &ct, &aad).unwrap_err();
    assert!(matches!(err, SolariusError::Crypto(_)));
}

#[test]
fn truncated_or_bad_magic_file_returns_vault_format_error() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("bad.solarius");
    std::fs::write(&path, b"NOTSOLAR").unwrap();
    assert!(matches!(read_vault_envelope(&path), Err(SolariusError::VaultFormat(_))));
}

#[test]
fn atomic_save_preserves_original_on_unwritable_target_or_tmp() {
    // Write valid vault, then verify .tmp file is never left behind after successful save
    // and that a read-only parent dir failure leaves original intact.
}
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `./scripts/podman-dev.sh run cargo test --manifest-path src-tauri/Cargo.toml vault::`
Expected: FAIL (`crypto` and `format` modules not defined).

- [ ] **Step 3: Implement `crypto.rs` and `format.rs`**

Pin exact constants: `MAGIC = b"SOLARIUS"`, `FORMAT_VERSION: u16 = 1`, `MAX_HEADER_LEN: u32 = 1_048_576`, Argon2id `m_cost = 65536`, `t_cost = 3`, `p_cost = 4`. Implement `write_vault_file_atomic` writing to `<path>.tmp`, calling `file.sync_all()`, and `std::fs::rename`.

- [ ] **Step 4: Run tests and clippy**

Run: `./scripts/podman-dev.sh run cargo test --manifest-path src-tauri/Cargo.toml vault:: && ./scripts/podman-dev.sh run cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src-tauri/src/vault/
git commit -m "feat: implement Argon2id + AES-256-GCM envelope crypto and atomic .solarius format"
```

---

### Task 3: `SecurityKeyProvider` Trait, `MockSecurityKeyProvider`, & FIDO2 `hmac-secret` + Recovery Unlock

**Files:**
- Create: `src-tauri/src/security_key/mod.rs`
- Create: `src-tauri/src/security_key/mock.rs`
- Create: `src-tauri/src/security_key/fido2.rs`
- Create: `src-tauri/src/vault/manager.rs`
- Modify: `src-tauri/src/lib.rs`

**Interfaces:**
- Produces:
  - `#[async_trait] pub trait SecurityKeyProvider: Send + Sync`:
    - `async fn enroll_hmac_secret(&self, label: &str) -> Result<Fido2CredentialInfo, SolariusError>`
    - `async fn evaluate_hmac_secret(&self, credential_id: &[u8], salt: &[u8; 32]) -> Result<Zeroizing<[u8; 32]>, SolariusError>`
    - `async fn generate_ssh_key(&self, algorithm: SkAlgorithm, rp_id: &str) -> Result<Fido2SshKeyData, SolariusError>`
    - `async fn sign_ssh_challenge(&self, key_handle: &[u8], rp_id: &str, flags: u8, challenge: &[u8]) -> Result<Fido2SshSignature, SolariusError>`
  - `VaultManager` in `src-tauri/src/vault/manager.rs` with `create`, `unlock_with_password`, `unlock_with_recovery`, `enroll_fido2`, `remove_fido2`, `lock`, `status`, and CRUD methods for groups/hosts/keys/known_hosts.

- [ ] **Step 1: Write failing tests in `vault/manager.rs` (including Review Focus items #2 and #5)**

```rust
#[tokio::test]
async fn fido2_2fa_blocks_password_only_and_recovers_via_recovery_key() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("vault.solarius");
    let sk = Arc::new(MockSecurityKeyProvider::with_default_device("YubiKey Mock"));
    let mgr = VaultManager::new(path.clone(), sk.clone());

    mgr.create("master-pw").await.unwrap();
    let recovery = mgr.enroll_fido2("My Key").await.unwrap();
    mgr.lock().await;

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
    mgr.enroll_fido2("Replacement Key").await.unwrap();
}
```

- [ ] **Step 2: Run test to verify it fails**

Run: `./scripts/podman-dev.sh run cargo test --manifest-path src-tauri/Cargo.toml fido2_2fa_blocks`
Expected: FAIL (`security_key` / `VaultManager` not defined).

- [ ] **Step 3: Implement `security_key/mod.rs`, `mock.rs`, `fido2.rs`, and `vault/manager.rs`**

In `mock.rs`, compute deterministic `hmac-secret` using `HMAC-SHA256(device_secret || credential_id, salt)` and deterministic Ed25519 SK signatures via `ed25519-dalek` or `russh-keys` so Phase 3 SSH tests can verify real signatures. In `fido2.rs`, wrap `ctap-hid-fido2` behind `#[cfg(feature = "hardware-fido2")]` using `tokio::task::spawn_blocking`. In `VaultManager`, enforce `password_slot = None` whenever `fido2_slots` is non-empty, and generate/wrap `recovery_slot` on first FIDO2 enrollment.

- [ ] **Step 4: Run tests to verify they pass**

Run: `./scripts/podman-dev.sh run cargo test --manifest-path src-tauri/Cargo.toml vault::manager`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src-tauri/src/security_key/ src-tauri/src/vault/manager.rs src-tauri/src/lib.rs
git commit -m "feat: add SecurityKeyProvider, MockSecurityKeyProvider, and VaultManager FIDO2 2FA"
```

---

### Task 4: Vault Export/Import (`Replace` & `Merge`) & Tauri Vault IPC Commands

**Files:**
- Create: `src-tauri/src/vault/portability.rs`
- Create: `src-tauri/src/commands/vault.rs`
- Modify: `src-tauri/src/commands/mod.rs`
- Modify: `src-tauri/src/state.rs` (hold `Arc<VaultManager>`)
- Modify: `src-tauri/src/lib.rs` (register vault commands)

**Interfaces:**
- Produces:
  - `ImportMode { Replace, Merge }` and `ImportReport { added_hosts: usize, renamed_hosts: usize, added_keys: usize, added_groups: usize }` in `src-tauri/src/vault/portability.rs`
  - Tauri commands: `vault_status`, `vault_create`, `vault_unlock`, `vault_unlock_recovery`, `vault_lock`, `vault_enroll_fido2`, `vault_list_hosts`, `vault_upsert_host`, `vault_delete_host`, `vault_list_groups`, `vault_upsert_group`, `vault_delete_group`, `vault_list_keys`, `vault_upsert_key`, `vault_delete_key`, `vault_export`, `vault_import`

- [ ] **Step 1: Write failing tests in `portability.rs` (including Review Focus item #4)**

```rust
#[tokio::test]
async fn merge_import_clones_duplicate_uuid_with_imported_suffix() {
    // Create source and target vaults sharing a HostEntry with the same UUID.
    // Run import_vault(..., ImportMode::Merge).
    // Assert target now has 2 hosts: original label + "<label> (Imported)" with distinct UUID.
}

#[tokio::test]
async fn import_with_wrong_password_leaves_active_vault_untouched() {
    // Attempt import_vault with wrong password -> Err(InvalidCredentials).
    // Assert active vault hosts/keys remain identical.
}
```

- [ ] **Step 2: Run test to verify it fails**

Run: `./scripts/podman-dev.sh run cargo test --manifest-path src-tauri/Cargo.toml portability`
Expected: FAIL (`portability` module not defined).

- [ ] **Step 3: Implement `portability.rs` and `commands/vault.rs`**

Ensure `vault_list_keys` returns safe metadata (`SshKeySummary`) to the frontend without leaking raw private key PEMs unless explicitly requested for export, and `HostEntry` passwords are masked or handled cleanly. Register all vault commands in `lib.rs`.

- [ ] **Step 4: Run full Rust test suite and clippy inside Podman**

Run: `./scripts/podman-dev.sh run cargo test --manifest-path src-tauri/Cargo.toml && ./scripts/podman-dev.sh run cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings`
Expected: PASS (all tests pass, 0 clippy warnings).

- [ ] **Step 5: Commit**

```bash
git add src-tauri/src/
git commit -m "feat: add vault export/import portability and Tauri vault IPC commands"
```
