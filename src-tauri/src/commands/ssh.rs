use tauri::ipc::Channel;
use tauri::State;
use uuid::Uuid;

use crate::error::SolariusError;
use crate::ssh::session::TerminalEventSink;
use crate::ssh::TerminalEvent;
use crate::state::AppState;

/// Opens an SSH PTY session to the vault host identified by `host_id` and streams
/// [`TerminalEvent`]s over the provided Tauri [`Channel`].
#[tauri::command]
pub async fn ssh_connect(
    state: State<'_, AppState>,
    host_id: Uuid,
    cols: u16,
    rows: u16,
    on_event: Channel<TerminalEvent>,
) -> Result<Uuid, SolariusError> {
    state
        .ssh()
        .connect(host_id, cols, rows, TerminalEventSink::from(on_event))
        .await
}

/// Sends raw terminal input bytes to an active SSH session.
#[tauri::command]
pub async fn ssh_send_input(
    state: State<'_, AppState>,
    session_id: Uuid,
    data: Vec<u8>,
) -> Result<(), SolariusError> {
    state.ssh().send_input(session_id, data).await
}

/// Resizes the PTY of an active SSH session (`cols` and `rows` must be within `1..=1000`).
#[tauri::command]
pub async fn ssh_resize(
    state: State<'_, AppState>,
    session_id: Uuid,
    cols: u16,
    rows: u16,
) -> Result<(), SolariusError> {
    state.ssh().resize(session_id, cols, rows).await
}

/// Disconnects an active SSH session.
#[tauri::command]
pub async fn ssh_disconnect(
    state: State<'_, AppState>,
    session_id: Uuid,
) -> Result<(), SolariusError> {
    state.ssh().disconnect(session_id).await
}

/// Resolves a pending TOFU host-key confirmation prompt.
#[tauri::command]
pub async fn ssh_accept_host_key(
    state: State<'_, AppState>,
    request_id: Uuid,
    accept: bool,
) -> Result<(), SolariusError> {
    state.ssh().accept_host_key(request_id, accept)
}
