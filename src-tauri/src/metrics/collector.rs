//! Live system metrics collectors: local (`sysinfo`), SSH `exec` (`/proc`), and HTTP exporters.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use sysinfo::{Disks, MemoryRefreshKind, System};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use uuid::Uuid;

use crate::error::SolariusError;
use crate::metrics::{
    parse_proc_snapshot, parse_prometheus_metrics, CpuSample, MetricsSource, SystemMetrics,
};
use crate::ssh::session::SshSessionManager;

/// Remote command printing `/proc/stat`, `/proc/meminfo`, and root filesystem usage.
/// Exits non-zero (and prints nothing useful) when `/proc` is unavailable.
const PROC_COMMAND: &str = "cat /proc/stat /proc/meminfo && df -kP /";
/// Maximum stdout bytes accepted from the SSH `exec` poll.
const MAX_EXEC_BYTES: usize = 256 * 1024;
/// Wall-clock bound for the SSH `exec` poll.
const EXEC_TIMEOUT: Duration = Duration::from_secs(5);
/// Maximum exporter response (headers + body) accepted.
const MAX_HTTP_BYTES: usize = 4 * 1024 * 1024;
/// Maximum size of the HTTP response header block.
const MAX_HTTP_HEADER_BYTES: usize = 16 * 1024;
/// Wall-clock bound for an entire exporter fetch (connect + request + response).
const HTTP_TIMEOUT: Duration = Duration::from_secs(5);
/// Upper bound on tracked per-session CPU samples (defense against unbounded growth).
const MAX_TRACKED_SESSIONS: usize = 1024;

struct LocalState {
    sys: System,
    disks: Disks,
}

/// Stateful metrics collector (retains previous CPU samples between polls).
pub struct MetricsCollector {
    local: Arc<Mutex<LocalState>>,
    cpu_prev: Mutex<HashMap<Uuid, CpuSample>>,
}

impl Default for MetricsCollector {
    fn default() -> Self {
        Self::new()
    }
}

impl std::fmt::Debug for MetricsCollector {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("MetricsCollector").finish_non_exhaustive()
    }
}

/// Parsed `http://host[:port][/path]` exporter URL.
#[derive(Debug, Clone, PartialEq, Eq)]
struct ExporterUrl {
    host: String,
    port: u16,
    path: String,
}

impl ExporterUrl {
    fn parse(raw: &str) -> Result<Self, SolariusError> {
        let bad = |msg: &str| SolariusError::InvalidInput(format!("invalid metrics_url: {msg}"));
        let raw = raw.trim();
        let rest = raw
            .get(..7)
            .filter(|p| p.eq_ignore_ascii_case("http://"))
            .and_then(|_| raw.get(7..))
            .ok_or_else(|| bad("only http:// URLs are supported"))?;
        if rest.chars().any(|c| c.is_control() || c.is_whitespace()) {
            return Err(bad("contains whitespace or control characters"));
        }
        let (authority, path) = match rest.find('/') {
            Some(i) => (&rest[..i], &rest[i..]),
            None => (rest, "/metrics"),
        };
        if authority.is_empty() || authority.contains('@') {
            return Err(bad("missing host or contains userinfo"));
        }
        let (host, port) = if let Some(stripped) = authority.strip_prefix('[') {
            let end = stripped
                .find(']')
                .ok_or_else(|| bad("unterminated IPv6 host"))?;
            let host = &stripped[..end];
            let tail = &stripped[end + 1..];
            let port = match tail {
                "" => 80,
                t => t
                    .strip_prefix(':')
                    .and_then(|p| p.parse::<u16>().ok())
                    .ok_or_else(|| bad("invalid port"))?,
            };
            (host.to_string(), port)
        } else {
            match authority.rsplit_once(':') {
                Some((h, p)) => (
                    h.to_string(),
                    p.parse::<u16>().map_err(|_| bad("invalid port"))?,
                ),
                None => (authority.to_string(), 80),
            }
        };
        if host.is_empty() || port == 0 {
            return Err(bad("missing host or zero port"));
        }
        if host.contains(['/', '?', '#', '\\']) || path.contains(['#']) {
            return Err(bad("unsupported characters"));
        }
        Ok(Self {
            host,
            port,
            path: path.to_string(),
        })
    }

