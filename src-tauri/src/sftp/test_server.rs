use std::collections::HashMap;
use std::io::SeekFrom;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, RwLock};
use std::time::Duration;

use russh::keys::{Algorithm, HashAlg, PrivateKey, PublicKey};
use russh::server::{Auth, ChannelOpenHandle, Config, Handler, Msg, Session, VerifiedPublicKey};
use russh::{Channel, ChannelId};
use russh_sftp::protocol::{
    Attrs, Data, File, FileAttributes, Handle, Name, OpenFlags, Status, StatusCode, Version,
};
use russh_sftp::server::Handler as SftpHandler;
use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::sync::Mutex;
use tokio_util::sync::CancellationToken;

use crate::ssh::test_server::TestOsRng;

/// Configuration for the in-process [`TestSftpServer`].
#[derive(Clone)]
pub struct TestSftpServerConfig {
    /// Root directory acting as the virtual SFTP `/` jail.
    pub root_dir: PathBuf,
    /// Expected SSH username.
    pub username: String,
    /// Optional password accepted for password authentication.
    pub password: Option<String>,
    /// Public keys accepted for publickey authentication.
    pub authorized_keys: Vec<PublicKey>,
    /// Optional explicit server host key; generated randomly if `None`.
    pub host_key: Option<PrivateKey>,
    /// Whether `none` authentication is accepted for `username`.
    pub allow_none_auth: bool,
    /// Virtual remote paths (e.g. `"/denied"`) where operations deterministically fail
    /// with `StatusCode::PermissionDenied`, even when running as UID 0.
    pub denied_paths: Vec<String>,
    /// Optional delay added before replying to each SFTP `read` request.
    pub read_chunk_delay: Option<Duration>,
    /// Optional delay added when closing an open SFTP file handle.
    pub close_delay: Option<Duration>,
    /// Optional notifier signaled when the server begins handling a file `close`.
    pub on_file_close_started: Option<Arc<tokio::sync::Notify>>,
}

impl Default for TestSftpServerConfig {
    fn default() -> Self {
        Self {
            root_dir: std::env::temp_dir(),
            username: "testuser".to_string(),
            password: Some("testpass".to_string()),
            authorized_keys: Vec::new(),
            host_key: None,
            allow_none_auth: false,
            denied_paths: Vec::new(),
            read_chunk_delay: None,
            close_delay: None,
            on_file_close_started: None,
        }
    }
}

/// Handle to a running [`TestSftpServer`] instance.
pub struct TestSftpServerHandle {
    addr: SocketAddr,
    server_config: Arc<RwLock<Arc<Config>>>,
    cancel: CancellationToken,
}

impl TestSftpServerHandle {
    /// Returns the local socket address the server is listening on.
    pub fn addr(&self) -> SocketAddr {
        self.addr
    }

    /// Returns the SHA-256 fingerprint of the current server host key.
    pub fn host_key_fingerprint(&self) -> String {
        let guard = self.server_config.read().expect("server config lock");
        guard.keys[0]
            .public_key()
            .fingerprint(HashAlg::Sha256)
            .to_string()
    }

    /// Replaces the server's host key with a newly generated Ed25519 key for
    /// subsequent connections (useful for MITM / host-key-rotation tests).
    pub fn rotate_host_key(&self) -> PrivateKey {
        let new_key = PrivateKey::random(&mut TestOsRng, Algorithm::Ed25519)
            .expect("generate rotated Ed25519 host key");
        let mut guard = self.server_config.write().expect("server config lock");
        *guard = build_russh_config(new_key.clone());
        new_key
    }

    /// Stops the server accept loop and terminates active connections.
    pub fn shutdown(&self) {
        self.cancel.cancel();
    }
}

impl Drop for TestSftpServerHandle {
    fn drop(&mut self) {
        self.cancel.cancel();
    }
}

fn build_russh_config(host_key: PrivateKey) -> Arc<Config> {
    Arc::new(Config {
        inactivity_timeout: Some(Duration::from_secs(60)),
        auth_rejection_time: Duration::from_millis(10),
        auth_rejection_time_initial: Some(Duration::from_millis(0)),
        keys: vec![host_key],
        ..Default::default()
    })
}

/// In-process `russh` + `russh-sftp` server backed by a filesystem jail for offline integration tests.
pub struct TestSftpServer;

