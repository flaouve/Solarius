# Solarius Architectural Specification

**Date:** 2026-12-09  
**Status:** Approved Design Baseline  
**Target Repository:** `/home/flaouve/Projects/Solarius`

---

## 1. Overview & Non-Goals

**Solarius** is a free, open-source, 100% local Termius alternative built with **Rust**, **Tauri v2**, **React**, and **xterm.js**.

### Core Capabilities (v1 / MVP)
- **Host & Group Management:** Hierarchical groups, tags, host metadata (hostname, port, username, auth reference, notes).
- **Encrypted Keychain & Portable Vault:** Single encrypted `.solarius` file containing all hosts, groups, passwords, embedded SSH keys, known hosts, and application settings. Moving to another PC requires copying only this single file (or using UI Export/Import).
- **FIDO2 / YubiKey Support:**
  1. Optional 2FA vault unlock via CTAP2 `hmac-secret` extension (with multi-key enrollment and 256-bit recovery key fallback).
  2. SSH authentication via hardware security keys (`sk-ssh-ed25519@openssh.com`, `sk-ecdsa-sha2-nistp256@openssh.com`).
- **Pure Rust SSH Engine:** `russh` + `russh-keys` (zero C/OpenSSL dependencies) supporting Password, Private Key (Ed25519/RSA/ECDSA with optional passphrase), FIDO2 Security Key, and optional `SSH_AUTH_SOCK` agent fallback.
- **TOFU Host Key Verification:** SHA-256 fingerprint verification against vault-stored `known_hosts`, interactive approval for unknown hosts, and hard-block MITM alert on mismatch.
- **Termius-Style Workspace:** Collapsible left sidebar (`Hosts`, `Keychain`, `SFTP`, `Vault / Settings`), multi-tab sessions, horizontal/vertical split-pane terminals powered by `@xterm/xterm`, Dark-first + Light theme, and English (default) + Turkish (`tr`) i18n.
- **SFTP File Manager:** `russh-sftp` browser with directory listing, upload/download with streaming progress & cancellation, mkdir, rename, delete, and chmod.

### Explicit Non-Goals
- **Zero Cloud / Zero Sync:** No remote servers, no account login, no telemetry, no automatic cloud sync.
- **Zero Host Pollution:** All AI-assisted or human development, building, linting, and testing happens strictly inside **Podman** containers. No Rust, Node.js, pnpm, or GTK/WebKit development packages are installed on the host OS.

---

## 2. Global Constraints

Every implementation phase and task MUST obey these project-wide constraints:

- **Host OS Isolation:** Never install Rust, Cargo, Node.js, pnpm, or GTK/WebKit development libraries on the host. All `cargo`, `pnpm`, `tauri`, and test commands MUST execute via `./scripts/podman-dev.sh run <cmd>`.
- **Rootless Podman Ownership:** Container runs with `--userns=keep-id` so all files created or modified in the workspace retain the host user's UID/GID.
- **Persistent Build Caches:** Named Podman volumes (`solarius-cargo-registry`, `solarius-cargo-git`, `solarius-target-cache`, `solarius-pnpm-store`) persist dependencies and build artifacts across ephemeral container runs.
- **Cross-Platform Code Hygiene:** Linux-first packaging (`.deb`, `.rpm`, `AppImage` inside Podman), while keeping all Rust/Tauri code cross-platform compatible (`std::path::PathBuf`, Tauri v2 path APIs, pure Rust `russh`/`russh-sftp`, no Unix-only syscalls outside `#[cfg(unix)]` guards).
- **Rust Toolchain & Quality:** Rust edition `2021`, MSRV `1.82+`, `cargo clippy --all-targets -- -D warnings` clean, `zeroize` on all in-memory cryptographic secrets (`Zeroizing<Vec<u8>>`, `Zeroizing<String>`).
- **Frontend Toolchain & Quality:** TypeScript `strict: true`, React 19, Tailwind CSS v4, Vitest + Testing Library, `i18next` (`en` default, `tr` Turkish).
- **Offline Deterministic Testing:** All Rust unit/integration tests and Vitest suites MUST pass 100% offline inside headless Podman without network access or physical YubiKey hardware (using `MockSecurityKeyProvider` and an in-process `russh::server` test harness).
- **Google Colab Remote Build Offloading (<= 2 CU/hr Budget):** Heavy compilation (`cargo test`, `cargo clippy`, `cargo build`, `pnpm tauri build`) MAY/SHOULD be offloaded to Google Colab via `./scripts/colab-build.sh` (powered by the `colab` CLI).
  - **Strict Compute Budget:** Maximum **2 compute units/hour**. Default to **CPU runtime** (`colab new -s <name>`, no `--gpu` or `--tpu` flag, ~0.07–0.15 CU/hr). At most `--gpu T4` (~1.2–1.9 CU/hr) is permitted if explicitly needed. **STRICTLY FORBIDDEN:** `--gpu L4`, `G4`, `A100`, `H100`, any `--tpu`, or any unrecognized `--gpu` value (which silently falls back to A100 in `colab` CLI).
  - **Mandatory Teardown:** Every Colab build session MUST terminate immediately on completion or error (`colab stop -s <name>` via `trap ... EXIT` or ephemeral `colab run` without `--keep`) so idle VMs never burn credits.

