use std::collections::HashMap;
use std::io::{Read, Write};
use std::sync::{Arc, Mutex};

use portable_pty::{native_pty_system, Child, CommandBuilder, MasterPty, PtySize};
use tokio::sync::{mpsc, RwLock};
use uuid::Uuid;

use crate::error::SolariusError;
use crate::ssh::session::TerminalEventSink;
use crate::ssh::{SessionState, TerminalEvent};

const MIN_TERMINAL_DIM: u16 = 1;
const MAX_TERMINAL_DIM: u16 = 1000;
const INPUT_CHANNEL_CAPACITY: usize = 256;
const READ_BUFFER_SIZE: usize = 4096;

/// Validates that terminal dimensions are within `1..=1000`.
fn validate_dimensions(cols: u16, rows: u16) -> Result<(), SolariusError> {
    if !(MIN_TERMINAL_DIM..=MAX_TERMINAL_DIM).contains(&cols)
        || !(MIN_TERMINAL_DIM..=MAX_TERMINAL_DIM).contains(&rows)
    {
        return Err(SolariusError::InvalidInput(format!(
            "terminal dimensions must be between {MIN_TERMINAL_DIM} and {MAX_TERMINAL_DIM}, got {cols}x{rows}"
        )));
    }
    Ok(())
}

/// Resolves the default user shell for the current platform.
fn resolve_shell() -> String {
    #[cfg(unix)]
    {
        std::env::var("SHELL")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "/bin/sh".to_string())
    }
    #[cfg(windows)]
    {
        std::env::var("COMSPEC")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "powershell.exe".to_string())
    }
    #[cfg(not(any(unix, windows)))]
    {
        "/bin/sh".to_string()
    }
}

struct PtySessionHandle {
    input_tx: mpsc::Sender<Vec<u8>>,
    master: Arc<Mutex<Box<dyn MasterPty + Send>>>,
    child: Arc<Mutex<Option<Box<dyn Child + Send + Sync>>>>,
    sink: TerminalEventSink,
}

/// Manages active local PTY shell sessions spawned via `portable-pty`.
pub struct LocalPtyManager {
    sessions: Arc<RwLock<HashMap<Uuid, PtySessionHandle>>>,
}

impl std::fmt::Debug for LocalPtyManager {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("LocalPtyManager").finish_non_exhaustive()
    }
}

impl Default for LocalPtyManager {
    fn default() -> Self {
        Self::new()
    }
}

impl LocalPtyManager {
    /// Creates a new [`LocalPtyManager`] with no active sessions.
    pub fn new() -> Self {
        Self {
            sessions: Arc::new(RwLock::new(HashMap::new())),
        }
    }

    /// Spawns a new local PTY shell session with the given dimensions and streams
    /// [`TerminalEvent`]s to `sink`.
    pub async fn spawn(
        &self,
        cols: u16,
        rows: u16,
        sink: TerminalEventSink,
    ) -> Result<Uuid, SolariusError> {
        validate_dimensions(cols, rows)?;

        let shell = resolve_shell();
        let spawned = tokio::task::spawn_blocking(move || -> Result<_, SolariusError> {
            let pty_system = native_pty_system();
            let pair = pty_system
                .openpty(PtySize {
                    rows,
                    cols,
                    pixel_width: 0,
                    pixel_height: 0,
                })
                .map_err(|e| SolariusError::Io(format!("failed to open PTY: {e}")))?;

            let mut cmd = CommandBuilder::new(&shell);
            cmd.env("TERM", "xterm-256color");

            let child = pair
                .slave
                .spawn_command(cmd)
                .map_err(|e| SolariusError::Io(format!("failed to spawn shell '{shell}': {e}")))?;

            // Drop the slave handle in the parent so the master reader sees EOF when the child exits.
            drop(pair.slave);

            let reader = pair
                .master
                .try_clone_reader()
                .map_err(|e| SolariusError::Io(format!("failed to clone PTY reader: {e}")))?;
            let writer = pair
                .master
                .take_writer()
                .map_err(|e| SolariusError::Io(format!("failed to take PTY writer: {e}")))?;

            Ok((pair.master, child, reader, writer))
        })
        .await
        .map_err(|e| SolariusError::Internal(format!("PTY spawn task failed: {e}")))??;

        let (master, child, mut reader, mut writer) = spawned;
        let session_id = Uuid::new_v4();
        let (input_tx, mut input_rx) = mpsc::channel::<Vec<u8>>(INPUT_CHANNEL_CAPACITY);
        let child_arc = Arc::new(Mutex::new(Some(child)));
        let master_arc = Arc::new(Mutex::new(master));

        let handle = PtySessionHandle {
            input_tx,
            master: master_arc,
            child: Arc::clone(&child_arc),
            sink: sink.clone(),
        };

        self.sessions.write().await.insert(session_id, handle);
        sink.send(TerminalEvent::StateChanged(SessionState::Connected));

        // Blocking writer task
        tokio::task::spawn_blocking(move || {
            while let Some(bytes) = input_rx.blocking_recv() {
                if writer.write_all(&bytes).is_err() || writer.flush().is_err() {
                    break;
                }
            }
        });

        // Blocking reader task
        let sessions_ref = Arc::clone(&self.sessions);
        let reader_sink = sink;
        let reader_child = Arc::clone(&child_arc);
        let rt_handle = tokio::runtime::Handle::current();
        tokio::task::spawn_blocking(move || {
            let mut buf = [0u8; READ_BUFFER_SIZE];
            let reason = loop {
                match reader.read(&mut buf) {
                    Ok(0) => break "process exited".to_string(),
                    Ok(n) => {
                        reader_sink.send(TerminalEvent::Data(buf[..n].to_vec()));
                    }
                    Err(err) => break format!("PTY read error: {err}"),
                }
            };

            // Reap child if it hasn't already been reaped by close()/close_all().
            if let Some(mut child) = reader_child
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .take()
            {
                let _ = child.wait();
            }

            // Remove session if still registered and notify listener.
            let removed = rt_handle.block_on(async {
                sessions_ref.write().await.remove(&session_id).is_some()
            });
            if removed {
                reader_sink.send(TerminalEvent::StateChanged(SessionState::Disconnected {
                    reason,
                }));
            }
        });

        Ok(session_id)
    }