impl TestSftpServer {
    /// Binds to `127.0.0.1:0` and spawns the SFTP-enabled SSH server in the background.
    pub async fn spawn(config: TestSftpServerConfig) -> (SocketAddr, TestSftpServerHandle) {
        let host_key = config.host_key.clone().unwrap_or_else(|| {
            PrivateKey::random(&mut TestOsRng, Algorithm::Ed25519)
                .expect("generate Ed25519 host key")
        });

        let canonical_root =
            std::fs::canonicalize(&config.root_dir).unwrap_or_else(|_| config.root_dir.clone());
        let denied_paths: Vec<String> = config
            .denied_paths
            .iter()
            .map(|p| normalize_virtual_path(p))
            .collect();

        let russh_config = build_russh_config(host_key);
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind TestSftpServer listener");
        let addr = listener.local_addr().expect("listener local_addr");

        let server_config = Arc::new(RwLock::new(russh_config));
        let cancel = CancellationToken::new();

        let loop_config = Arc::clone(&server_config);
        let loop_cancel = cancel.clone();

        tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = loop_cancel.cancelled() => break,
                    accepted = listener.accept() => {
                        let Ok((stream, _peer)) = accepted else {
                            break;
                        };
                        let cfg = Arc::clone(&loop_config.read().expect("server config lock"));
                        let handler = TestSshHandler {
                            username: config.username.clone(),
                            password: config.password.clone(),
                            authorized_keys: config.authorized_keys.clone(),
                            allow_none_auth: config.allow_none_auth,
                            canonical_root: canonical_root.clone(),
                            denied_paths: denied_paths.clone(),
                            read_chunk_delay: config.read_chunk_delay,
                            close_delay: config.close_delay,
                            on_file_close_started: config.on_file_close_started.clone(),
                            channels: Arc::new(Mutex::new(HashMap::new())),
                        };
                        let conn_cancel = loop_cancel.clone();
                        let abortable = AbortableStream::new(stream, conn_cancel.clone());
                        tokio::spawn(async move {
                            tokio::select! {
                                _ = conn_cancel.cancelled() => {}
                                _ = russh::server::run_stream(cfg, abortable, handler) => {}
                            }
                        });
                    }
                }
            }
        });

        let handle = TestSftpServerHandle {
            addr,
            server_config,
            cancel,
        };
        (addr, handle)
    }
}

struct AbortableStream {
    inner: tokio::net::TcpStream,
    cancel: CancellationToken,
    cancel_fut: Option<std::pin::Pin<Box<tokio_util::sync::WaitForCancellationFutureOwned>>>,
}

impl AbortableStream {
    fn new(inner: tokio::net::TcpStream, cancel: CancellationToken) -> Self {
        Self {
            inner,
            cancel,
            cancel_fut: None,
        }
    }
}

impl tokio::io::AsyncRead for AbortableStream {
    fn poll_read(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        buf: &mut tokio::io::ReadBuf<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        if self.cancel.is_cancelled() {
            return std::task::Poll::Ready(Err(std::io::Error::new(
                std::io::ErrorKind::ConnectionReset,
                "server dropped",
            )));
        }
        let cancel = self.cancel.clone();
        let cancel_fut = self
            .cancel_fut
            .get_or_insert_with(|| Box::pin(cancel.cancelled_owned()));
        if std::future::Future::poll(cancel_fut.as_mut(), cx).is_ready() {
            return std::task::Poll::Ready(Err(std::io::Error::new(
                std::io::ErrorKind::ConnectionReset,
                "server dropped",
            )));
        }
        std::pin::Pin::new(&mut self.inner).poll_read(cx, buf)
    }
}

impl tokio::io::AsyncWrite for AbortableStream {
    fn poll_write(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        buf: &[u8],
    ) -> std::task::Poll<std::io::Result<usize>> {
        if self.cancel.is_cancelled() {
            return std::task::Poll::Ready(Err(std::io::Error::new(
                std::io::ErrorKind::ConnectionReset,
                "server dropped",
            )));
        }
        std::pin::Pin::new(&mut self.inner).poll_write(cx, buf)
    }

    fn poll_flush(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        std::pin::Pin::new(&mut self.inner).poll_flush(cx)
    }

    fn poll_shutdown(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        std::pin::Pin::new(&mut self.inner).poll_shutdown(cx)
    }
}

