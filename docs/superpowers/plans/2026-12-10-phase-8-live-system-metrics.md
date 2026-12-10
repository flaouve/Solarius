# Phase 8: Live System Metrics Panel (Local, SSH `/proc`, `node_exporter` / `windows_exporter`) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a collapsible Live System Metrics panel docked at the bottom of the left Sidebar (above `Search sessions...`) displaying real-time CPU (cores + %), RAM (used/total + %), Swap (used/total + %), and Disk (used/total + %) for active Local Terminals (`sysinfo`), active SSH sessions (zero-config `/proc` probe over the existing `russh` `exec` channel), and optional per-host `node_exporter` / `windows_exporter` HTTP endpoints (including `127.0.0.1` tunneled over SSH `direct-tcpip`).

**Architecture:**
1. Extend `HostEntry` with `#[serde(default)] pub metrics_url: Option<String>` so existing `.solarius` vaults remain 100% backward compatible.
2. Add `src-tauri/src/metrics/` with pure-Rust `/proc` (`stat`, `meminfo`, `df -kP /`) and Prometheus text exposition (`node_exporter` & `windows_exporter`) parsers plus a `MetricsCollector` holding per-session previous CPU counters for accurate delta `%` calculation.
3. Expose `exec_command` and `open_direct_tcpip` on `SshSessionManager` so SSH metrics reuse the already-authenticated `russh` handle without touching the interactive PTY or prompting for YubiKey/password again.
4. Render a sleek collapsible `SystemMetricsPanel` in `Sidebar` right above `Search sessions...` with `<70%` / `70–89%` / `>=90%` progress bars, automatic polling tied to the active pane, and immediate cancellation on pane close, tab switch, or vault lock.

**Tech Stack:** Rust (`sysinfo`, `russh`, `tokio`), Tauri v2, React 19, TypeScript (strict), Tailwind CSS v4, Zustand, `i18next`, Vitest, Testing Library.

**Spec:** [2026-12-09-solarius-spec.md](../specs/2026-12-09-solarius-spec.md)

## Global Constraints

- Host OS MUST remain 100% clean: NO Rust, Cargo, Node.js, pnpm, or GTK/WebKit dev packages installed on the host.
- All `cargo`, `pnpm`, and test commands MUST run inside Podman via `./scripts/podman-dev.sh run <cmd>` (or `./scripts/colab-build.sh` <= 2 CU/hr CPU/T4).
- `cargo clippy --all-targets -- -D warnings` (both default and `--features hardware-fido2`), `cargo test`, `pnpm test`, `pnpm exec tsc --noEmit`, `pnpm build`, and `pnpm audit` / `cargo audit` (0 vulnerabilities) MUST all pass.
- All unit and integration tests MUST pass 100% offline inside headless Podman.

## Review Focus

1. Polling SSH metrics MUST reuse the existing `russh` session handle via a separate `exec` channel and MUST NOT disrupt interactive PTY input/output or trigger re-authentication / YubiKey touches.
2. When an SSH server lacks `/proc` (e.g., macOS/Windows/restricted shell) or an exporter URL is unreachable, metrics polling MUST return a graceful `MetricsUnavailable` state (`available: false`) without disconnecting the SSH session or spamming error modals.
3. CPU usage percentage MUST be computed from the delta of two `/proc/stat` or `node_cpu_seconds_total` / `windows_cpu_time_total` samples (clamped to `0.0..=100.0`, returning `0.0` on division-by-zero / counter reset).
4. Adding optional `metrics_url: Option<String>` to `HostEntry` MUST use `#[serde(default)]` so existing v1 `.solarius` vaults deserialize seamlessly without migration breakage.
5. Closing a tab, switching to a different pane, or locking the vault MUST immediately cancel/stop the active metrics polling timer/task so zero background polling leaks.

---

## File Structure

