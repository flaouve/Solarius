use serde::ser::SerializeStruct;
use serde::{Serialize, Serializer};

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
}