struct TestSshHandler {
    username: String,
    password: Option<String>,
    authorized_keys: Vec<PublicKey>,
    allow_none_auth: bool,
    canonical_root: PathBuf,
    denied_paths: Vec<String>,
    read_chunk_delay: Option<Duration>,
    close_delay: Option<Duration>,
    on_file_close_started: Option<Arc<tokio::sync::Notify>>,
    channels: Arc<Mutex<HashMap<ChannelId, Channel<Msg>>>>,
}

impl Handler for TestSshHandler {
    type Error = russh::Error;

    async fn auth_none(&mut self, user: &str) -> Result<Auth, Self::Error> {
        if self.allow_none_auth && user == self.username {
            Ok(Auth::Accept)
        } else {
            Ok(Auth::reject())
        }
    }

    async fn auth_password(&mut self, user: &str, password: &str) -> Result<Auth, Self::Error> {
        if user == self.username && self.password.as_deref() == Some(password) {
            Ok(Auth::Accept)
        } else {
            Ok(Auth::reject())
        }
    }

    async fn auth_publickey(
        &mut self,
        user: &str,
        key: VerifiedPublicKey<'_>,
    ) -> Result<Auth, Self::Error> {
        if user == self.username
            && self
                .authorized_keys
                .iter()
                .any(|allowed| allowed.key_data() == key.public_key.key_data())
        {
            Ok(Auth::Accept)
        } else {
            Ok(Auth::reject())
        }
    }

    async fn channel_open_session(
        &mut self,
        channel: Channel<Msg>,
        reply: ChannelOpenHandle,
        _session: &mut Session,
    ) -> Result<(), Self::Error> {
        self.channels.lock().await.insert(channel.id(), channel);
        reply.accept().await;
        Ok(())
    }

    async fn channel_eof(
        &mut self,
        channel: ChannelId,
        session: &mut Session,
    ) -> Result<(), Self::Error> {
        session.close(channel)?;
        Ok(())
    }

    async fn subsystem_request(
        &mut self,
        channel_id: ChannelId,
        name: &str,
        session: &mut Session,
    ) -> Result<(), Self::Error> {
        if name == "sftp" {
            let maybe_channel = self.channels.lock().await.remove(&channel_id);
            if let Some(channel) = maybe_channel {
                session.channel_success(channel_id)?;
                let sftp = JailSftpHandler::new(
                    self.canonical_root.clone(),
                    self.denied_paths.clone(),
                    self.read_chunk_delay,
                    self.close_delay,
                    self.on_file_close_started.clone(),
                );
                russh_sftp::server::run(channel.into_stream(), sftp).await;
            } else {
                session.channel_failure(channel_id)?;
            }
        } else {
            session.channel_failure(channel_id)?;
        }
        Ok(())
    }
}

struct OpenFileHandle {
    file: Arc<Mutex<tokio::fs::File>>,
    append: bool,
}

struct JailSftpHandler {
    canonical_root: PathBuf,
    denied_paths: Vec<String>,
    read_chunk_delay: Option<Duration>,
    close_delay: Option<Duration>,
    on_file_close_started: Option<Arc<tokio::sync::Notify>>,
    next_handle: AtomicU64,
    open_dirs: HashMap<Vec<u8>, Vec<File>>,
    open_files: HashMap<Vec<u8>, OpenFileHandle>,
}

impl JailSftpHandler {
    fn new(
        canonical_root: PathBuf,
        denied_paths: Vec<String>,
        read_chunk_delay: Option<Duration>,
        close_delay: Option<Duration>,
        on_file_close_started: Option<Arc<tokio::sync::Notify>>,
    ) -> Self {
        Self {
            canonical_root,
            denied_paths,
            read_chunk_delay,
            close_delay,
            on_file_close_started,
            next_handle: AtomicU64::new(1),
            open_dirs: HashMap::new(),
            open_files: HashMap::new(),
        }
    }

    fn alloc_handle(&self, prefix: &str) -> Vec<u8> {
        let id = self.next_handle.fetch_add(1, Ordering::Relaxed);
        format!("{prefix}-{id}").into_bytes()
    }

    fn is_denied(&self, virtual_path: &str) -> bool {
        self.denied_paths.iter().any(|denied| {
            virtual_path == denied
                || (denied == "/" && virtual_path.starts_with('/'))
                || virtual_path.starts_with(&format!("{denied}/"))
        })
    }

