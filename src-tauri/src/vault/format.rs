use std::fs::OpenOptions;
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};

use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use rand::rngs::OsRng;
use rand::RngCore;
use serde::{Deserialize, Serialize};
use uuid::Uuid;
use zeroize::Zeroizing;

use crate::error::SolariusError;
use crate::vault::crypto::{
    decode_fixed_b64, derive_argon2id_kek, seal_with_aad, wrap_key, KdfParams,
};
use crate::vault::models::VaultPayload;

/// Magic bytes at offset 0 of every `.solarius` vault file.
pub const MAGIC: &[u8; 8] = b"SOLARIUS";
/// Current `.solarius` binary container format version.
pub const FORMAT_VERSION: u16 = 1;
/// Maximum allowed header JSON length in bytes (1 MiB).
pub const MAX_HEADER_LEN: u32 = 1_048_576;

const PREFIX_LEN: usize = 14;
const GCM_TAG_LEN: usize = 16;

/// Password-based MEK wrap slot in `VaultHeader`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PasswordSlot {
    /// Base64-encoded `nonce || AES-256-GCM(KEK, MEK)`.
    pub wrapped_mek_b64: String,
}

/// FIDO2 `hmac-secret` MEK wrap slot in `VaultHeader`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct Fido2Slot {
    /// Unique identifier for this enrolled security key slot.
    pub id: Uuid,
    /// User-assigned label (e.g. `"YubiKey 5C"`).
    pub label: String,
    /// Base64-encoded WebAuthn/CTAP2 credential ID.
    pub credential_id_b64: String,
    /// Base64-encoded 32-byte `hmac-secret` salt.
    pub salt_b64: String,
    /// Base64-encoded `nonce || AES-256-GCM(HKDF(KEK || hmac_secret), MEK)`.
    pub wrapped_mek_b64: String,
}

/// Recovery-key MEK wrap slot in `VaultHeader`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct RecoverySlot {
    /// Base64-encoded 16-byte HKDF salt.
    pub salt_b64: String,
    /// Base64-encoded `nonce || AES-256-GCM(HKDF(recovery_key), MEK)`.
    pub wrapped_mek_b64: String,
}

/// Unencrypted, AAD-authenticated header of a `.solarius` vault container.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct VaultHeader {
    /// Argon2id parameters and salt.
    pub kdf: KdfParams,
    /// Base64-encoded 12-byte AES-256-GCM payload nonce.
    pub nonce_b64: String,
    /// Present in password-only mode; `None` when FIDO2 2FA is active.
    #[serde(default)]
    pub password_slot: Option<PasswordSlot>,
    /// Enrolled FIDO2 security key slots.
    #[serde(default)]
    pub fido2_slots: Vec<Fido2Slot>,
    /// Recovery key slot created when FIDO2 2FA is enabled.
    #[serde(default)]
    pub recovery_slot: Option<RecoverySlot>,
    /// Optional KEK wrapped under the recovery key for FIDO2 re-enrollment.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub wrapped_kek_b64: Option<String>,
}

impl VaultHeader {
    /// Creates a new password-only `VaultHeader` wrapping `mek` with `password`.
    pub fn new_password_only(mek: &[u8; 32], password: &str) -> Result<Self, SolariusError> {
        let kdf = KdfParams::new_random();
        let salt = kdf.salt_bytes()?;
        let kek = derive_argon2id_kek(password, &salt, &kdf)?;
        let wrapped_mek_b64 = wrap_key(&kek, mek)?;

        let mut nonce = [0u8; 12];
        OsRng.fill_bytes(&mut nonce);

        Ok(Self {
            kdf,
            nonce_b64: BASE64.encode(nonce),
            password_slot: Some(PasswordSlot { wrapped_mek_b64 }),
            fido2_slots: Vec::new(),
            recovery_slot: None,
            wrapped_kek_b64: None,
        })
    }

    /// Decodes `nonce_b64` into a 12-byte AES-256-GCM nonce.
    pub fn nonce_bytes(&self) -> Result<[u8; 12], SolariusError> {
        decode_fixed_b64(&self.nonce_b64, "nonce_b64")
    }

    /// Generates and stores a fresh 12-byte random payload nonce in `nonce_b64`.
    pub fn refresh_nonce(&mut self) {
        let mut nonce = [0u8; 12];
        OsRng.fill_bytes(&mut nonce);
        self.nonce_b64 = BASE64.encode(nonce);
    }
}

fn temp_vault_path(path: &Path) -> PathBuf {
    let mut os = path.as_os_str().to_os_string();
    os.push(".tmp");
    PathBuf::from(os)
}

fn open_temp_vault_file(tmp_path: &Path) -> std::io::Result<std::fs::File> {
    let mut opts = OpenOptions::new();
    opts.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    opts.open(tmp_path)
}

