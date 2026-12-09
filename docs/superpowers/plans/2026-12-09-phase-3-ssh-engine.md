# Phase 3: Pure Rust `russh` SSH Engine & TOFU Known Hosts Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Implement the pure Rust `russh` SSH engine supporting Password, Private Key, FIDO2 Security Key (`sk-ssh-ed25519@openssh.com` / `sk-ecdsa-sha2-nistp256@openssh.com`), and `SSH_AUTH_SOCK` fallback, TOFU SHA-256 host key verification persisted in the `.solarius` vault, and low-latency PTY streaming via `tauri::ipc::Channel<TerminalEvent>`.

**Architecture:** An in-process `russh::server` mock SSH server provides deterministic offline integration tests inside Podman. Incoming connections verify the server's public key against `VaultManager` `known_hosts` (prompting via oneshot channel on unknown hosts, hard-blocking on mismatch), authenticate via `HostAuthMethod`, open a PTY shell, and stream raw bytes over `Channel<TerminalEvent>` while managing session lifecycles in `SshSessionManager`.

**Tech Stack:** Rust, `russh`, `russh-keys`, `tokio`, `sha2`, `base64`, Tauri v2 `ipc::Channel`.

**Spec:** [2026-12-09-solarius-spec.md](../specs/2026-12-09-solarius-spec.md)

## Global Constraints

- Host OS MUST remain 100% clean; all `cargo` commands run via `./scripts/podman-dev.sh run <cmd>`.
- Pure Rust `russh` + `russh-keys` (zero OpenSSL/libssh2 dependency in SSH layer).
- Rust edition `2021`, MSRV `1.82+`, `cargo clippy --all-targets -- -D warnings` clean.
- Cross-platform compatible (`SSH_AUTH_SOCK` guarded with `#[cfg(unix)]`).
- All unit and integration tests MUST pass 100% offline inside headless Podman using the in-process `russh::server` test harness and `MockSecurityKeyProvider`.
- Heavy compilation/test/bundle runs MAY be offloaded to Google Colab via `./scripts/colab-build.sh` (CPU runtime default, strict <= 2 compute units/hour cap: only `cpu` or `t4` allowed, never `L4`/`G4`/`A100`/`H100`/`TPU`; VM MUST be stopped immediately after each run). Local execution remains strictly inside Podman (`./scripts/podman-dev.sh`).

## Review Focus

1. Host key mismatch (MITM) MUST abort connection immediately with `SolariusError::HostKeyMismatch` and NEVER auto-overwrite the vault's `known_hosts` entry.
2. Multi-byte UTF-8 characters split across separate SSH data packets MUST be forwarded as raw `Vec<u8>` bytes in `TerminalEvent::Data` (never decoded chunk-by-chunk with `String::from_utf8_lossy` on the backend).
3. Terminal resize (`cols`, `rows`) with `0` or out-of-bounds values (`> 1000`) MUST be rejected safely with `SolariusError::InvalidInput` without panicking or sending invalid PTY requests.
4. Abrupt server disconnect or TCP drop MUST clean up the session from `SshSessionManager` and emit `TerminalEvent::StateChanged(SessionState::Disconnected { reason })`.
5. Calling `ssh_connect` while the `.solarius` vault is locked MUST fail immediately with `SolariusError::VaultLocked`.

---

## File Structure

| File | Responsibility |
| :--- | :--- |
| `src-tauri/Cargo.toml` | Add `russh`, `russh-keys`, `tokio-util`. |
| `src-tauri/src/error.rs` | Add `HostKeyMismatch { expected, actual }`, `SshAuthFailed(String)`, `SshProtocol(String)`, `SessionNotFound(Uuid)`, `InvalidInput(String)`. |
| `src-tauri/src/ssh/mod.rs` | Module exports and `TerminalEvent` / `SessionState` types. |
| `src-tauri/src/ssh/test_server.rs` | `#[cfg(test)]` in-process `russh::server` supporting password, Ed25519/RSA key, and interactive echo PTY. |
| `src-tauri/src/ssh/known_hosts.rs` | SHA-256 fingerprint computation, vault `known_hosts` lookup, TOFU oneshot prompt registry, MITM hard-block. |
| `src-tauri/src/ssh/auth.rs` | `authenticate_session` handling `Password`, `Key` (`PrivateKey`, `Fido2Sk`, `Agent`), and `None`. |
| `src-tauri/src/ssh/session.rs` | `SshSessionManager` (`connect`, `send_input`, `resize`, `disconnect`, `accept_host_key`, `disconnect_all`). |
| `src-tauri/src/commands/ssh.rs` | Tauri IPC commands (`ssh_connect`, `ssh_send_input`, `ssh_resize`, `ssh_disconnect`, `ssh_accept_host_key`). |

---

### Task 1: In-Process `russh::server` Offline Test Harness