    fn resolve_path(
        &self,
        raw: &russh_sftp::protocol::SftpString,
        follow_leaf_symlink: bool,
    ) -> Result<(String, PathBuf), StatusCode> {
        let raw_str = raw.as_str();
        if raw_str.contains('\0') {
            return Err(StatusCode::BadMessage);
        }

        let virtual_path = if raw_str.is_empty() || raw_str == "." {
            "/".to_string()
        } else {
            normalize_virtual_path_checked(raw_str)?
        };

        if self.is_denied(&virtual_path) {
            return Err(StatusCode::PermissionDenied);
        }

        let segments: Vec<&str> = virtual_path.split('/').filter(|s| !s.is_empty()).collect();

        if segments.is_empty() {
            return Ok((virtual_path, self.canonical_root.clone()));
        }

        let mut cur_real = self.canonical_root.clone();
        for seg in &segments[..segments.len() - 1] {
            cur_real.push(seg);
            let meta = std::fs::metadata(&cur_real).map_err(map_io_err)?;
            check_unix_mode_bits(&meta, 0o111)?;
            let canon = std::fs::canonicalize(&cur_real).map_err(map_io_err)?;
            if !canon.starts_with(&self.canonical_root) {
                return Err(StatusCode::PermissionDenied);
            }
            cur_real = canon;
        }

        let leaf = segments[segments.len() - 1];
        let real_path = cur_real.join(leaf);

        if follow_leaf_symlink {
            if let Ok(_lstat_meta) = std::fs::symlink_metadata(&real_path) {
                let canon = std::fs::canonicalize(&real_path).map_err(map_io_err)?;
                if !canon.starts_with(&self.canonical_root) {
                    return Err(StatusCode::PermissionDenied);
                }
                return Ok((virtual_path, canon));
            }
        }

        Ok((virtual_path, real_path))
    }
}

fn normalize_virtual_path(raw: &str) -> String {
    let mut segments: Vec<&str> = Vec::new();
    for part in raw.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                segments.pop();
            }
            other => segments.push(other),
        }
    }
    if segments.is_empty() {
        "/".to_string()
    } else {
        format!("/{}", segments.join("/"))
    }
}

fn normalize_virtual_path_checked(raw: &str) -> Result<String, StatusCode> {
    let mut segments: Vec<&str> = Vec::new();
    for part in raw.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                if segments.pop().is_none() {
                    return Err(StatusCode::PermissionDenied);
                }
            }
            other => segments.push(other),
        }
    }
    if segments.is_empty() {
        Ok("/".to_string())
    } else {
        Ok(format!("/{}", segments.join("/")))
    }
}

fn map_io_err(err: std::io::Error) -> StatusCode {
    match err.kind() {
        std::io::ErrorKind::NotFound => StatusCode::NoSuchFile,
        std::io::ErrorKind::PermissionDenied => StatusCode::PermissionDenied,
        _ => StatusCode::Failure,
    }
}

#[cfg(unix)]
fn check_unix_mode_bits(
    meta: &std::fs::Metadata,
    required_any_mask: u32,
) -> Result<(), StatusCode> {
    use std::os::unix::fs::MetadataExt;
    if (meta.mode() & required_any_mask) == 0 {
        return Err(StatusCode::PermissionDenied);
    }
    Ok(())
}

#[cfg(not(unix))]
fn check_unix_mode_bits(
    _meta: &std::fs::Metadata,
    _required_any_mask: u32,
) -> Result<(), StatusCode> {
    Ok(())
}

fn check_parent_writable(path: &Path) -> Result<(), StatusCode> {
    if let Some(parent) = path.parent() {
        let meta = std::fs::metadata(parent).map_err(map_io_err)?;
        check_unix_mode_bits(&meta, 0o222)?;
    }
    Ok(())
}

fn ok_status(id: u32) -> Status {
    Status {
        id,
        status_code: StatusCode::Ok,
        error_message: String::new(),
        language_tag: "en-US".to_string(),
    }
}

impl SftpHandler for JailSftpHandler {
    type Error = StatusCode;

    fn unimplemented(&self) -> Self::Error {
        StatusCode::OpUnsupported
    }

