use serde::Serialize;
use uuid::Uuid;

pub mod auth;
pub mod known_hosts;
#[cfg(test)]
pub mod test_server;

/// Lifecycle state of an active SSH session.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum SessionState {
    Connecting,
    Connected,
    Closed,
}

/// Terminal output or lifecycle event emitted to the frontend.
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum TerminalEvent {
    Data { session_id: Uuid, bytes: Vec<u8> },
    State { session_id: Uuid, state: SessionState },
    Error { session_id: Uuid, message: String },
    Closed { session_id: Uuid },
}

/// Maps a [`russh::Error`] into [`crate::error::SolariusError::SshProtocol`].
pub fn map_russh_error(err: russh::Error) -> crate::error::SolariusError {
    crate::error::SolariusError::SshProtocol(err.to_string())
}
