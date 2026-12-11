use tauri::State;
use uuid::Uuid;

use crate::error::SolariusError;
use crate::metrics::SystemMetrics;
use crate::state::AppState;

/// Collects live CPU, RAM, swap, and disk metrics for the local machine.
#[tauri::command]
pub async fn metrics_poll_local(
    state: State<'_, AppState>,
) -> Result<SystemMetrics, SolariusError> {
    state.metrics().poll_local().await
}

/// Collects live metrics for an SSH session via `/proc` over a separate `exec` channel, or from an
/// `http://` Prometheus exporter when `metrics_url` is provided. Returns `available: false`
/// (never an SSH error) when metrics cannot be collected.
#[tauri::command]
pub async fn metrics_poll_ssh(
    state: State<'_, AppState>,
    session_id: Uuid,
    metrics_url: Option<String>,
) -> Result<SystemMetrics, SolariusError> {
    state
        .metrics()
        .poll_ssh(state.ssh(), session_id, metrics_url.as_deref())
        .await
}
