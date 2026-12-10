use serde::ser::SerializeStruct;
use serde::{Serialize, Serializer};
use uuid::Uuid;

/// Application-level error type serialized over Tauri IPC as `{ kind, message }`.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum SolariusError {
    /// Invalid configuration or user-supplied path/setting.
    #[error("invalid configuration: {0}")]
    InvalidConfig(String),
    /// Filesystem or I/O failure.
    #[error("I/O error: {0}")]
    Io(String),
    /// Unexpected internal failure.
    #[error("internal error: {0}")]
    Internal(String),
    /// Vault must be unlocked before performing this operation.
    #[error("vault is locked")]
    VaultLocked,
    /// A vault file already exists at the target path.
    #[error("vault already exists")]
    VaultAlreadyExists,
    /// No vault file was found at the target path.
    #[error("vault not found")]
    VaultNotFound,
    /// Corrupt, truncated, or unsupported `.solarius` vault container.
    #[error("invalid vault format: {0}")]
    VaultFormat(String),
    /// Cryptographic key derivation, encryption, or authentication failure.
    #[error("cryptographic error: {0}")]
    Crypto(String),
    /// Incorrect master password or recovery key.
    #[error("invalid credentials: {0}")]
    InvalidCredentials(String),
    /// Unlock requires an enrolled FIDO2 security key.
    #[error("security key required")]
    SecurityKeyRequired,
    /// FIDO2 security key operation failed or key is missing.
    #[error("security key failed: {0}")]
    SecurityKeyFailed(String),
    /// Remote SSH host key did not match the trusted fingerprint.
    #[error("host key mismatch: expected {expected}, actual {actual}")]
    HostKeyMismatch { expected: String, actual: String },
    /// SSH authentication failed.
    #[error("SSH authentication failed: {0}")]
    SshAuthFailed(String),
    /// SSH protocol or transport error.
    #[error("SSH protocol error: {0}")]
    SshProtocol(String),
    /// Requested SSH session ID does not exist.
    #[error("SSH session not found: {0}")]
    SessionNotFound(Uuid),
    /// Invalid caller input.
    #[error("invalid input: {0}")]
    InvalidInput(String),
    /// Remote SFTP server denied permission for the requested path or operation.
    #[error("SFTP permission denied: {0}")]
    SftpPermissionDenied(String),
    /// SFTP protocol or subsystem failure.
    #[error("SFTP error: {0}")]
    SftpError(String),
    /// SFTP file transfer was cancelled by the caller.
    #[error("transfer cancelled")]
    TransferCancelled,
}

impl Serialize for SolariusError {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        let kind = match self {
            Self::InvalidConfig(_) => "invalid_config",
            Self::Io(_) => "io",
            Self::Internal(_) => "internal",
            Self::VaultLocked => "vault_locked",
            Self::VaultAlreadyExists => "vault_already_exists",
            Self::VaultNotFound => "vault_not_found",
            Self::VaultFormat(_) => "vault_format",
            Self::Crypto(_) => "crypto",
            Self::InvalidCredentials(_) => "invalid_credentials",
            Self::SecurityKeyRequired => "security_key_required",
            Self::SecurityKeyFailed(_) => "security_key_failed",
            Self::HostKeyMismatch { .. } => "host_key_mismatch",
            Self::SshAuthFailed(_) => "ssh_auth_failed",
            Self::SshProtocol(_) => "ssh_protocol",
            Self::SessionNotFound(_) => "session_not_found",
            Self::InvalidInput(_) => "invalid_input",
            Self::SftpPermissionDenied(_) => "sftp_permission_denied",
            Self::SftpError(_) => "sftp_error",
            Self::TransferCancelled => "transfer_cancelled",
        };
        let mut state = serializer.serialize_struct("SolariusError", 2)?;
        state.serialize_field("kind", kind)?;
        state.serialize_field("message", &self.to_string())?;
        state.end()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn serializes_variants_with_kind_and_message() {
        let cases = [
            (
                SolariusError::InvalidConfig("bad path".to_string()),
                "invalid_config",
                "invalid configuration: bad path",
            ),
            (
                SolariusError::Io("disk full".to_string()),
                "io",
                "I/O error: disk full",
            ),
            (
                SolariusError::Internal("unexpected state".to_string()),
                "internal",
                "internal error: unexpected state",
            ),
        ];

        for (err, expected_kind, expected_msg) in cases {
            let json = serde_json::to_value(&err).unwrap();
            assert_eq!(json["kind"], expected_kind);
            assert_eq!(json["message"], expected_msg);
        }
    }