---

## 3. Podman Isolation Architecture

### Container Image (`Containerfile`)
- **Base:** `fedora:41` (provides up-to-date `webkit2gtk4.1-devel`, `gtk3-devel`, `librsvg2-devel`, `libudev-devel`, `hidapi-devel`, `patchelf`, `fuse`, `openssl-devel` only if transitive build scripts probe, `gcc`, `pkgconf-pkg-config`).
- **Toolchains baked into image:**
  - `rustup` + Rust `1.84` (or latest stable `>= 1.82`), `clippy`, `rustfmt`, `tauri-cli` (`cargo install tauri-cli --version "^2"`).
  - Node.js `22.x` + `corepack enable` + `pnpm`.
- **Non-root friendly:** Image sets `CARGO_HOME=/opt/cargo` (or user-writable mount point `/home/dev/.cargo` mapped to named volumes) and `PNPM_HOME=/opt/pnpm`.

### Wrapper Script (`./scripts/podman-dev.sh`)
Subcommands:
1. `./scripts/podman-dev.sh build` — Builds the `solarius-dev:latest` image from `Containerfile` and initializes named cache volumes.
2. `./scripts/podman-dev.sh run <command...>` — Headless execution mode used by AI workers and CI. Mounts workspace at `/workspace` (`:Z`), attaches cache volumes, sets `--userns=keep-id`, runs `<command...>` with `--network=none` by default (or `--network=slirp4netns` only when `SOLARIUS_NET=1` is explicitly passed for fetching crates/npm packages).
3. `./scripts/podman-dev.sh gui [--yubikey] [command...]` — Interactive GUI mode for human verification of the Tauri window. Forwards Wayland (`WAYLAND_DISPLAY`, `XDG_RUNTIME_DIR` socket) and/or X11 (`DISPLAY`, `/tmp/.X11-unix`), DRI (`/dev/dri`), D-Bus session socket if present, and when `--yubikey` is passed, discovers `/dev/hidraw*` devices and passes them with `--device` (gracefully warning if none are connected). Defaults to `pnpm tauri dev` if no command is given.
4. `./scripts/podman-dev.sh clean-cache` — Removes the 4 named cache volumes.

### Google Colab Remote Build Offloading (`./scripts/colab-build.sh`)
- Uses the `colab` CLI (`--auth=adc` preferred for agents, or `oauth2`), with isolated session state via `--config <path>` when run by parallel agents.
- Defaults to CPU runtime (`colab new -s solarius-build`), enforces an explicit allowlist (`cpu` -> no accelerator flag, or `t4` -> `--gpu T4`), and hard-rejects any other `--gpu` or `--tpu` value before allocating a VM so compute usage never exceeds **2 CU/hr**.
- Syncs the workspace (excluding `target/`, `node_modules/`, `.git/`), installs/caches Rust (`>= 1.82`), Node 22, pnpm, and Tauri Linux dependencies (`libwebkit2gtk-4.1-dev`, `libgtk-3-dev`, `librsvg2-dev`, `libudev-dev`, `libhidapi-dev`, `patchelf`) on the Ubuntu Colab VM, executes the requested build/test command via `colab ssh -s <name> -- ...` (or `colab exec` fallback), optionally downloads `.deb`/`.rpm`/binary artifacts locally, and ALWAYS runs `colab stop -s <name>` in an `EXIT` trap.