    async fn init(
        &mut self,
        _version: u32,
        _extensions: HashMap<String, String>,
    ) -> Result<Version, Self::Error> {
        Ok(Version::new())
    }

    async fn realpath(
        &mut self,
        id: u32,
        path: russh_sftp::protocol::SftpString,
    ) -> Result<Name, Self::Error> {
        let raw_str = path.as_str();
        if raw_str.contains('\0') {
            return Err(StatusCode::BadMessage);
        }
        let normalized = if raw_str.is_empty() || raw_str == "." {
            "/".to_string()
        } else {
            normalize_virtual_path(raw_str)
        };
        Ok(Name {
            id,
            files: vec![File::dummy(normalized)],
        })
    }

    async fn opendir(
        &mut self,
        id: u32,
        path: russh_sftp::protocol::SftpString,
    ) -> Result<Handle, Self::Error> {
        let (_vpath, real_path) = self.resolve_path(&path, true)?;
        let dir_meta = tokio::fs::metadata(&real_path).await.map_err(map_io_err)?;
        if !dir_meta.is_dir() {
            return Err(StatusCode::Failure);
        }
        check_unix_mode_bits(&dir_meta, 0o444)?;

        let mut entries = vec![
            File::new(".", FileAttributes::from(&dir_meta)),
            File::new("..", FileAttributes::dummy()),
        ];

        let mut read_dir = tokio::fs::read_dir(&real_path).await.map_err(map_io_err)?;
        while let Some(entry) = read_dir.next_entry().await.map_err(map_io_err)? {
            let lstat_meta = tokio::fs::symlink_metadata(entry.path())
                .await
                .map_err(map_io_err)?;
            let name = entry.file_name().to_string_lossy().into_owned();
            entries.push(File::new(name, FileAttributes::from(&lstat_meta)));
        }

        let handle_bytes = self.alloc_handle("dir");
        self.open_dirs.insert(handle_bytes.clone(), entries);
        Ok(Handle {
            id,
            handle: handle_bytes.into(),
        })
    }

    async fn readdir(
        &mut self,
        id: u32,
        handle: russh_sftp::protocol::SftpHandle,
    ) -> Result<Name, Self::Error> {
        let entries = self
            .open_dirs
            .get_mut(handle.as_bytes())
            .ok_or(StatusCode::Failure)?;
        if entries.is_empty() {
            return Err(StatusCode::Eof);
        }
        let batch_len = entries.len().min(64);
        let files: Vec<File> = entries.drain(..batch_len).collect();
        Ok(Name { id, files })
    }

    async fn close(
        &mut self,
        id: u32,
        handle: russh_sftp::protocol::SftpHandle,
    ) -> Result<Status, Self::Error> {
        let key = handle.as_bytes();
        if self.open_dirs.remove(key).is_some() {
            return Ok(ok_status(id));
        }
        if let Some(open_file) = self.open_files.remove(key) {
            if let Some(notify) = &self.on_file_close_started {
                notify.notify_one();
            }
            if let Some(delay) = self.close_delay {
                tokio::time::sleep(delay).await;
            }
            let mut file = open_file.file.lock().await;
            let _ = file.flush().await;
            return Ok(ok_status(id));
        }
        Err(StatusCode::Failure)
    }

    async fn stat(
        &mut self,
        id: u32,
        path: russh_sftp::protocol::SftpString,
    ) -> Result<Attrs, Self::Error> {
        let (_vpath, real_path) = self.resolve_path(&path, true)?;
        let meta = tokio::fs::metadata(&real_path).await.map_err(map_io_err)?;
        Ok(Attrs {
            id,
            attrs: FileAttributes::from(&meta),
        })
    }

    async fn lstat(
        &mut self,
        id: u32,
        path: russh_sftp::protocol::SftpString,
    ) -> Result<Attrs, Self::Error> {
        let (_vpath, real_path) = self.resolve_path(&path, false)?;
        let meta = tokio::fs::symlink_metadata(&real_path)
            .await
            .map_err(map_io_err)?;
        Ok(Attrs {
            id,
            attrs: FileAttributes::from(&meta),
        })
    }