    fn is_loopback(&self) -> bool {
        let h = self.host.to_ascii_lowercase();
        if h == "localhost" {
            return true;
        }
        h.parse::<std::net::IpAddr>()
            .map(|ip| ip.is_loopback())
            .unwrap_or(false)
    }

    fn host_header(&self) -> String {
        if self.host.contains(':') {
            format!("[{}]:{}", self.host, self.port)
        } else {
            format!("{}:{}", self.host, self.port)
        }
    }
}

impl MetricsCollector {
    /// Creates a collector with empty CPU history.
    pub fn new() -> Self {
        let mut sys = System::new();
        sys.refresh_cpu_usage();
        Self {
            local: Arc::new(Mutex::new(LocalState {
                sys,
                disks: Disks::new_with_refreshed_list(),
            })),
            cpu_prev: Mutex::new(HashMap::new()),
        }
    }

    /// Number of sessions with retained CPU samples (for tests and diagnostics).
    pub fn tracked_sessions(&self) -> usize {
        self.cpu_prev
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .len()
    }

    /// Drops retained CPU samples for `session_id` (SSH disconnect).
    pub fn clear_session(&self, session_id: Uuid) {
        self.cpu_prev
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .remove(&session_id);
    }

    #[cfg(test)]
    pub(crate) fn insert_sample_for_test(&self, session_id: Uuid, sample: CpuSample) {
        self.cpu_prev
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .insert(session_id, sample);
    }

    /// Drops all retained CPU samples (vault lock).
    pub fn clear_all(&self) {
        self.cpu_prev
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clear();
    }

    /// Collects CPU, RAM, swap, and root-disk metrics for the local machine.
    pub async fn poll_local(&self) -> Result<SystemMetrics, SolariusError> {
        let local = Arc::clone(&self.local);
        tokio::task::spawn_blocking(move || {
            let mut st = local.lock().unwrap_or_else(|p| p.into_inner());
            st.sys.refresh_cpu_usage();
            st.sys
                .refresh_memory_specifics(MemoryRefreshKind::everything());
            st.disks.refresh(true);
            let disk = st
                .disks
                .list()
                .iter()
                .find(|d| d.mount_point() == std::path::Path::new("/"))
                .or_else(|| st.disks.list().iter().max_by_key(|d| d.total_space()))
                .map(|d| {
                    (
                        d.total_space(),
                        d.total_space().saturating_sub(d.available_space()),
                    )
                })
                .unwrap_or((0, 0));
            SystemMetrics {
                available: true,
                source: MetricsSource::Local,
                cpu_percent: {
                    let v = st.sys.global_cpu_usage();
                    if v.is_finite() {
                        v.clamp(0.0, 100.0)
                    } else {
                        0.0
                    }
                },
                cpu_cores: u32::try_from(st.sys.cpus().len())
                    .unwrap_or(u32::MAX)
                    .max(1),
                ram_used_bytes: st.sys.used_memory(),
                ram_total_bytes: st.sys.total_memory(),
                swap_used_bytes: st.sys.used_swap(),
                swap_total_bytes: st.sys.total_swap(),
                disk_used_bytes: disk.1,
                disk_total_bytes: disk.0,
                reason: None,
            }
        })
        .await
        .map_err(|e| SolariusError::Internal(format!("local metrics task failed: {e}")))
    }