---

## 4. Workspace & Module Layout

```text
Solarius/
├── Containerfile
├── scripts/
│   ├── podman-dev.sh
│   ├── test-podman-dev.sh
│   ├── colab-build.sh
│   └── test-colab-build.sh
├── package.json
├── pnpm-lock.yaml
├── tsconfig.json
├── vite.config.ts
├── vitest.config.ts
├── index.html
├── src/
│   ├── main.tsx
│   ├── App.tsx
│   ├── index.css
│   ├── i18n/
│   │   ├── index.ts
│   │   ├── locales/en.json
│   │   └── locales/tr.json
│   ├── lib/
│   │   ├── ipc.ts
│   │   └── theme.ts
│   ├── stores/
│   │   ├── vaultStore.ts
│   │   ├── workspaceStore.ts
│   │   └── settingsStore.ts
│   └── components/
│       ├── layout/
│       │   ├── AppShell.tsx
│       │   └── Sidebar.tsx
│       ├── vault/
│       │   ├── VaultLockScreen.tsx
│       │   ├── VaultSetupModal.tsx
│       │   ├── RecoveryKeyModal.tsx
│       │   └── PortabilityModal.tsx
│       ├── hosts/
│       │   ├── HostList.tsx
│       │   ├── HostModal.tsx
│       │   └── GroupModal.tsx
│       ├── keychain/
│       │   ├── KeychainView.tsx
│       │   └── KeyModal.tsx
│       ├── terminal/
│       │   ├── WorkspaceTabs.tsx
│       │   ├── SplitPaneNode.tsx
│       │   ├── TerminalPane.tsx
│       │   └── HostKeyModal.tsx
│       ├── sftp/
│       │   ├── SftpBrowser.tsx
│       │   ├── TransferBar.tsx
│       │   └── FileActionModals.tsx
│       └── settings/
│           └── SettingsView.tsx
├── src-tauri/
│   ├── Cargo.toml
│   ├── tauri.conf.json
│   ├── build.rs
│   ├── capabilities/default.json
│   └── src/
│       ├── main.rs
│       ├── lib.rs
│       ├── error.rs
│       ├── state.rs
│       ├── security_key/
│       │   ├── mod.rs
│       │   ├── mock.rs
│       │   └── fido2.rs
│       ├── vault/
│       │   ├── mod.rs
│       │   ├── models.rs
│       │   ├── crypto.rs
│       │   ├── format.rs
│       │   ├── manager.rs
│       │   └── portability.rs
│       ├── ssh/
│       │   ├── mod.rs
│       │   ├── known_hosts.rs
│       │   ├── auth.rs
│       │   ├── session.rs
│       │   └── test_server.rs
│       ├── sftp/
│       │   ├── mod.rs
│       │   ├── transfer.rs
│       │   └── test_server.rs
│       └── commands/
│           ├── mod.rs
│           ├── app.rs
│           ├── vault.rs
│           ├── ssh.rs
│           └── sftp.rs
└── docs/
    └── superpowers/
        ├── specs/2026-12-09-solarius-spec.md
        └── plans/
            ├── 2026-12-09-phase-1-podman-and-scaffold.md
            ├── 2026-12-09-phase-2-vault-and-fido2.md
            ├── 2026-12-09-phase-3-ssh-engine.md
            ├── 2026-12-09-phase-4-ui-and-terminal.md
            └── 2026-12-09-phase-5-sftp-and-portability.md
```

---

## 5. `.solarius` Vault Binary/Envelope Specification

### Binary Layout
| Offset | Size | Field | Description |
| :--- | :--- | :--- | :--- |
| `0` | `8` bytes | Magic | ASCII `b"SOLARIUS"` |
| `8` | `2` bytes | Version | `u16` little-endian (`1`) |
| `10` | `4` bytes | Header Length | `u32` little-endian (`N`, max 1 MiB) |
| `14` | `N` bytes | Header JSON | UTF-8 JSON (`VaultHeader`), authenticated as AES-GCM AAD |
| `14 + N` | Rest | Ciphertext + Tag | AES-256-GCM encrypted `VaultPayload` JSON + 16-byte GCM tag |