    async fn fstat(
        &mut self,
        id: u32,
        handle: russh_sftp::protocol::SftpHandle,
    ) -> Result<Attrs, Self::Error> {
        let open_file = self
            .open_files
            .get(handle.as_bytes())
            .ok_or(StatusCode::Failure)?;
        let file = open_file.file.lock().await;
        let meta = file.metadata().await.map_err(map_io_err)?;
        Ok(Attrs {
            id,
            attrs: FileAttributes::from(&meta),
        })
    }

    async fn mkdir(
        &mut self,
        id: u32,
        path: russh_sftp::protocol::SftpString,
        attrs: FileAttributes,
    ) -> Result<Status, Self::Error> {
        let (vpath, real_path) = self.resolve_path(&path, false)?;
        if vpath == "/" {
            return Err(StatusCode::Failure);
        }
        check_parent_writable(&real_path)?;
        tokio::fs::create_dir(&real_path)
            .await
            .map_err(map_io_err)?;
        if let Some(perms) = attrs.permissions {
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let _ = tokio::fs::set_permissions(
                    &real_path,
                    std::fs::Permissions::from_mode(perms & 0o7777),
                )
                .await;
            }
            #[cfg(not(unix))]
            let _ = perms;
        }
        Ok(ok_status(id))
    }

    async fn rmdir(
        &mut self,
        id: u32,
        path: russh_sftp::protocol::SftpString,
    ) -> Result<Status, Self::Error> {
        let (vpath, real_path) = self.resolve_path(&path, false)?;
        if vpath == "/" {
            return Err(StatusCode::PermissionDenied);
        }
        check_parent_writable(&real_path)?;
        tokio::fs::remove_dir(&real_path)
            .await
            .map_err(map_io_err)?;
        Ok(ok_status(id))
    }

    async fn remove(
        &mut self,
        id: u32,
        filename: russh_sftp::protocol::SftpString,
    ) -> Result<Status, Self::Error> {
        let (vpath, real_path) = self.resolve_path(&filename, false)?;
        if vpath == "/" {
            return Err(StatusCode::PermissionDenied);
        }
        check_parent_writable(&real_path)?;
        tokio::fs::remove_file(&real_path)
            .await
            .map_err(map_io_err)?;
        Ok(ok_status(id))
    }

    async fn rename(
        &mut self,
        id: u32,
        oldpath: russh_sftp::protocol::SftpString,
        newpath: russh_sftp::protocol::SftpString,
    ) -> Result<Status, Self::Error> {
        let (old_v, old_real) = self.resolve_path(&oldpath, false)?;
        let (new_v, new_real) = self.resolve_path(&newpath, false)?;
        if old_v == "/" || new_v == "/" {
            return Err(StatusCode::PermissionDenied);
        }
        check_parent_writable(&old_real)?;
        check_parent_writable(&new_real)?;
        tokio::fs::rename(&old_real, &new_real)
            .await
            .map_err(map_io_err)?;
        Ok(ok_status(id))
    }

    async fn setstat(
        &mut self,
        id: u32,
        path: russh_sftp::protocol::SftpString,
        attrs: FileAttributes,
    ) -> Result<Status, Self::Error> {
        let (_vpath, real_path) = self.resolve_path(&path, true)?;
        if let Some(perms) = attrs.permissions {
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                tokio::fs::set_permissions(
                    &real_path,
                    std::fs::Permissions::from_mode(perms & 0o7777),
                )
                .await
                .map_err(map_io_err)?;
            }
            #[cfg(not(unix))]
            {
                let mut current = tokio::fs::metadata(&real_path)
                    .await
                    .map_err(map_io_err)?
                    .permissions();
                current.set_readonly((perms & 0o222) == 0);
                tokio::fs::set_permissions(&real_path, current)
                    .await
                    .map_err(map_io_err)?;
            }
        }
        Ok(ok_status(id))
    }

    async fn open(
        &mut self,
        id: u32,
        filename: russh_sftp::protocol::SftpString,
        pflags: OpenFlags,
        attrs: FileAttributes,
    ) -> Result<Handle, Self::Error> {
        let (vpath, real_path) = self.resolve_path(&filename, true)?;
        if vpath == "/" {
            return Err(StatusCode::Failure);
        }

        if let Ok(existing_meta) = tokio::fs::metadata(&real_path).await {
            if pflags.contains(OpenFlags::READ) {
                check_unix_mode_bits(&existing_meta, 0o444)?;
            }
            if pflags.intersects(OpenFlags::WRITE | OpenFlags::APPEND | OpenFlags::TRUNCATE) {
                check_unix_mode_bits(&existing_meta, 0o222)?;
            }
        } else if pflags.contains(OpenFlags::CREATE) {
            check_parent_writable(&real_path)?;
        }

        let mut opts = tokio::fs::OpenOptions::from(std::fs::OpenOptions::from(pflags));
        if !pflags.intersects(OpenFlags::READ | OpenFlags::WRITE | OpenFlags::APPEND) {
            opts.read(true);
        }

        let file = opts.open(&real_path).await.map_err(map_io_err)?;
        if pflags.contains(OpenFlags::CREATE) {
            if let Some(perms) = attrs.permissions {
                #[cfg(unix)]
                {
                    use std::os::unix::fs::PermissionsExt;
                    let _ = tokio::fs::set_permissions(
                        &real_path,
                        std::fs::Permissions::from_mode(perms & 0o7777),
                    )
                    .await;
                }
                #[cfg(not(unix))]
                let _ = perms;
            }
        }

        let handle_bytes = self.alloc_handle("file");
        self.open_files.insert(
            handle_bytes.clone(),
            OpenFileHandle {
                file: Arc::new(Mutex::new(file)),
                append: pflags.contains(OpenFlags::APPEND),
            },
        );
        Ok(Handle {
            id,
            handle: handle_bytes.into(),
        })
    }

    async fn read(
        &mut self,
        id: u32,
        handle: russh_sftp::protocol::SftpHandle,
        offset: u64,
        len: u32,
    ) -> Result<Data, Self::Error> {
        let open_file = self
            .open_files
            .get(handle.as_bytes())
            .ok_or(StatusCode::Failure)?;
        let file_arc = Arc::clone(&open_file.file);
        let delay = self.read_chunk_delay;

        if let Some(d) = delay {
            tokio::time::sleep(d).await;
        }

        let read_len = len.min(262_144) as usize;
        let mut buf = vec![0u8; read_len];
        let n = {
            let mut file = file_arc.lock().await;
            file.seek(SeekFrom::Start(offset))
                .await
                .map_err(map_io_err)?;
            file.read(&mut buf).await.map_err(map_io_err)?
        };
        if n == 0 && read_len > 0 {
            return Err(StatusCode::Eof);
        }
        buf.truncate(n);
        Ok(Data { id, data: buf })
    }

    async fn write(
        &mut self,
        id: u32,
        handle: russh_sftp::protocol::SftpHandle,
        offset: u64,
        data: Vec<u8>,
    ) -> Result<Status, Self::Error> {
        let open_file = self
            .open_files
            .get(handle.as_bytes())
            .ok_or(StatusCode::Failure)?;
        let file_arc = Arc::clone(&open_file.file);
        let append = open_file.append;

        {
            let mut file = file_arc.lock().await;
            if !append {
                file.seek(SeekFrom::Start(offset))
                    .await
                    .map_err(map_io_err)?;
            }
            file.write_all(&data).await.map_err(map_io_err)?;
        }
        Ok(ok_status(id))
    }

    async fn readlink(
        &mut self,
        id: u32,
        path: russh_sftp::protocol::SftpString,
    ) -> Result<Name, Self::Error> {
        let (_vpath, real_path) = self.resolve_path(&path, false)?;
        let target = tokio::fs::read_link(&real_path).await.map_err(map_io_err)?;
        let target_str = target.to_string_lossy().into_owned();
        Ok(Name {
            id,
            files: vec![File::dummy(target_str)],
        })
    }

    async fn symlink(
        &mut self,
        id: u32,
        linkpath: russh_sftp::protocol::SftpString,
        targetpath: russh_sftp::protocol::SftpString,
    ) -> Result<Status, Self::Error> {
        #[cfg(unix)]
        {
            let (vpath, real_link) = self.resolve_path(&linkpath, false)?;
            if vpath == "/" {
                return Err(StatusCode::Failure);
            }
            check_parent_writable(&real_link)?;
            let target = targetpath.as_str();
            tokio::fs::symlink(target, &real_link)
                .await
                .map_err(map_io_err)?;
            Ok(ok_status(id))
        }
        #[cfg(not(unix))]
        {
            let _ = (id, linkpath, targetpath);
            Err(StatusCode::OpUnsupported)
        }
    }
}