    /// Collects metrics for an SSH session, via an HTTP exporter (when `metrics_url` is set) or
    /// `/proc` over a separate `exec` channel. Unavailable data yields `Ok` with
    /// `available: false`; only invalid input or a missing session yield `Err`.
    pub async fn poll_ssh(
        &self,
        ssh: &Arc<SshSessionManager>,
        session_id: Uuid,
        metrics_url: Option<&str>,
    ) -> Result<SystemMetrics, SolariusError> {
        let url = match metrics_url.map(str::trim).filter(|u| !u.is_empty()) {
            Some(u) => Some(ExporterUrl::parse(u)?),
            None => None,
        };
        if !ssh.has_session(session_id).await {
            return Err(SolariusError::SessionNotFound(session_id));
        }
        let (default_source, fetched) = match &url {
            Some(url) => (
                MetricsSource::NodeExporter,
                fetch_exporter(ssh, session_id, url).await,
            ),
            None => (MetricsSource::SshProc, fetch_proc(ssh, session_id).await),
        };
        let raw = match fetched {
            Ok(raw) => raw,
            Err(SolariusError::SessionNotFound(id)) => {
                return Err(SolariusError::SessionNotFound(id))
            }
            Err(err) => return Ok(SystemMetrics::unavailable(default_source, err.to_string())),
        };
        let prev = self
            .cpu_prev
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .get(&session_id)
            .copied();
        let parsed = if url.is_some() {
            parse_prometheus_metrics(&raw, prev.as_ref())
        } else {
            parse_proc_snapshot(&raw, prev.as_ref())
        };
        match parsed {
            Ok((metrics, sample)) => {
                // Do not resurrect state for a session that closed while we were polling.
                if ssh.has_session(session_id).await {
                    let mut map = self.cpu_prev.lock().unwrap_or_else(|p| p.into_inner());
                    if map.len() < MAX_TRACKED_SESSIONS || map.contains_key(&session_id) {
                        map.insert(session_id, sample);
                    }
                }
                Ok(metrics)
            }
            Err(err) => Ok(SystemMetrics::unavailable(default_source, err.to_string())),
        }
    }
}

async fn fetch_proc(ssh: &SshSessionManager, session_id: Uuid) -> Result<String, SolariusError> {
    let out = ssh
        .exec_command(session_id, PROC_COMMAND, MAX_EXEC_BYTES, EXEC_TIMEOUT)
        .await?;
    match out.exit_status {
        Some(0) if !out.truncated => Ok(String::from_utf8_lossy(&out.stdout).into_owned()),
        Some(0) => Err(SolariusError::InvalidInput(
            "remote /proc output exceeded size limit".to_string(),
        )),
        Some(code) => Err(SolariusError::InvalidInput(format!(
            "remote host does not expose /proc metrics (exit status {code})"
        ))),
        None => Err(SolariusError::InvalidInput(
            "remote command did not report an exit status".to_string(),
        )),
    }
}

async fn fetch_exporter(
    ssh: &SshSessionManager,
    session_id: Uuid,
    url: &ExporterUrl,
) -> Result<String, SolariusError> {
    let fut = async {
        if url.is_loopback() {
            let stream = ssh
                .open_direct_tcpip(session_id, &url.host, url.port)
                .await?;
            http_get(stream, url).await
        } else {
            let stream = tokio::net::TcpStream::connect((url.host.as_str(), url.port))
                .await
                .map_err(|e| SolariusError::Io(format!("exporter connect failed: {e}")))?;
            http_get(stream, url).await
        }
    };
    tokio::time::timeout(HTTP_TIMEOUT, fut)
        .await
        .map_err(|_| SolariusError::Io("exporter request timed out".to_string()))?
}

/// Minimal bounded HTTP/1.0 GET returning the response body as text.
async fn http_get<S>(mut stream: S, url: &ExporterUrl) -> Result<String, SolariusError>
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    let req = format!(
        "GET {} HTTP/1.0\r\nHost: {}\r\nAccept: text/plain\r\nConnection: close\r\nUser-Agent: solarius\r\n\r\n",
        url.path,
        url.host_header()
    );
    stream
        .write_all(req.as_bytes())
        .await
        .map_err(|e| SolariusError::Io(format!("exporter write failed: {e}")))?;

    let mut buf: Vec<u8> = Vec::new();
    let mut chunk = [0u8; 8192];
    loop {
        let n = stream
            .read(&mut chunk)
            .await
            .map_err(|e| SolariusError::Io(format!("exporter read failed: {e}")))?;
        if n == 0 {
            break;
        }
        if buf.len() + n > MAX_HTTP_BYTES {
            return Err(SolariusError::Io(
                "exporter response exceeded size limit".to_string(),
            ));
        }
        buf.extend_from_slice(&chunk[..n]);
        if buf.len() > MAX_HTTP_HEADER_BYTES && !buf.windows(4).any(|w| w == b"\r\n\r\n") {
            return Err(SolariusError::Io("exporter header too large".to_string()));
        }
    }
    let sep = buf
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .ok_or_else(|| SolariusError::Io("malformed exporter response".to_string()))?;
    let head = String::from_utf8_lossy(&buf[..sep]);
    let status_line = head.lines().next().unwrap_or_default();
    let status_ok = status_line
        .split_whitespace()
        .nth(1)
        .is_some_and(|code| code == "200");
    if !status_ok {
        return Err(SolariusError::Io(format!(
            "exporter returned `{}`",
            status_line.chars().take(80).collect::<String>()
        )));
    }
    if head.lines().any(|l| {
        l.to_ascii_lowercase().starts_with("transfer-encoding:")
            && l.to_ascii_lowercase().contains("chunked")
    }) {
        return decode_chunked(&buf[sep + 4..]);
    }
    Ok(String::from_utf8_lossy(&buf[sep + 4..]).into_owned())
}