| File | Responsibility |
| :--- | :--- |
| `src-tauri/Cargo.toml` | Add `sysinfo = "0.33"` (zero-vulnerability system metrics crate). |
| `src-tauri/src/vault/models.rs` & `commands/vault.rs` | Add `#[serde(default)] pub metrics_url: Option<String>` to `HostEntry` and `HostSummary`. |
| `src-tauri/src/metrics/mod.rs` | `SystemMetrics`, `MetricsSource`, `CpuSample`, `parse_proc_snapshot`, `parse_prometheus_metrics` (`node_exporter` + `windows_exporter`). |
| `src-tauri/src/ssh/session.rs` & `test_server.rs` | Add `exec_command` and `open_direct_tcpip` on `SshSessionManager`; add `exec_request` support to `TestSshServer`. |
| `src-tauri/src/metrics/collector.rs` | `MetricsCollector` (`poll_local`, `poll_ssh`, minimal HTTP/1.0-1.1 Prometheus fetcher over TCP or SSH `direct-tcpip`). |
| `src-tauri/src/commands/metrics.rs`, `state.rs`, `lib.rs` | `metrics_poll_local`, `metrics_poll_ssh` IPC commands managed in `AppState`. |
| `src/lib/ipc.ts`, `src/components/hosts/HostModal.tsx` | `SystemMetrics` types, `metricsPollLocal`/`metricsPollSsh`, optional `metrics_url` input in `HostModal`. |
| `src/components/layout/SystemMetricsPanel.tsx`, `Sidebar.tsx`, `src/stores/settingsStore.ts` | Collapsible CPU/RAM/Swap/Disk panel above `Search sessions...`, polling lifecycle, and settings toggles. |
| `src/i18n/locales/en.json` & `tr.json` | Translations for metrics labels, unavailable states, and `HostModal` `metrics_url`. |

---

### Task 1: `SystemMetrics` Model, Backward-Compatible `HostEntry.metrics_url`, & Parsers

**Files:**
- Modify: `src-tauri/src/vault/models.rs` (add `#[serde(default)] pub metrics_url: Option<String>` to `HostEntry`)
- Modify: `src-tauri/src/commands/vault.rs` (propagate `metrics_url` in `HostSummary` & `upsert`)
- Create: `src-tauri/src/metrics/mod.rs`
- Modify: `src-tauri/src/lib.rs` (`pub mod metrics;`)

**Interfaces:**
- Produces:
  - `MetricsSource` (`Local`, `SshProc`, `NodeExporter`, `WindowsExporter`)
  - `SystemMetrics { available: bool, source: MetricsSource, cpu_percent: f32, cpu_cores: u32, ram_used_bytes: u64, ram_total_bytes: u64, swap_used_bytes: u64, swap_total_bytes: u64, disk_used_bytes: u64, disk_total_bytes: u64, reason: Option<String> }`
  - `CpuSample { total: u64, idle: u64 }` and `compute_cpu_delta_percent(prev: Option<&CpuSample>, curr: &CpuSample) -> f32`
  - `parse_proc_snapshot(raw: &str, prev_cpu: Option<&CpuSample>) -> Result<(SystemMetrics, CpuSample), SolariusError>`
  - `parse_prometheus_metrics(body: &str, prev_cpu: Option<&CpuSample>) -> Result<(SystemMetrics, CpuSample), SolariusError>`