/// Atomically writes a `.solarius` vault file (`<path>.tmp` -> `sync_all` -> `rename`).
pub fn write_vault_file_atomic(
    path: &Path,
    header: &VaultHeader,
    payload: &VaultPayload,
    mek: &[u8; 32],
) -> Result<(), SolariusError> {
    let header_json = serde_json::to_vec(header)
        .map_err(|e| SolariusError::VaultFormat(format!("failed to serialize header: {e}")))?;
    if header_json.len() > MAX_HEADER_LEN as usize {
        return Err(SolariusError::VaultFormat(format!(
            "vault header exceeds maximum size of {MAX_HEADER_LEN} bytes"
        )));
    }
    let header_len = header_json.len() as u32;

    let mut aad_prefix = Vec::with_capacity(PREFIX_LEN + header_json.len());
    aad_prefix.extend_from_slice(MAGIC);
    aad_prefix.extend_from_slice(&FORMAT_VERSION.to_le_bytes());
    aad_prefix.extend_from_slice(&header_len.to_le_bytes());
    aad_prefix.extend_from_slice(&header_json);

    let payload_json = Zeroizing::new(
        serde_json::to_vec(payload)
            .map_err(|e| SolariusError::Internal(format!("failed to serialize payload: {e}")))?,
    );
    let nonce = header.nonce_bytes()?;
    let ciphertext = seal_with_aad(mek, &nonce, &payload_json, &aad_prefix)?;

    let tmp_path = temp_vault_path(path);
    let mut file = open_temp_vault_file(&tmp_path)
        .map_err(|e| SolariusError::Io(format!("failed to create temp vault file: {e}")))?;

    let write_res = (|| -> std::io::Result<()> {
        file.write_all(&aad_prefix)?;
        file.write_all(&ciphertext)?;
        file.sync_all()?;
        Ok(())
    })();

    drop(file);

    if let Err(e) = write_res {
        let _ = std::fs::remove_file(&tmp_path);
        return Err(SolariusError::Io(format!(
            "failed to write temp vault file: {e}"
        )));
    }

    if let Err(e) = std::fs::rename(&tmp_path, path) {
        let _ = std::fs::remove_file(&tmp_path);
        return Err(SolariusError::Io(format!(
            "failed to rename temp vault file into place: {e}"
        )));
    }

    Ok(())
}

