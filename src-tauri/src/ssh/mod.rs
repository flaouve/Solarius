use serde::Serialize;
use uuid::Uuid;

pub mod auth;
pub mod known_hosts;
pub mod session;
#[cfg(test)]
pub mod test_server;

/// Lifecycle state of an active SSH session.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum SessionState {
    Connecting,
    Connected,
    Disconnected { reason: String },
}

/// Terminal output or lifecycle event emitted to the frontend.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "event", content = "data", rename_all = "snake_case")]
pub enum TerminalEvent {
    Data(Vec<u8>),
    HostKeyPrompt {
        request_id: Uuid,
        host: String,
        port: u16,
        key_type: String,
        fingerprint_sha256: String,
    },
    StateChanged(SessionState),
}

/// Maps a [`russh::Error`] into [`crate::error::SolariusError::SshProtocol`].
pub fn map_russh_error(err: russh::Error) -> crate::error::SolariusError {
    crate::error::SolariusError::SshProtocol(err.to_string())
}