/// Decodes an HTTP chunked body (servers may chunk even for HTTP/1.0 requests).
fn decode_chunked(mut data: &[u8]) -> Result<String, SolariusError> {
    let bad = || SolariusError::Io("malformed chunked exporter body".to_string());
    let mut out = Vec::new();
    loop {
        let eol = data.windows(2).position(|w| w == b"\r\n").ok_or_else(bad)?;
        let size_str = std::str::from_utf8(&data[..eol]).map_err(|_| bad())?;
        let size_str = size_str.split(';').next().unwrap_or_default().trim();
        let size = usize::from_str_radix(size_str, 16).map_err(|_| bad())?;
        data = &data[eol + 2..];
        if size == 0 {
            break;
        }
        let end = size.checked_add(2).ok_or_else(bad)?;
        if data.len() < end || &data[size..end] != b"\r\n" {
            return Err(bad());
        }
        out.extend_from_slice(&data[..size]);
        data = &data[end..];
    }
    Ok(String::from_utf8_lossy(&out).into_owned())
}

#[cfg(test)]
mod tests {
    use std::sync::Mutex;
    use std::time::Duration;

    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;
    use tokio::sync::mpsc;

    use super::*;
    use crate::security_key::mock::MockSecurityKeyProvider;
    use crate::ssh::session::TerminalEventSink;
    use crate::ssh::test_server::{TestServerConfig, TestServerHandle, TestSshServer};
    use crate::ssh::{SessionState, TerminalEvent};
    use crate::vault::manager::VaultManager;
    use crate::vault::models::{HostAuthMethod, HostEntry};

    const PROC_OUT: &str = "cpu  100 0 50 850 0 0 0 0 0 0\ncpu0 50 0 25 425 0 0 0 0 0 0\ncpu1 50 0 25 425 0 0 0 0 0 0\nMemTotal:       4096000 kB\nMemAvailable:   1024000 kB\nSwapTotal:      1000 kB\nSwapFree:       1000 kB\nFilesystem     1024-blocks      Used Available Capacity Mounted on\n/dev/sda1        1000000    400000    600000      40% /\n";

    const EXPORTER_BODY: &str = "node_cpu_seconds_total{cpu=\"0\",mode=\"idle\"} 450.0\nnode_cpu_seconds_total{cpu=\"0\",mode=\"user\"} 50.0\nnode_memory_MemTotal_bytes 2000\nnode_memory_MemAvailable_bytes 500\nnode_filesystem_size_bytes{device=\"/dev/sda1\",fstype=\"ext4\",mountpoint=\"/\"} 10000\nnode_filesystem_avail_bytes{device=\"/dev/sda1\",fstype=\"ext4\",mountpoint=\"/\"} 4000\n";

    struct Fixture {
        _dir: tempfile::TempDir,
        _server: TestServerHandle,
        manager: Arc<SshSessionManager>,
        session_id: Uuid,
        rx: mpsc::UnboundedReceiver<TerminalEvent>,
    }

    async fn connect_fixture(exec_stdout: Option<&str>) -> Fixture {
        connect_fixture_seq(vec![exec_stdout.map(str::to_string)]).await
    }