    /// Sends raw terminal input bytes to an active local PTY session.
    pub async fn send_input(&self, session_id: Uuid, data: Vec<u8>) -> Result<(), SolariusError> {
        let tx = {
            let guard = self.sessions.read().await;
            let handle = guard
                .get(&session_id)
                .ok_or(SolariusError::SessionNotFound(session_id))?;
            handle.input_tx.clone()
        };

        tx.send(data)
            .await
            .map_err(|_| SolariusError::SessionNotFound(session_id))
    }

    /// Resizes an active local PTY session (`cols` and `rows` must be within `1..=1000`).
    pub async fn resize(
        &self,
        session_id: Uuid,
        cols: u16,
        rows: u16,
    ) -> Result<(), SolariusError> {
        validate_dimensions(cols, rows)?;

        let master = {
            let guard = self.sessions.read().await;
            let handle = guard
                .get(&session_id)
                .ok_or(SolariusError::SessionNotFound(session_id))?;
            Arc::clone(&handle.master)
        };

        tokio::task::spawn_blocking(move || {
            let guard = master.lock().unwrap_or_else(|p| p.into_inner());
            guard
                .resize(PtySize {
                    rows,
                    cols,
                    pixel_width: 0,
                    pixel_height: 0,
                })
                .map_err(|e| SolariusError::Io(format!("failed to resize PTY: {e}")))
        })
        .await
        .map_err(|e| SolariusError::Internal(format!("PTY resize task failed: {e}")))?
    }

    /// Closes an active local PTY session, killing and reaping the child process.
    pub async fn close(&self, session_id: Uuid) -> Result<(), SolariusError> {
        let handle = self
            .sessions
            .write()
            .await
            .remove(&session_id)
            .ok_or(SolariusError::SessionNotFound(session_id))?;

        terminate_handle(handle).await;
        Ok(())
    }

    /// Closes all active local PTY sessions, killing and reaping every child process.
    pub async fn close_all(&self) {
        let handles: Vec<PtySessionHandle> = {
            let mut guard = self.sessions.write().await;
            guard.drain().map(|(_, h)| h).collect()
        };

        for handle in handles {
            terminate_handle(handle).await;
        }
    }
}

async fn terminate_handle(handle: PtySessionHandle) {
    let PtySessionHandle {
        input_tx,
        master,
        child,
        sink,
    } = handle;

    drop(input_tx);
    drop(master);

    let _ = tokio::task::spawn_blocking(move || {
        if let Some(mut c) = child.lock().unwrap_or_else(|p| p.into_inner()).take() {
            let _ = c.kill();
            let _ = c.wait();
        }
    })
    .await;

    sink.send(TerminalEvent::StateChanged(SessionState::Disconnected {
        reason: "closed".to_string(),
    }));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn spawn_echo_resize_validation_and_close_terminate_child_cleanly() {
        let mgr = LocalPtyManager::new();
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        assert!(matches!(
            mgr.spawn(0, 24, TerminalEventSink::Mpsc(tx.clone())).await,
            Err(SolariusError::InvalidInput(_))
        ));

        let id = mgr
            .spawn(80, 24, TerminalEventSink::Mpsc(tx))
            .await
            .unwrap();
        assert!(matches!(
            mgr.resize(id, 1001, 24).await,
            Err(SolariusError::InvalidInput(_))
        ));

        mgr.resize(id, 100, 30).await.unwrap();
        mgr.send_input(id, b"echo SOLARIUS_PTY_OK\n".to_vec())
            .await
            .unwrap();

        let mut collected = String::new();
        let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(5);
        while !collected.contains("SOLARIUS_PTY_OK") {
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            let event = tokio::time::timeout(remaining, rx.recv())
                .await
                .expect("timed out waiting for PTY output")
                .expect("event channel closed before marker appeared");
            if let TerminalEvent::Data(bytes) = event {
                collected.push_str(&String::from_utf8_lossy(&bytes));
            }
        }

        mgr.close(id).await.unwrap();
        assert!(matches!(
            mgr.send_input(id, b"ls\n".to_vec()).await,
            Err(SolariusError::SessionNotFound(_))
        ));
    }

    #[tokio::test]
    async fn close_all_terminates_all_active_sessions() {
        let mgr = LocalPtyManager::new();
        let (tx1, _rx1) = tokio::sync::mpsc::unbounded_channel();
        let (tx2, _rx2) = tokio::sync::mpsc::unbounded_channel();

        let id1 = mgr
            .spawn(80, 24, TerminalEventSink::Mpsc(tx1))
            .await
            .unwrap();
        let id2 = mgr
            .spawn(80, 24, TerminalEventSink::Mpsc(tx2))
            .await
            .unwrap();

        mgr.close_all().await;

        assert!(matches!(
            mgr.send_input(id1, b"echo hi\n".to_vec()).await,
            Err(SolariusError::SessionNotFound(_))
        ));
        assert!(matches!(
            mgr.send_input(id2, b"echo hi\n".to_vec()).await,
            Err(SolariusError::SessionNotFound(_))
        ));
    }
}
