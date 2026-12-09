use tauri::Manager;

pub mod commands;
pub mod error;
pub mod state;

/// Configures and runs the Tauri desktop application.
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .setup(|app| {
            let app_data_dir = app.path().app_data_dir()?;
            let env_override = std::env::var("SOLARIUS_VAULT_PATH").ok();
            let vault_path =
                state::AppState::resolve_vault_path(env_override.as_deref(), &app_data_dir)?;
            if let Some(parent) = vault_path.parent() {
                if !parent.as_os_str().is_empty() {
                    std::fs::create_dir_all(parent)?;
                }
            }
            app.manage(state::AppState::new(vault_path));
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![commands::app::app_info])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
