pub mod fido2;
pub mod mock;

use async_trait::async_trait;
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
    /// Raw public key bytes.
    pub public_key_bytes: Vec<u8>,
    /// OpenSSH-formatted public key line.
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
