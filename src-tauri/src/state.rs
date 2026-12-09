use std::path::{Path, PathBuf};

use crate::error::SolariusError;

/// Shared application state managed by Tauri.
#[derive(Debug, Clone)]
pub struct AppState {
    vault_path: PathBuf,
}

impl AppState {
    /// Creates a new [`AppState`] configured with the given vault file path.
    pub fn new(vault_path: PathBuf) -> Self {
        Self { vault_path }
    }

    /// Returns the resolved vault file path.
    pub fn vault_path(&self) -> &Path {
        &self.vault_path
    }

    /// Resolves the vault file path from an optional environment override or falls back
    /// to `<app_data_dir>/default.solarius`.
    pub fn resolve_vault_path(
        env_override: Option<&str>,
        app_data_dir: &Path,
    ) -> Result<PathBuf, SolariusError> {
        match env_override {
            None => Ok(app_data_dir.join("default.solarius")),
            Some(raw) => {
                let trimmed = raw.trim();
                if trimmed.is_empty() {
                    return Err(SolariusError::InvalidConfig(
                        "SOLARIUS_VAULT_PATH cannot be empty".to_string(),
                    ));
                }
                let candidate = PathBuf::from(trimmed);
                if trimmed.ends_with('/')
                    || trimmed.ends_with('\\')
                    || candidate.file_name().is_none()
                    || candidate.is_dir()
                {
                    return Err(SolariusError::InvalidConfig(
                        "SOLARIUS_VAULT_PATH must be a file path, not a directory".to_string(),
                    ));
                }
                Ok(candidate)
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    #[test]
    fn resolve_vault_path_uses_default_when_env_none() {
        let dir = PathBuf::from("/tmp/solarius-data");
        let resolved = AppState::resolve_vault_path(None, &dir).unwrap();
        assert_eq!(resolved, dir.join("default.solarius"));
    }

    #[test]
    fn resolve_vault_path_uses_valid_env_override() {
        let dir = PathBuf::from("/tmp/solarius-data");
        let resolved = AppState::resolve_vault_path(Some(" /tmp/custom.solarius "), &dir).unwrap();
        assert_eq!(resolved, PathBuf::from("/tmp/custom.solarius"));
    }

    #[test]
    fn resolve_vault_path_rejects_empty_or_dir_override() {
        let dir = PathBuf::from("/tmp/solarius-data");
        assert!(matches!(
            AppState::resolve_vault_path(Some("   "), &dir),
            Err(SolariusError::InvalidConfig(_))
        ));
        assert!(matches!(
            AppState::resolve_vault_path(Some("/tmp/"), &dir),
            Err(SolariusError::InvalidConfig(_))
        ));
        assert!(matches!(
            AppState::resolve_vault_path(Some("/tmp"), &dir),
            Err(SolariusError::InvalidConfig(_))
        ));
    }
}
