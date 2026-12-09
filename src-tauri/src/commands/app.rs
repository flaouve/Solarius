use serde::Serialize;
use tauri::State;

use crate::error::SolariusError;
use crate::state::AppState;

/// Basic application metadata returned by the `app_info` IPC command.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct AppInfo {
    pub name: String,
    pub version: String,
    pub vault_path: String,
}

/// Constructs [`AppInfo`] from the managed [`AppState`].
pub fn build_app_info(state: &AppState) -> AppInfo {
    AppInfo {
        name: env!("CARGO_PKG_NAME").to_string(),
        version: env!("CARGO_PKG_VERSION").to_string(),
        vault_path: state.vault_path().to_string_lossy().into_owned(),
    }
}

/// Returns application name, version, and active vault path.
#[tauri::command]
pub fn app_info(state: State<'_, AppState>) -> Result<AppInfo, SolariusError> {
    Ok(build_app_info(&state))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    #[test]
    fn build_app_info_returns_package_metadata_and_vault_path() {
        let state = AppState::new(PathBuf::from("/tmp/solarius-data/default.solarius"));
        let info = build_app_info(&state);
        assert_eq!(info.name, "solarius");
        assert_eq!(info.version, env!("CARGO_PKG_VERSION"));
        assert_eq!(info.vault_path, "/tmp/solarius-data/default.solarius");
    }

    #[test]
    fn app_info_serializes_expected_fields() {
        let info = AppInfo {
            name: "solarius".to_string(),
            version: "0.1.0".to_string(),
            vault_path: "/tmp/vault.solarius".to_string(),
        };
        let value = serde_json::to_value(&info).unwrap();
        assert_eq!(value["name"], "solarius");
        assert_eq!(value["version"], "0.1.0");
        assert_eq!(value["vault_path"], "/tmp/vault.solarius");
    }
}