/// Reads and validates a `.solarius` vault envelope, returning `(raw_aad_bytes, header, ciphertext)`.
pub fn read_vault_envelope(path: &Path) -> Result<(Vec<u8>, VaultHeader, Vec<u8>), SolariusError> {
    let bytes = std::fs::read(path).map_err(|e| match e.kind() {
        ErrorKind::NotFound => SolariusError::VaultNotFound,
        _ => SolariusError::Io(format!("failed to read vault file: {e}")),
    })?;

    if bytes.len() < PREFIX_LEN {
        return Err(SolariusError::VaultFormat(
            "truncated vault container header".to_string(),
        ));
    }
    if &bytes[..8] != MAGIC {
        return Err(SolariusError::VaultFormat(
            "invalid vault magic bytes".to_string(),
        ));
    }

    let version = u16::from_le_bytes([bytes[8], bytes[9]]);
    if version != FORMAT_VERSION {
        return Err(SolariusError::VaultFormat(format!(
            "unsupported vault format version: {version}"
        )));
    }

    let header_len = u32::from_le_bytes([bytes[10], bytes[11], bytes[12], bytes[13]]);
    if header_len > MAX_HEADER_LEN {
        return Err(SolariusError::VaultFormat(format!(
            "vault header length {header_len} exceeds maximum {MAX_HEADER_LEN}"
        )));
    }

    let header_end = PREFIX_LEN + header_len as usize;
    if bytes.len() < header_end {
        return Err(SolariusError::VaultFormat(
            "truncated vault header JSON".to_string(),
        ));
    }

    let aad = bytes[..header_end].to_vec();
    let ciphertext = bytes[header_end..].to_vec();
    if ciphertext.len() < GCM_TAG_LEN {
        return Err(SolariusError::VaultFormat(
            "truncated vault ciphertext".to_string(),
        ));
    }

    let header: VaultHeader = serde_json::from_slice(&bytes[PREFIX_LEN..header_end])
        .map_err(|e| SolariusError::VaultFormat(format!("invalid vault header JSON: {e}")))?;

    Ok((aad, header, ciphertext))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::vault::crypto::open_with_aad;

    #[test]
    fn tampered_header_aad_fails_decryption() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("test.solarius");
        let mek = [7u8; 32];
        let header = VaultHeader::new_password_only(&mek, "pass123").unwrap();
        write_vault_file_atomic(&path, &header, &VaultPayload::default(), &mek).unwrap();

        // Deterministically flip a valid ASCII base64 character inside the header JSON
        // (preserving valid JSON) so read_vault_envelope succeeds and open_with_aad fails.
        let mut bytes = std::fs::read(&path).unwrap();
        let marker = b"\"salt_b64\":\"";
        let pos = bytes
            .windows(marker.len())
            .position(|w| w == marker)
            .expect("salt_b64 marker must exist in header JSON")
            + marker.len();
        bytes[pos] = if bytes[pos] == b'A' { b'B' } else { b'A' };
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
        assert!(matches!(
            read_vault_envelope(&path),
            Err(SolariusError::VaultFormat(_))
        ));

        // Valid magic, unsupported version
        let mut bad_ver = Vec::new();
        bad_ver.extend_from_slice(MAGIC);
        bad_ver.extend_from_slice(&99u16.to_le_bytes());
        bad_ver.extend_from_slice(&2u32.to_le_bytes());
        bad_ver.extend_from_slice(b"{}");
        bad_ver.extend_from_slice(&[0u8; 16]);
        std::fs::write(&path, &bad_ver).unwrap();
        assert!(matches!(
            read_vault_envelope(&path),
            Err(SolariusError::VaultFormat(_))
        ));

        // Truncated header
        std::fs::write(&path, b"SOLARIUS\x01\x00").unwrap();
        assert!(matches!(
            read_vault_envelope(&path),
            Err(SolariusError::VaultFormat(_))
        ));
    }

    #[test]
    fn atomic_save_preserves_original_on_unwritable_target_or_tmp() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("vault.solarius");
        let tmp_path = dir.path().join("vault.solarius.tmp");
        let mek = [3u8; 32];
        let header = VaultHeader::new_password_only(&mek, "pass123").unwrap();
        let payload = VaultPayload::default();

        write_vault_file_atomic(&path, &header, &payload, &mek).unwrap();
        assert!(path.exists());
        assert!(!tmp_path.exists());

        let original_bytes = std::fs::read(&path).unwrap();

        // Attempt atomic save into a non-existent parent directory -> fails cleanly, original intact
        let bad_path = dir.path().join("missing_dir").join("vault.solarius");
        let err = write_vault_file_atomic(&bad_path, &header, &payload, &mek).unwrap_err();
        assert!(matches!(err, SolariusError::Io(_)));
        assert_eq!(std::fs::read(&path).unwrap(), original_bytes);

        // If .tmp is a directory, writing .tmp fails and original vault remains untouched
        std::fs::create_dir(&tmp_path).unwrap();
        let err2 = write_vault_file_atomic(&path, &header, &payload, &mek).unwrap_err();
        assert!(matches!(err2, SolariusError::Io(_)));
        assert_eq!(std::fs::read(&path).unwrap(), original_bytes);
        std::fs::remove_dir(&tmp_path).unwrap();

        // Stale/truncated .tmp from a prior simulated crash leaves original readable
        // and is cleanly overwritten on the next atomic save.
        std::fs::write(&tmp_path, b"PARTIAL_CRASH_GARBAGE").unwrap();
        let (aad, parsed_hdr, ct) = read_vault_envelope(&path).unwrap();
        let pt = open_with_aad(&mek, &parsed_hdr.nonce_bytes().unwrap(), &ct, &aad).unwrap();
        let decoded: VaultPayload = serde_json::from_slice(&pt).unwrap();
        assert_eq!(decoded, payload);

        let mut next_header = header.clone();
        next_header.refresh_nonce();
        write_vault_file_atomic(&path, &next_header, &payload, &mek).unwrap();
        assert!(!tmp_path.exists());
        let (aad2, parsed_hdr2, ct2) = read_vault_envelope(&path).unwrap();
        assert_eq!(parsed_hdr2, next_header);
        let pt2 = open_with_aad(&mek, &parsed_hdr2.nonce_bytes().unwrap(), &ct2, &aad2).unwrap();
        let decoded2: VaultPayload = serde_json::from_slice(&pt2).unwrap();
        assert_eq!(decoded2, payload);
    }

    #[test]
    fn vault_envelope_roundtrip_decrypts_payload() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("roundtrip.solarius");
        let mek = [5u8; 32];
        let mut header = VaultHeader::new_password_only(&mek, "pass123").unwrap();
        let old_nonce = header.nonce_bytes().unwrap();
        header.refresh_nonce();
        let new_nonce = header.nonce_bytes().unwrap();
        assert_ne!(old_nonce, new_nonce);

        let payload = VaultPayload::default();
        write_vault_file_atomic(&path, &header, &payload, &mek).unwrap();
        let (aad, parsed_hdr, ct) = read_vault_envelope(&path).unwrap();
        assert_eq!(parsed_hdr, header);

        let pt = open_with_aad(&mek, &parsed_hdr.nonce_bytes().unwrap(), &ct, &aad).unwrap();
        let decoded: VaultPayload = serde_json::from_slice(&pt).unwrap();
        assert_eq!(decoded, payload);
    }
}