**Files:**
- Modify: `src-tauri/Cargo.toml` (add `russh`, `russh-keys`, `tokio-util`)
- Modify: `src-tauri/src/error.rs`
- Create: `src-tauri/src/ssh/mod.rs`
- Create: `src-tauri/src/ssh/test_server.rs`

**Interfaces:**
- Produces (test-only): `TestSshServer::spawn(config: TestServerConfig) -> (SocketAddr, TestServerHandle)` in `src-tauri/src/ssh/test_server.rs`

- [ ] **Step 1: Write failing smoke test for `TestSshServer` in `src-tauri/src/ssh/test_server.rs`**

```rust
#[tokio::test]
async fn test_ssh_server_accepts_tcp_and_exposes_addr() {
    let (addr, _handle) = TestSshServer::spawn(TestServerConfig::default()).await;
    let stream = tokio::net::TcpStream::connect(addr).await;
    assert!(stream.is_ok());
}
```

- [ ] **Step 2: Run test to verify it fails**

Run: `./scripts/podman-dev.sh run cargo test --manifest-path src-tauri/Cargo.toml test_ssh_server_accepts_tcp`
Expected: FAIL (`russh` / `ssh` module not present).

- [ ] **Step 3: Add `russh`, `russh-keys`, `tokio-util` to `Cargo.toml` and fetch**

Run `SOLARIUS_NET=1 ./scripts/podman-dev.sh run cargo fetch --manifest-path src-tauri/Cargo.toml`.

- [ ] **Step 4: Implement `TestSshServer` in `src-tauri/src/ssh/test_server.rs`**

Implement `russh::server::Server` + `Handler` accepting configured `username`/`password` and `authorized_keys: Vec<PublicKey>`, handling `pty_request`, `shell_request`, `window_change_request`, and echoing received `data` back to the client channel (plus supporting a `rotate_host_key()` helper for MITM tests).

- [ ] **Step 5: Run test to verify it passes**

Run: `./scripts/podman-dev.sh run cargo test --manifest-path src-tauri/Cargo.toml test_ssh_server_accepts_tcp`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add src-tauri/Cargo.toml src-tauri/Cargo.lock src-tauri/src/error.rs src-tauri/src/ssh/
git commit -m "feat: add russh dependency and offline TestSshServer harness"
```

---

### Task 2: TOFU Host Key Verifier & MITM Protection

**Files:**
- Create: `src-tauri/src/ssh/known_hosts.rs`
- Modify: `src-tauri/src/ssh/mod.rs`

**Interfaces:**
- Produces:
  - `compute_sha256_fingerprint(key: &PublicKey) -> String` (`"SHA256:<unpadded_b64>"`)
  - `PendingHostKeyRegistry` (`register_prompt() -> (Uuid, oneshot::Receiver<bool>)`, `resolve(request_id: Uuid, accept: bool) -> Result<(), SolariusError>`)
  - `verify_server_key(vault: &VaultManager, host: &str, port: u16, key: &PublicKey, registry: &PendingHostKeyRegistry, on_prompt: impl FnOnce(HostKeyPromptPayload)) -> Result<(), SolariusError>`

- [ ] **Step 1: Write failing tests in `known_hosts.rs` (including Review Focus item #1)**

```rust
#[tokio::test]
async fn unknown_host_prompts_and_persists_on_accept() {
    // Unknown host -> prompt emitted -> resolve(id, true) -> Ok(()) and stored in vault known_hosts.
}

#[tokio::test]
async fn mismatched_host_key_returns_mitm_error_and_preserves_existing() {
    // Store key_a for (127.0.0.1, 2222) in vault.
    // Call verify_server_key with key_b.
    // Assert Err(SolariusError::HostKeyMismatch { .. }) and vault still holds key_a.
}
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `./scripts/podman-dev.sh run cargo test --manifest-path src-tauri/Cargo.toml ssh::known_hosts`
Expected: FAIL (`known_hosts` module not defined).

- [ ] **Step 3: Implement `src-tauri/src/ssh/known_hosts.rs`**

Compute `SHA256:` fingerprint from wire-encoded public key bytes, check `VaultManager`, emit prompt and await `oneshot::Receiver<bool>` with a 120s timeout on unknown host, and persist `KnownHostEntry` on acceptance.

- [ ] **Step 4: Run tests to verify they pass**

Run: `./scripts/podman-dev.sh run cargo test --manifest-path src-tauri/Cargo.toml ssh::known_hosts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src-tauri/src/ssh/known_hosts.rs src-tauri/src/ssh/mod.rs
git commit -m "feat: implement TOFU known_hosts verifier and MITM hard-block"
```

---

### Task 3: SSH Authentication Pipeline (`Password`, `PrivateKey`, `Fido2Sk`, `Agent`)

**Files:**
- Create: `src-tauri/src/ssh/auth.rs`
- Modify: `src-tauri/src/ssh/mod.rs`