### `VaultHeader` Schema
```json
{
  "kdf": {
    "alg": "argon2id",
    "m_cost": 65536,
    "t_cost": 3,
    "p_cost": 4,
    "salt_b64": "<16-byte random salt>"
  },
  "nonce_b64": "<12-byte random nonce>",
  "password_slot": {
    "wrapped_mek_b64": "<AES-256-GCM(KEK, MEK)>"
  },
  "fido2_slots": [
    {
      "id": "<uuid>",
      "label": "YubiKey 5C",
      "credential_id_b64": "<base64>",
      "salt_b64": "<32-byte hmac-secret salt>",
      "wrapped_mek_b64": "<AES-256-GCM(HKDF(KEK || hmac_secret), MEK)>"
    }
  ],
  "recovery_slot": {
    "salt_b64": "<16-byte salt>",
    "wrapped_mek_b64": "<AES-256-GCM(HKDF(recovery_key), MEK)>"
  }
}
```
- **Password-only mode:** `fido2_slots` is empty; `password_slot` is `Some(...)`.
- **FIDO2 2FA mode:** When one or more FIDO2 keys are enrolled, `password_slot` is `None` (so password alone cannot unwrap the MEK); each `fido2_slots[i]` wraps the MEK using `HKDF-SHA256(ikm = argon2id_kek || hmac_secret_output, info = "solarius-fido2-mek-v1")`.
- **Recovery Key:** A 256-bit random key formatted as Crockford Base32 / hex groups (`SOL-XXXX-...`), displayed once when FIDO2 is enabled or regenerated. `recovery_slot` allows unlocking if all hardware keys are lost.
- **AAD Binding:** The exact raw bytes `[0 .. 14 + N]` (Magic + Version + Header Length + Header JSON) are passed as Additional Authenticated Data (AAD) to `AES-256-GCM` for payload encryption, preventing header tampering.
- **Atomic Save:** Write full bytes to `<vault_path>.tmp`, call `File::sync_all()`, then `std::fs::rename(&tmp_path, &vault_path)`.

### `VaultPayload` Schema
- `schema_version: u32` (`1`)
- `groups: Vec<HostGroup>` (`id: Uuid`, `name: String`, `parent_id: Option<Uuid>`)
- `hosts: Vec<HostEntry>` (`id: Uuid`, `group_id: Option<Uuid>`, `label: String`, `hostname: String`, `port: u16`, `username: String`, `auth: HostAuthMethod`, `notes: String`, `tags: Vec<String>`)
- `keys: Vec<SshKeyEntry>` (`id: Uuid`, `label: String`, `kind: SshKeyKind` [`PrivateKey { pem_or_openssh, passphrase }`, `Fido2Sk { key_handle_b64, public_key_openssh, rp_id, application }`, `Agent`], `created_at_utc: String`)
- `known_hosts: Vec<KnownHostEntry>` (`host: String`, `port: u16`, `key_type: String`, `fingerprint_sha256: String`, `public_key_b64: String`, `first_seen_utc: String`)
- `settings: AppSettings` (`theme: ThemeMode` [`Dark`, `Light`], `language: Language` [`En`, `Tr`], `font_family: String`, `font_size: u16`, `auto_lock_minutes: u32`)

### Export & Import
- **Export:** Writes a fresh, atomically saved `.solarius` file to user-chosen destination (preserving current encryption & slots).
- **Import:** Prompts for the source `.solarius` password (and FIDO2/recovery if enabled on source). Supports two modes:
  - `Replace`: Replaces current vault payload with imported payload (after validation).
  - `Merge`: Merges `groups`, `hosts`, `keys`, and `known_hosts` by UUID; on UUID collision, keeps existing or creates new UUID with `" (Imported)"` suffix per user choice.

---

## 6. SSH & SFTP Engine Architecture

### Host Key Verification (TOFU)
1. During `russh::client::Handler::check_server_key`, compute `SHA256:<base64>` fingerprint of the server's public key.
2. Look up `(host, port)` in the unlocked vault's `known_hosts`.
   - **Match:** Proceed immediately.
   - **Mismatch:** Immediately return `Err(SolariusError::HostKeyMismatch { expected, actual })` and emit a MITM warning event; never auto-overwrite.
   - **Unknown:** Suspend handshake on a oneshot channel and emit `TerminalEvent::HostKeyPrompt { request_id, host, port, key_type, fingerprint_sha256 }`. Resume only if `ssh_accept_host_key(request_id, accept: true)` is called, persisting the new `KnownHostEntry` into the vault.

