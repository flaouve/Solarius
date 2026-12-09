pub mod fido2;
pub mod mock;

use async_trait::async_trait;
use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use serde::{Deserialize, Serialize};
use zeroize::Zeroizing;

use crate::error::SolariusError;

/// Supported hardware security key SSH algorithms.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum SkAlgorithm {
    /// `sk-ssh-ed25519@openssh.com`
    Ed25519,
    /// `sk-ecdsa-sha2-nistp256@openssh.com`
    Ecdsa256,
}

/// Metadata returned when enrolling a FIDO2 `hmac-secret` credential.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct Fido2CredentialInfo {
    /// Raw WebAuthn/CTAP2 credential ID.
    pub credential_id: Vec<u8>,
    /// User-assigned label for the security key.
    pub label: String,
}

/// Material returned when generating a FIDO2 SSH key (`sk-*`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct Fido2SshKeyData {
    /// Key algorithm.
    pub algorithm: SkAlgorithm,
    /// FIDO2 key handle (credential ID).
    pub key_handle: Vec<u8>,
    /// Raw public key bytes (32-byte Ed25519 key or 65-byte uncompressed P-256 point).
    pub public_key_bytes: Vec<u8>,
    /// OpenSSH-formatted public key line (`sk-ssh-ed25519@openssh.com ...` or `sk-ecdsa-sha2-nistp256@openssh.com ...`).
    pub public_key_openssh: String,
    /// Relying Party ID (e.g. `"ssh:"`).
    pub rp_id: String,
    /// SSH application string (e.g. `"ssh:"`).
    pub application: String,
}

/// Signature produced by a FIDO2 security key for an SSH challenge.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct Fido2SshSignature {
    /// Raw signature bytes.
    pub signature: Vec<u8>,
    /// Authenticator flags byte (e.g. UP=0x01, UV=0x04).
    pub flags: u8,
    /// Authenticator signature counter.
    pub counter: u32,
}

/// Abstraction over hardware FIDO2 / CTAP2 security keys and in-memory mocks.
#[async_trait]
pub trait SecurityKeyProvider: Send + Sync {
    /// Enrolls a new `hmac-secret`-capable credential on the security key.
    async fn enroll_hmac_secret(&self, label: &str) -> Result<Fido2CredentialInfo, SolariusError>;

    /// Evaluates the `hmac-secret` extension for `credential_id` with a 32-byte `salt`.
    async fn evaluate_hmac_secret(
        &self,
        credential_id: &[u8],
        salt: &[u8; 32],
    ) -> Result<Zeroizing<[u8; 32]>, SolariusError>;

    /// Generates an SSH security key (`sk-*`) bound to `rp_id`.
    async fn generate_ssh_key(
        &self,
        algorithm: SkAlgorithm,
        rp_id: &str,
    ) -> Result<Fido2SshKeyData, SolariusError>;

    /// Signs an SSH challenge using the given `key_handle` and `rp_id`.
    async fn sign_ssh_challenge(
        &self,
        key_handle: &[u8],
        rp_id: &str,
        flags: u8,
        challenge: &[u8],
    ) -> Result<Fido2SshSignature, SolariusError>;
}

fn push_ssh_string(buf: &mut Vec<u8>, data: &[u8]) {
    buf.extend_from_slice(&(data.len() as u32).to_be_bytes());
    buf.extend_from_slice(data);
}