    async fn connect_fixture_seq(responses: Vec<Option<String>>) -> Fixture {
        let (addr, server) =
            TestSshServer::spawn_with_exec_sequence(TestServerConfig::default(), responses).await;
        let dir = tempfile::tempdir().expect("tempdir");
        let sk = Arc::new(MockSecurityKeyProvider::with_default_device("Mock"));
        let vault = Arc::new(VaultManager::new(dir.path().join("vault.solarius"), sk));
        vault
            .create("test-master-password")
            .await
            .expect("create vault");
        let host_id = Uuid::new_v4();
        vault
            .upsert_host(HostEntry {
                id: host_id,
                group_id: None,
                label: "Test Host".to_string(),
                hostname: addr.ip().to_string(),
                port: addr.port(),
                username: "testuser".to_string(),
                auth: HostAuthMethod::Password {
                    password: "testpass".to_string(),
                },
                notes: String::new(),
                tags: Vec::new(),
                metrics_url: None,
            })
            .await
            .expect("upsert host");
        let manager = Arc::new(SshSessionManager::new(vault));
        let (tx, mut rx) = mpsc::unbounded_channel();
        let connect_mgr = Arc::clone(&manager);
        let connect_task = tokio::spawn(async move {
            connect_mgr
                .connect(host_id, 80, 24, TerminalEventSink::Mpsc(tx))
                .await
        });
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        loop {
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            match tokio::time::timeout(remaining, rx.recv())
                .await
                .expect("timed out connecting")
                .expect("event channel closed")
            {
                TerminalEvent::HostKeyPrompt { request_id, .. } => {
                    manager.accept_host_key(request_id, true).expect("accept");
                }
                TerminalEvent::StateChanged(SessionState::Connected) => break,
                TerminalEvent::StateChanged(SessionState::Disconnected { reason }) => {
                    panic!("disconnected while connecting: {reason}")
                }
                _ => {}
            }
        }
        let session_id = connect_task.await.expect("join").expect("connect ok");
        Fixture {
            _dir: dir,
            _server: server,
            manager,
            session_id,
            rx,
        }
    }

    async fn serve_http_once(body: &'static str) -> (u16, Arc<Mutex<Vec<String>>>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let requests = Arc::new(Mutex::new(Vec::new()));
        let captured = Arc::clone(&requests);
        tokio::spawn(async move {
            while let Ok((mut s, _)) = listener.accept().await {
                let mut buf = [0u8; 1024];
                let n = s.read(&mut buf).await.unwrap_or(0);
                captured
                    .lock()
                    .unwrap()
                    .push(String::from_utf8_lossy(&buf[..n]).into_owned());
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = s.write_all(resp.as_bytes()).await;
                let _ = s.shutdown().await;
            }
        });
        (port, requests)
    }

    #[tokio::test]
    async fn poll_local_reports_cores_ram_and_disk() {
        let c = MetricsCollector::new();
        let m = c.poll_local().await.unwrap();
        assert!(m.available, "{m:?}");
        assert_eq!(m.source, MetricsSource::Local);
        assert!(m.cpu_cores >= 1);
        assert!(m.ram_total_bytes > 0);
        assert!(m.disk_total_bytes > 0);
        assert!(m.cpu_percent >= 0.0 && m.cpu_percent <= 100.0);
    }

