use tauri::ipc::Channel;
use tauri::State;
use uuid::Uuid;

use crate::error::SolariusError;
use crate::ssh::session::TerminalEventSink;
use crate::ssh::TerminalEvent;
use crate::state::AppState;

/// Spawns a local PTY shell session and streams [`TerminalEvent`]s over the provided Tauri [`Channel`].
#[tauri::command]
pub async fn local_pty_spawn(
    state: State<'_, AppState>,
    cols: u16,
    rows: u16,
    on_event: Channel<TerminalEvent>,
) -> Result<Uuid, SolariusError> {
    state
        .local_pty()
        .spawn(cols, rows, TerminalEventSink::from(on_event))
        .await
}

/// Sends raw terminal input bytes to an active local PTY session.
#[tauri::command]
pub async fn local_pty_send_input(
    state: State<'_, AppState>,
    session_id: Uuid,
    data: Vec<u8>,
) -> Result<(), SolariusError> {
    state.local_pty().send_input(session_id, data).await
}

/// Resizes an active local PTY session (`cols` and `rows` must be within `1..=1000`).
#[tauri::command]
pub async fn local_pty_resize(
    state: State<'_, AppState>,
    session_id: Uuid,
    cols: u16,
    rows: u16,
) -> Result<(), SolariusError> {
    state.local_pty().resize(session_id, cols, rows).await
}

/// Closes an active local PTY session.
#[tauri::command]
pub async fn local_pty_close(
    state: State<'_, AppState>,
    session_id: Uuid,
) -> Result<(), SolariusError> {
    state.local_pty().close(session_id).await
}