**Interfaces:**
- Produces:
  - `pub async fn authenticate_session<H: russh::client::Handler>(handle: &mut russh::client::Handle<H>, username: &str, auth: &HostAuthMethod, vault: &VaultManager, sk_provider: &dyn SecurityKeyProvider) -> Result<(), SolariusError>`

- [ ] **Step 1: Write failing integration tests against `TestSshServer` in `auth.rs`**

```rust
#[tokio::test]
async fn authenticates_with_password_and_private_key() {
    // Spawn TestSshServer with password + Ed25519 public key.
    // Verify Password auth succeeds, wrong password returns SshAuthFailed, and PrivateKey auth succeeds.
}

#[tokio::test]
async fn authenticates_with_fido2_sk_via_mock_provider() {
    // Generate Fido2Sk key via MockSecurityKeyProvider, register public key in TestSshServer,
    // verify authenticate_session succeeds with HostAuthMethod::Key.
}
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `./scripts/podman-dev.sh run cargo test --manifest-path src-tauri/Cargo.toml ssh::auth`
Expected: FAIL (`auth` module not defined).

- [ ] **Step 3: Implement `src-tauri/src/ssh/auth.rs`**

Handle `HostAuthMethod::Password`, `HostAuthMethod::Key` (resolving `SshKeyEntry` from `VaultManager`), `SshKeyKind::PrivateKey` (decoding with optional passphrase), `SshKeyKind::Fido2Sk` (signing challenge via `SecurityKeyProvider::sign_ssh_challenge`), and `SshKeyKind::Agent` (`#[cfg(unix)]` `SSH_AUTH_SOCK`).

- [ ] **Step 4: Run tests to verify they pass**

Run: `./scripts/podman-dev.sh run cargo test --manifest-path src-tauri/Cargo.toml ssh::auth`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src-tauri/src/ssh/auth.rs src-tauri/src/ssh/mod.rs
git commit -m "feat: implement SSH auth pipeline for password, private key, FIDO2 SK, and agent"
```

---

### Task 4: `SshSessionManager`, PTY Streaming (`Channel<TerminalEvent>`) & Tauri SSH Commands

**Files:**
- Create: `src-tauri/src/ssh/session.rs`
- Create: `src-tauri/src/commands/ssh.rs`
- Modify: `src-tauri/src/commands/mod.rs`
- Modify: `src-tauri/src/state.rs` (hold `Arc<SshSessionManager>`)
- Modify: `src-tauri/src/lib.rs` (register SSH commands)

**Interfaces:**
- Produces:
  - `TerminalEvent` (`Data(Vec<u8>)`, `HostKeyPrompt { request_id, host, port, key_type, fingerprint_sha256 }`, `StateChanged(SessionState)`)
  - `SshSessionManager` (`connect`, `send_input`, `resize`, `disconnect`, `accept_host_key`, `disconnect_all`)
  - Tauri commands: `ssh_connect`, `ssh_send_input`, `ssh_resize`, `ssh_disconnect`, `ssh_accept_host_key`

- [ ] **Step 1: Write failing integration tests in `session.rs` (including Review Focus items #2, #3, #4, #5)**

```rust
#[tokio::test]
async fn connect_while_vault_locked_returns_vault_locked() {
    // Locked VaultManager -> ssh_connect returns Err(SolariusError::VaultLocked).
}

#[tokio::test]
async fn split_utf8_bytes_stream_uncorrupted_and_resize_validates_bounds() {
    // Connect to TestSshServer, send 4-byte emoji split across two writes, verify raw bytes received intact.
    // Call resize(session_id, 0, 24) and resize(session_id, 1001, 24) -> Err(SolariusError::InvalidInput).
}

#[tokio::test]
async fn abrupt_server_drop_removes_session_and_emits_disconnected() {
    // Drop TestSshServer connection -> verify StateChanged(Disconnected) emitted and send_input returns SessionNotFound.
}
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `./scripts/podman-dev.sh run cargo test --manifest-path src-tauri/Cargo.toml ssh::session`
Expected: FAIL (`session` module not defined).

- [ ] **Step 3: Implement `src-tauri/src/ssh/session.rs` and `src-tauri/src/commands/ssh.rs`**

Validate `cols` and `rows` in `1..=1000`. Run each SSH session's read/write loop in a dedicated Tokio task using `tokio::select!` for channel output, outgoing `mpsc` stdin/resize commands, and cancellation. Ensure `VaultManager::lock()` calls `SshSessionManager::disconnect_all()`.

- [ ] **Step 4: Run full Rust test suite and clippy inside Podman**

Run: `./scripts/podman-dev.sh run cargo test --manifest-path src-tauri/Cargo.toml && ./scripts/podman-dev.sh run cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings`
Expected: PASS (all tests pass, 0 warnings).

- [ ] **Step 5: Commit**

```bash
git add src-tauri/src/
git commit -m "feat: add SshSessionManager, PTY streaming, and Tauri SSH IPC commands"
```