- [ ] **Step 1: Write failing tests in `models.rs` and `metrics/mod.rs` (including Review Focus items #3 and #4)**

Verify:
- Deserializing a v1 `HostEntry` JSON string **without** `"metrics_url"` succeeds with `metrics_url: None`.
- `parse_proc_snapshot` computes exact CPU delta % between two `/proc/stat` samples, clamps `0.0..=100.0` (returns `0.0` on zero delta or counter reset), and extracts `MemTotal`/`MemAvailable`/`SwapTotal`/`SwapFree` + `df -kP /` bytes.
- `parse_prometheus_metrics` parses both `node_exporter` (`node_cpu_seconds_total`, `node_memory_MemTotal_bytes`, `node_memory_MemAvailable_bytes`, `node_memory_SwapTotal_bytes`, `node_memory_SwapFree_bytes`, `node_filesystem_size_bytes{mountpoint="/"}`, `node_filesystem_avail_bytes{mountpoint="/"}`) and `windows_exporter` (`windows_cpu_time_total`, `windows_os_visible_memory_bytes`, `windows_os_physical_memory_free_bytes`, `windows_logical_disk_size_bytes`, `windows_logical_disk_free_bytes`).

- [ ] **Step 2: Run tests to verify they fail**

Run: `./scripts/podman-dev.sh run cargo test --manifest-path src-tauri/Cargo.toml metrics`
Expected: FAIL (`metrics` module not defined).

- [ ] **Step 3: Implement `HostEntry.metrics_url`, `HostSummary.metrics_url`, and `src-tauri/src/metrics/mod.rs`**

Ensure `HostEntry` defaults `metrics_url` to `None` with `#[serde(default)]` and `#[derive(Zeroize)]` remains intact.

- [ ] **Step 4: Run tests to verify they pass**

Run: `./scripts/podman-dev.sh run cargo test --manifest-path src-tauri/Cargo.toml metrics && ./scripts/podman-dev.sh run cargo test --manifest-path src-tauri/Cargo.toml vault::models`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src-tauri/src/
git commit -m "feat: add SystemMetrics models, HostEntry.metrics_url, and /proc + Prometheus parsers"
```

---

### Task 2: Local (`sysinfo`), SSH `exec`, & SSH `direct-tcpip`/HTTP Exporter Collector + Tauri IPC

**Files:**
- Modify: `src-tauri/Cargo.toml` (add `sysinfo = "0.33"`)
- Modify: `src-tauri/src/ssh/session.rs` (add `exec_command` & `open_direct_tcpip`)
- Modify: `src-tauri/src/ssh/test_server.rs` (handle `exec_request` in `TestSshServer`)
- Create: `src-tauri/src/metrics/collector.rs`
- Create: `src-tauri/src/commands/metrics.rs`
- Modify: `src-tauri/src/commands/mod.rs`, `state.rs`, `lib.rs`

**Interfaces:**
- Produces:
  - `MetricsCollector` (`poll_local`, `poll_ssh`, `clear_session`)
  - `#[tauri::command] pub async fn metrics_poll_local(state: State<'_, AppState>) -> Result<SystemMetrics, SolariusError>`
  - `#[tauri::command] pub async fn metrics_poll_ssh(state: State<'_, AppState>, session_id: Uuid, metrics_url: Option<String>) -> Result<SystemMetrics, SolariusError>`

- [ ] **Step 1: Write failing tests in `metrics/collector.rs` (including Review Focus items #1 and #2)**

Verify:
- `poll_local()` returns `available: true`, `cpu_cores >= 1`, `ram_total_bytes > 0`, `disk_total_bytes > 0` inside Podman.
- Against offline `TestSshServer`: `poll_ssh` opens a separate `exec` channel on the active `russh` session, parses `/proc` output without disrupting PTY echo, and when `exec` returns non-zero exit (no `/proc`), returns `Ok(SystemMetrics { available: false, .. })` while keeping the SSH session alive.
- Against an offline local `TcpListener` serving mock `node_exporter` HTTP text: `poll_ssh` with `metrics_url: Some("http://127.0.0.1:<port>/metrics")` returns `MetricsSource::NodeExporter` with accurate metrics, and an unreachable port returns `Ok(SystemMetrics { available: false, .. })`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `./scripts/podman-dev.sh run cargo test --manifest-path src-tauri/Cargo.toml metrics::collector`
Expected: FAIL.

- [ ] **Step 3: Add `sysinfo = "0.33"` (fetch with `SOLARIUS_NET=1`), implement `exec_command`, `open_direct_tcpip`, `collector.rs`, and `commands/metrics.rs`**

Validate `metrics_url` scheme (`http://` only, valid host/port, path defaulting to `/metrics`). When `metrics_url` targets `127.0.0.1` or `localhost`, tunnel through `SshSessionManager::open_direct_tcpip` so remote exporters bound to loopback work securely without exposing ports publicly. Call `metrics.clear_session(session_id)` on SSH disconnect/vault lock.

- [ ] **Step 4: Run tests and clippy inside Podman**

Run: `./scripts/podman-dev.sh run cargo test --manifest-path src-tauri/Cargo.toml && ./scripts/podman-dev.sh run cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src-tauri/Cargo.toml src-tauri/Cargo.lock src-tauri/src/
git commit -m "feat: add sysinfo, SSH exec, and Prometheus exporter metrics collector"
```

---

### Task 3: Frontend Sidebar `SystemMetricsPanel`, `HostModal` `metrics_url`, & Polling Lifecycle

**Files:**
- Modify: `src/lib/ipc.ts` (add `SystemMetrics`, `metricsPollLocal`, `metricsPollSsh`, `metrics_url` on `HostEntry`/`HostSummary`)
- Modify: `src/components/hosts/HostModal.tsx` (optional `metrics_url` field)
- Create: `src/components/layout/SystemMetricsPanel.tsx`
- Modify: `src/components/layout/Sidebar.tsx` (dock `SystemMetricsPanel` above `Search sessions...`)
- Modify: `src/stores/settingsStore.ts` (`metricsEnabled`, `metricsCollapsed`, `metricsIntervalMs`)
- Modify: `src/i18n/locales/en.json`, `tr.json`
- Test: `src/components/layout/SystemMetricsPanel.test.tsx`

**Interfaces:**
- Consumes: `ipc.metricsPollLocal`, `ipc.metricsPollSsh`, `useWorkspaceStore`, `useVaultStore`, `useSettingsStore`

- [ ] **Step 1: Write failing tests in `src/components/layout/SystemMetricsPanel.test.tsx` (including Review Focus item #5)**

Verify:
- Renders CPU %, cores, RAM, Swap, and Disk bars when active pane is connected `local` or `ssh`.
- Uses threshold colors (`>=90%` red, `70-89%` amber, `<70%` accent).
- Displays a clean unavailable notice when `available: false`.
- Stops `setInterval` polling immediately when the active tab closes, pane disconnects, or component unmounts.

- [ ] **Step 2: Run test to verify it fails**

Run: `./scripts/podman-dev.sh run pnpm test src/components/layout/SystemMetricsPanel.test.tsx`
Expected: FAIL.

- [ ] **Step 3: Implement `SystemMetricsPanel.tsx`, `Sidebar.tsx` integration, `HostModal.tsx` `metrics_url` field, and `en.json`/`tr.json` keys**

Keep the panel compact (~130px expanded, single-line header when collapsed) so the host tree retains maximum vertical space.

- [ ] **Step 4: Run tests to verify they pass**

Run: `./scripts/podman-dev.sh run pnpm test src/components/layout/SystemMetricsPanel.test.tsx`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/
git commit -m "feat: add collapsible live SystemMetricsPanel in sidebar and HostModal metrics_url"
```

---

### Task 4: Full Podman Verification & Security Audit Gate

- [ ] **Step 1: Run complete Rust, FIDO2, Clippy, Vitest, TypeScript, Vite build, and `pnpm audit` inside Podman**

Run:
```bash
./scripts/podman-dev.sh run bash -c 'set -euo pipefail; cargo test --manifest-path src-tauri/Cargo.toml && cargo test --manifest-path src-tauri/Cargo.toml --features hardware-fido2 && cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings && cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets --features hardware-fido2 -- -D warnings && pnpm test && pnpm exec tsc --noEmit && pnpm build'
SOLARIUS_NET=1 ./scripts/podman-dev.sh run pnpm audit
```
Expected: PASS (0 failures, 0 warnings, 0 vulnerabilities).