/// Extracts raw public key bytes from either raw key bytes or an X.509 SPKI DER encoding.
#[cfg(any(feature = "hardware-fido2", test))]
pub(crate) fn extract_raw_sk_pubkey(
    algorithm: SkAlgorithm,
    key_bytes: &[u8],
) -> Result<Vec<u8>, SolariusError> {
    match algorithm {
        SkAlgorithm::Ed25519 => {
            if key_bytes.len() == 32 {
                return Ok(key_bytes.to_vec());
            }
            // Standard Ed25519 SubjectPublicKeyInfo DER is 44 bytes (12-byte header + 32-byte key).
            if key_bytes.len() == 44 {
                return Ok(key_bytes[12..].to_vec());
            }
            Err(SolariusError::SecurityKeyFailed(format!(
                "unexpected Ed25519 public key length: {}",
                key_bytes.len()
            )))
        }
        SkAlgorithm::Ecdsa256 => {
            if key_bytes.len() == 65 && key_bytes[0] == 0x04 {
                return Ok(key_bytes.to_vec());
            }
            // Standard P-256 SubjectPublicKeyInfo DER is 91 bytes (26-byte header + 65-byte point).
            if key_bytes.len() == 91 && key_bytes[26] == 0x04 {
                return Ok(key_bytes[26..].to_vec());
            }
            Err(SolariusError::SecurityKeyFailed(format!(
                "unexpected ECDSA P-256 public key length: {}",
                key_bytes.len()
            )))
        }
    }
}

/// Formats raw public key bytes and an SSH `application` into an OpenSSH `sk-*` public key line.
pub(crate) fn format_openssh_sk_public_key(
    algorithm: SkAlgorithm,
    raw_pubkey: &[u8],
    application: &str,
) -> Result<String, SolariusError> {
    let mut blob = Vec::with_capacity(64 + raw_pubkey.len() + application.len());
    let key_type = match algorithm {
        SkAlgorithm::Ed25519 => {
            if raw_pubkey.len() != 32 {
                return Err(SolariusError::SecurityKeyFailed(format!(
                    "expected 32-byte Ed25519 public key, got {}",
                    raw_pubkey.len()
                )));
            }
            "sk-ssh-ed25519@openssh.com"
        }
        SkAlgorithm::Ecdsa256 => {
            if raw_pubkey.len() != 65 || raw_pubkey[0] != 0x04 {
                return Err(SolariusError::SecurityKeyFailed(format!(
                    "expected 65-byte uncompressed P-256 point, got {}",
                    raw_pubkey.len()
                )));
            }
            "sk-ecdsa-sha2-nistp256@openssh.com"
        }
    };

    push_ssh_string(&mut blob, key_type.as_bytes());
    if algorithm == SkAlgorithm::Ecdsa256 {
        push_ssh_string(&mut blob, b"nistp256");
    }
    push_ssh_string(&mut blob, raw_pubkey);
    push_ssh_string(&mut blob, application.as_bytes());

    Ok(format!("{key_type} {}", BASE64.encode(&blob)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extract_raw_sk_pubkey_handles_raw_and_spki_der() {
        let raw_ed = [0x11u8; 32];
        assert_eq!(
            extract_raw_sk_pubkey(SkAlgorithm::Ed25519, &raw_ed).unwrap(),
            raw_ed
        );

        let mut spki_ed = vec![0x30u8; 12];
        spki_ed.extend_from_slice(&raw_ed);
        assert_eq!(
            extract_raw_sk_pubkey(SkAlgorithm::Ed25519, &spki_ed).unwrap(),
            raw_ed
        );

        let mut raw_p256 = vec![0x04u8];
        raw_p256.extend_from_slice(&[0x22u8; 64]);
        assert_eq!(
            extract_raw_sk_pubkey(SkAlgorithm::Ecdsa256, &raw_p256).unwrap(),
            raw_p256
        );

        let mut spki_p256 = vec![0x30u8; 26];
        spki_p256.extend_from_slice(&raw_p256);
        assert_eq!(
            extract_raw_sk_pubkey(SkAlgorithm::Ecdsa256, &spki_p256).unwrap(),
            raw_p256
        );

        let line = format_openssh_sk_public_key(SkAlgorithm::Ecdsa256, &raw_p256, "ssh:").unwrap();
        assert!(line.starts_with("sk-ecdsa-sha2-nistp256@openssh.com "));
    }
}