    #[tokio::test]
    async fn poll_ssh_uses_exec_channel_and_keeps_pty_alive() {
        let mut fx = connect_fixture(Some(PROC_OUT)).await;
        let c = MetricsCollector::new();
        let m = c.poll_ssh(&fx.manager, fx.session_id, None).await.unwrap();
        assert!(m.available, "{m:?}");
        assert_eq!(m.source, MetricsSource::SshProc);
        assert_eq!(m.cpu_cores, 2);
        assert_eq!(m.ram_total_bytes, 4_096_000 * 1024);
        assert_eq!(m.disk_total_bytes, 1_000_000 * 1024);

        // PTY channel still echoes after the exec poll.
        while fx.rx.try_recv().is_ok() {}
        fx.manager
            .send_input(fx.session_id, b"ping\n".to_vec())
            .await
            .unwrap();
        let echoed = tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                match fx.rx.recv().await.expect("event") {
                    TerminalEvent::Data(d) if d.starts_with(b"ping") => return,
                    TerminalEvent::StateChanged(SessionState::Disconnected { reason }) => {
                        panic!("session dropped: {reason}")
                    }
                    _ => {}
                }
            }
        })
        .await;
        assert!(echoed.is_ok());
        // A second poll on the same session still works.
        let m2 = c.poll_ssh(&fx.manager, fx.session_id, None).await.unwrap();
        assert!(m2.available);
    }

    #[tokio::test]
    async fn poll_ssh_without_proc_is_unavailable_and_session_survives() {
        let fx = connect_fixture(None).await;
        let c = MetricsCollector::new();
        let m = c.poll_ssh(&fx.manager, fx.session_id, None).await.unwrap();
        assert!(!m.available);
        assert_eq!(m.source, MetricsSource::SshProc);
        assert!(m.reason.is_some());
        assert!(fx.manager.has_session(fx.session_id).await);
    }

    #[tokio::test]
    async fn poll_ssh_node_exporter_via_loopback_tunnel() {
        let fx = connect_fixture(None).await;
        let (port, requests) = serve_http_once(EXPORTER_BODY).await;
        let c = MetricsCollector::new();
        let url = format!("http://127.0.0.1:{port}/metrics");
        let m = c
            .poll_ssh(&fx.manager, fx.session_id, Some(&url))
            .await
            .unwrap();
        assert!(m.available, "{m:?}");
        assert_eq!(m.source, MetricsSource::NodeExporter);
        assert_eq!(m.ram_total_bytes, 2000);
        assert_eq!(m.ram_used_bytes, 1500);
        assert_eq!(m.disk_total_bytes, 10000);
        assert_eq!(m.disk_used_bytes, 6000);
        // Path defaults to /metrics.
        let url2 = format!("http://localhost:{port}");
        let m2 = c
            .poll_ssh(&fx.manager, fx.session_id, Some(&url2))
            .await
            .unwrap();
        assert!(m2.available, "{m2:?}");
        // Both polls went through the SSH direct-tcpip tunnel with the default/explicit path.
        assert_eq!(fx._server.direct_tcpip_opens(), 2);
        let reqs = requests.lock().unwrap().clone();
        assert_eq!(reqs.len(), 2);
        assert!(
            reqs[0].starts_with("GET /metrics HTTP/1.0\r\n"),
            "{}",
            reqs[0]
        );
        assert!(
            reqs[1].starts_with("GET /metrics HTTP/1.0\r\n"),
            "{}",
            reqs[1]
        );
        assert!(reqs[0].contains(&format!("Host: 127.0.0.1:{port}\r\n")));
    }

    #[tokio::test]
    async fn poll_ssh_computes_cpu_delta_across_polls() {
        let s1 = PROC_OUT.to_string();
        let s2 = PROC_OUT.replace("cpu  100 0 50 850 0", "cpu  175 0 75 950 0");
        let fx = connect_fixture_seq(vec![Some(s1), Some(s2)]).await;
        let c = MetricsCollector::new();
        let m1 = c.poll_ssh(&fx.manager, fx.session_id, None).await.unwrap();
        assert_eq!(m1.cpu_percent, 0.0);
        let m2 = c.poll_ssh(&fx.manager, fx.session_id, None).await.unwrap();
        assert!((m2.cpu_percent - 50.0).abs() < 0.01, "{m2:?}");
    }

    #[test]
    fn exporter_url_parse_cases() {
        let u = ExporterUrl::parse("http://10.0.0.5:9100").unwrap();
        assert_eq!(
            (u.host.as_str(), u.port, u.path.as_str()),
            ("10.0.0.5", 9100, "/metrics")
        );
        let u = ExporterUrl::parse("HTTP://Host/custom?x=1").unwrap();
        assert_eq!(
            (u.host.as_str(), u.port, u.path.as_str()),
            ("Host", 80, "/custom?x=1")
        );
        let u = ExporterUrl::parse("http://host:9100/").unwrap();
        assert_eq!(u.path, "/");
        let u = ExporterUrl::parse("http://[::1]:9182/metrics").unwrap();
        assert_eq!((u.host.as_str(), u.port), ("::1", 9182));
        assert!(u.is_loopback());
        assert!(ExporterUrl::parse("http://localhost")
            .unwrap()
            .is_loopback());
        assert!(!ExporterUrl::parse("http://example.com")
            .unwrap()
            .is_loopback());
        for bad in [
            "http🦀://x",
            "🦀🦀🦀🦀",
            "http:/",
            "https://x/metrics",
            "ftp://x",
            "",
            "http://",
            "http://:9100",
            "http://h:0",
            "http://h:99999",
            "http://u@h",
            "http://h/a b",
        ] {
            assert!(
                matches!(ExporterUrl::parse(bad), Err(SolariusError::InvalidInput(_))),
                "{bad}"
            );
        }
    }

    #[test]
    fn decode_chunked_valid_overflow_and_malformed() {
        assert_eq!(
            decode_chunked(b"5\r\nhello\r\n6;ext=1\r\n world\r\n0\r\n\r\n").unwrap(),
            "hello world"
        );
        for bad in [
            &b"ffffffffffffffff\r\nabc\r\n"[..],
            b"fffffffffffffffe\r\nabc\r\n",
            b"zz\r\nabc\r\n",
            b"5\r\nhel",
            b"3\r\nabcXX0\r\n\r\n",
            b"5",
            b"",
        ] {
            assert!(decode_chunked(bad).is_err(), "{bad:?}");
        }
    }

    #[tokio::test]
    async fn poll_ssh_unreachable_exporter_is_unavailable() {
        let fx = connect_fixture(Some(PROC_OUT)).await;
        let dead = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = dead.local_addr().unwrap().port();
        drop(dead);
        let c = MetricsCollector::new();
        let url = format!("http://127.0.0.1:{port}/metrics");
        let m = c
            .poll_ssh(&fx.manager, fx.session_id, Some(&url))
            .await
            .unwrap();
        assert!(!m.available);
        assert!(fx.manager.has_session(fx.session_id).await);
    }

    #[tokio::test]
    async fn poll_ssh_rejects_invalid_urls_and_unknown_session() {
        let fx = connect_fixture(Some(PROC_OUT)).await;
        let c = MetricsCollector::new();
        for bad in [
            "https://127.0.0.1:9100/metrics",
            "ftp://x/metrics",
            "http://",
            "http://host:notaport/metrics",
            "127.0.0.1:9100",
            "http://user@host/metrics",
        ] {
            let r = c.poll_ssh(&fx.manager, fx.session_id, Some(bad)).await;
            assert!(
                matches!(r, Err(SolariusError::InvalidInput(_))),
                "{bad}: {r:?}"
            );
        }
        let r = c.poll_ssh(&fx.manager, Uuid::new_v4(), None).await;
        assert!(matches!(r, Err(SolariusError::SessionNotFound(_))));
    }

    #[tokio::test]
    async fn session_close_clears_cpu_state_and_exporter_response_is_bounded() {
        let fx = connect_fixture(Some(PROC_OUT)).await;
        let c = Arc::new(MetricsCollector::new());
        let c2 = Arc::clone(&c);
        fx.manager
            .add_session_closed_listener(Arc::new(move |id| c2.clear_session(id)));
        c.poll_ssh(&fx.manager, fx.session_id, None).await.unwrap();
        assert!(c.tracked_sessions() == 1);
        fx.manager.disconnect(fx.session_id).await.unwrap();
        tokio::time::timeout(Duration::from_secs(5), async {
            while c.tracked_sessions() != 0 {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("cpu state cleared on disconnect");

        // Oversized exporter bodies are rejected as unavailable, not buffered unboundedly.
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            if let Ok((mut s, _)) = listener.accept().await {
                let mut buf = [0u8; 1024];
                let _ = s.read(&mut buf).await;
                let _ = s.write_all(b"HTTP/1.0 200 OK\r\n\r\n").await;
                let chunk = vec![b'#'; 64 * 1024];
                for _ in 0..200 {
                    if s.write_all(&chunk).await.is_err() {
                        break;
                    }
                }
            }
        });
        let fx2 = connect_fixture(None).await;
        let url = format!("http://127.0.0.1:{port}/metrics");
        let m = c
            .poll_ssh(&fx2.manager, fx2.session_id, Some(&url))
            .await
            .unwrap();
        assert!(!m.available);
    }
}