### Authentication Pipeline
- `HostAuthMethod::Password { password }` -> `authenticate_password`
- `HostAuthMethod::Key { key_id }` -> resolves `SshKeyEntry`:
  - `PrivateKey`: parses with `russh_keys::decode_secret_key` (with optional passphrase) -> `authenticate_publickey`
  - `Fido2Sk`: delegates signature generation to `SecurityKeyProvider::sign_ssh_challenge(...)` (`sk-ssh-ed25519@openssh.com` / `sk-ecdsa-sha2-nistp256@openssh.com`)
  - `Agent`: connects to `SSH_AUTH_SOCK` if available
- `HostAuthMethod::None` -> `authenticate_none` (or prompt)

### Terminal & SFTP Streaming
- **Terminal I/O:** `ssh_connect` accepts a `tauri::ipc::Channel<TerminalEvent>` (`Data(Vec<u8>)`, `HostKeyPrompt(...)`, `StateChanged(Connected | Disconnected | Error)`). Raw bytes are forwarded to `@xterm/xterm` (`term.write(Uint8Array)`) so multi-byte UTF-8 sequences split across SSH packets are decoded natively by xterm.js without corruption.
- **SFTP:** Opens an SFTP subsystem channel on a `russh` session via `russh_sftp::client::SftpSession`. File transfers stream in 64 KiB chunks with `tauri::ipc::Channel<TransferProgress>` and `CancellationToken` support; cancelled downloads remove partial `.part` files.

---

## 7. UI/UX & i18n Architecture

- **Theme:** CSS variables in `src/index.css` (`data-theme="dark"` default, `data-theme="light"` toggle) with Termius-inspired slate/indigo palette.
- **i18n:** `i18next` + `react-i18next` with `en.json` (default) and `tr.json`. Language switches live without unmounting or disconnecting active terminal panes.
- **Layout:**
  - `AppShell`: Left collapsible `Sidebar` (`Hosts`, `Keychain`, `SFTP`, `Vault / Settings`, Lock button) + main content area.
  - `WorkspaceTabs` + `SplitPaneNode`: Binary tree layout (`{ type: 'leaf', paneId, sessionId?, hostId? } | { type: 'split', direction: 'horizontal' | 'vertical', first, second }`) rendered with `react-resizable-panels`.
  - `TerminalPane`: Mounts `@xterm/xterm` with `FitAddon` and `WebglAddon` (catching WebGL initialization errors and falling back to Canvas). Resizing container debounces `ssh_resize(session_id, cols, rows)`.

---

## 8. Verification & Test Strategy

- **Podman Verification:** Shell script `scripts/test-podman-dev.sh` validates rootless UID/GID ownership, cache volume usage, and headless execution.
- **Backend Tests (`cargo test`):**
  - Vault crypto, AAD tampering, atomic writes, FIDO2 `MockSecurityKeyProvider` 2FA & recovery, Export/Import merge/replace.
  - In-process `russh::server` mock SSH/SFTP server for full end-to-end auth, TOFU/MITM rejection, PTY I/O, resize, SFTP directory ops, and cancellation cleanup — 100% offline inside Podman.
- **Frontend Tests (`pnpm test`):** Vitest + React Testing Library with mocked `ipc.ts` adapter testing vault lock/unlock, host/keychain CRUD, split-pane tree operations, WebGL fallback, and i18n/theme persistence.

---

## 9. Phase Breakdown

1. [Phase 1: Podman Dev Environment & Tauri v2 Scaffold](../plans/2026-12-09-phase-1-podman-and-scaffold.md)
2. [Phase 2: Encrypted `.solarius` Vault & FIDO2 `hmac-secret`](../plans/2026-12-09-phase-2-vault-and-fido2.md)
3. [Phase 3: Pure Rust `russh` SSH Engine & TOFU Known Hosts](../plans/2026-12-09-phase-3-ssh-engine.md)
4. [Phase 4: Termius-Style UI, Host/Keychain Manager & xterm.js Split-Pane Terminal](../plans/2026-12-09-phase-4-ui-and-terminal.md)
5. [Phase 5: `russh-sftp` File Manager & Vault Portability UX](../plans/2026-12-09-phase-5-sftp-and-portability.md)