    #[test]
    fn serializes_vault_and_security_key_variants() {
        let cases = [
            (
                SolariusError::VaultLocked,
                "vault_locked",
                "vault is locked",
            ),
            (
                SolariusError::VaultAlreadyExists,
                "vault_already_exists",
                "vault already exists",
            ),
            (
                SolariusError::VaultNotFound,
                "vault_not_found",
                "vault not found",
            ),
            (
                SolariusError::VaultFormat("bad magic".to_string()),
                "vault_format",
                "invalid vault format: bad magic",
            ),
            (
                SolariusError::Crypto("tag mismatch".to_string()),
                "crypto",
                "cryptographic error: tag mismatch",
            ),
            (
                SolariusError::InvalidCredentials("wrong password".to_string()),
                "invalid_credentials",
                "invalid credentials: wrong password",
            ),
            (
                SolariusError::SecurityKeyRequired,
                "security_key_required",
                "security key required",
            ),
            (
                SolariusError::SecurityKeyFailed("touch timed out".to_string()),
                "security_key_failed",
                "security key failed: touch timed out",
            ),
        ];

        for (err, expected_kind, expected_msg) in cases {
            let json = serde_json::to_value(&err).unwrap();
            assert_eq!(json["kind"], expected_kind);
            assert_eq!(json["message"], expected_msg);
        }
    }

    #[test]
    fn serializes_ssh_and_session_variants() {
        let session_id = Uuid::nil();
        let session_msg = format!("SSH session not found: {session_id}");
        let cases = [
            (
                SolariusError::HostKeyMismatch {
                    expected: "SHA256:aaa".to_string(),
                    actual: "SHA256:bbb".to_string(),
                },
                "host_key_mismatch",
                "host key mismatch: expected SHA256:aaa, actual SHA256:bbb",
            ),
            (
                SolariusError::SshAuthFailed("permission denied".to_string()),
                "ssh_auth_failed",
                "SSH authentication failed: permission denied",
            ),
            (
                SolariusError::SshProtocol("unexpected EOF".to_string()),
                "ssh_protocol",
                "SSH protocol error: unexpected EOF",
            ),
            (
                SolariusError::SessionNotFound(session_id),
                "session_not_found",
                session_msg.as_str(),
            ),
            (
                SolariusError::InvalidInput("empty host".to_string()),
                "invalid_input",
                "invalid input: empty host",
            ),
        ];

        for (err, expected_kind, expected_msg) in cases {
            let json = serde_json::to_value(&err).unwrap();
            assert_eq!(json["kind"], expected_kind);
            assert_eq!(json["message"], expected_msg);
        }
    }

    #[test]
    fn serializes_sftp_and_transfer_variants() {
        let cases = [
            (
                SolariusError::SftpPermissionDenied("/root/secret".to_string()),
                "sftp_permission_denied",
                "SFTP permission denied: /root/secret",
            ),
            (
                SolariusError::SftpError("channel closed".to_string()),
                "sftp_error",
                "SFTP error: channel closed",
            ),
            (
                SolariusError::TransferCancelled,
                "transfer_cancelled",
                "transfer cancelled",
            ),
        ];

        for (err, expected_kind, expected_msg) in cases {
            let json = serde_json::to_value(&err).unwrap();
            assert_eq!(json["kind"], expected_kind);
            assert_eq!(json["message"], expected_msg);
        }
    }
}
