# Phase 5: `russh-sftp` File Manager & Vault Portability UX Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Implement the pure Rust `russh-sftp` backend (directory operations + cancellable streaming upload/download with progress), the SFTP Browser UI, and the Vault Portability UX (`Export .solarius`, `Import .solarius` with Replace/Merge preview, YubiKey management) plus final Linux package build verification inside Podman.

**Architecture:** `SftpManager` opens an SFTP subsystem channel via `russh-sftp` (reusing the Phase 3 TOFU + auth pipeline) and streams file chunks (64 KiB) with `CancellationToken` and `tauri::ipc::Channel<TransferProgress>`. Downloads write to `<dest>.part` and atomically rename on completion, cleaning up `.part` on cancellation. The frontend adds `SftpBrowser` and `PortabilityModal` wired to `@tauri-apps/plugin-dialog` for native file pickers.

**Tech Stack:** Rust (`russh-sftp`, `tokio`, `tokio-util`), Tauri v2 (`tauri-plugin-dialog`, `ipc::Channel`), React 19, TypeScript, Tailwind CSS v4, Vitest.

**Spec:** [2026-12-09-solarius-spec.md](../specs/2026-12-09-solarius-spec.md)

## Global Constraints

- Host OS MUST remain 100% clean; all `cargo`, `pnpm`, and `tauri build` commands run via `./scripts/podman-dev.sh run <cmd>`.
- Pure Rust `russh-sftp` (zero C/OpenSSL SFTP bindings).
- Rust edition `2021`, MSRV `1.82+`, `cargo clippy --all-targets -- -D warnings` clean; TypeScript `strict: true`.
- All unit and integration tests MUST pass 100% offline inside headless Podman using an in-process `russh-sftp` server test harness.
- Heavy compilation/test/bundle runs MAY be offloaded to Google Colab via `./scripts/colab-build.sh` (CPU runtime default, strict <= 2 compute units/hour cap: only `cpu` or `t4` allowed, never `L4`/`G4`/`A100`/`H100`/`TPU`; VM MUST be stopped immediately after each run). Local execution remains strictly inside Podman (`./scripts/podman-dev.sh`).

## Review Focus

1. Remote directory listings containing symlinks or `..` / `.` entries MUST be normalized cleanly without crashing the breadcrumb or table UI.
2. Cancelling an in-flight download MUST remove the partial `<local_path>.part` file so no corrupt partial files remain on disk.
3. Remote `SSH_FX_PERMISSION_DENIED` errors MUST return `SolariusError::SftpPermissionDenied` and surface a localized toast without tearing down the active SFTP session.
4. Importing a corrupted or wrong-password `.solarius` file via the UI MUST leave the currently unlocked vault completely untouched.
5. Remote filenames containing spaces, UTF-8 characters (e.g., Turkish `şğıöüç`), or special characters MUST round-trip accurately in list, rename, delete, chmod, and transfer operations.

---

## File Structure

| File | Responsibility |
| :--- | :--- |
| `src-tauri/Cargo.toml` | Add `russh-sftp`, `tauri-plugin-dialog`. |
| `src-tauri/src/error.rs` | Add `SftpPermissionDenied(String)`, `SftpError(String)`, `TransferCancelled`. |
| `src-tauri/src/sftp/mod.rs` | `SftpManager` (`open`, `list_dir`, `mkdir`, `rename`, `delete`, `chmod`, `close`) + `RemoteFileEntry`. |
| `src-tauri/src/sftp/transfer.rs` | `upload_file`, `download_file`, `cancel_transfer`, `TransferProgress` (64 KiB chunked streaming + `.part` cleanup). |
| `src-tauri/src/sftp/test_server.rs` | `#[cfg(test)]` `russh::server` + `russh_sftp::server` backed by `tempfile::TempDir` for offline Podman tests. |
| `src-tauri/src/commands/sftp.rs` | Tauri IPC commands (`sftp_open`, `sftp_list_dir`, `sftp_mkdir`, `sftp_rename`, `sftp_delete`, `sftp_chmod`, `sftp_upload`, `sftp_download`, `sftp_cancel_transfer`, `sftp_close`). |
| `src/components/sftp/SftpBrowser.tsx`, `TransferBar.tsx`, `FileActionModals.tsx` | Host selector, breadcrumbs, sortable file table, upload/download/cancel, mkdir/rename/delete/chmod. |
| `src/components/vault/PortabilityModal.tsx` | Export `.solarius`, Import `.solarius` (password prompt, `Replace` vs `Merge` mode, `ImportReport` summary). |
| `src/i18n/locales/en.json` & `tr.json` | SFTP and portability translation keys. |

---

### Task 1: `russh-sftp` Session Manager & Offline SFTP Test Server

**Files:**
- Modify: `src-tauri/Cargo.toml` (add `russh-sftp`, `tauri-plugin-dialog`)
- Modify: `src-tauri/src/error.rs`
- Create: `src-tauri/src/sftp/mod.rs`
- Create: `src-tauri/src/sftp/test_server.rs`

**Interfaces:**
- Produces:
  - `RemoteFileEntry { name: String, path: String, is_dir: bool, is_symlink: bool, size: u64, permissions: Option<u32>, modified_unix: Option<u64> }`
  - `SftpManager::open(&self, host_id: Uuid, vault: &VaultManager, sk: &dyn SecurityKeyProvider) -> Result<Uuid, SolariusError>`
  - `SftpManager::list_dir(&self, sftp_id: Uuid, path: &str) -> Result<Vec<RemoteFileEntry>, SolariusError>`
  - `SftpManager::mkdir`, `rename`, `delete`, `chmod`, `close`

- [ ] **Step 1: Write failing integration tests in `src-tauri/src/sftp/mod.rs` (including Review Focus items #1, #3, #5)**

```rust
#[tokio::test]
async fn sftp_roundtrips_utf8_spaces_symlinks_and_recovers_from_permission_denied() {
    // Spawn TestSftpServer backed by tempdir containing:
    // - "rapor 2026 şğıöü.txt"
    // - a symlink entry (on unix)
    // - a chmod 0o000 directory (or mock permission-denied path)
    // Verify list_dir returns normalized entries, rename/mkdir/chmod work,
    // permission denied returns Err(SolariusError::SftpPermissionDenied(_)),
    // and subsequent list_dir on valid path still succeeds on the same sftp_id.
}
```

- [ ] **Step 2: Run test to verify it fails**

Run: `./scripts/podman-dev.sh run cargo test --manifest-path src-tauri/Cargo.toml sftp::`
Expected: FAIL (`russh-sftp` / `sftp` module not present).

- [ ] **Step 3: Add `russh-sftp` and `tauri-plugin-dialog` to `Cargo.toml` and fetch**

Run `SOLARIUS_NET=1 ./scripts/podman-dev.sh run cargo fetch --manifest-path src-tauri/Cargo.toml`.

- [ ] **Step 4: Implement `src-tauri/src/sftp/test_server.rs` and `src-tauri/src/sftp/mod.rs`**

Filter `.` and `..` entries in `list_dir`, normalize paths cleanly without panicking on symlinks, and map `StatusCode::PermissionDenied` to `SolariusError::SftpPermissionDenied`.

- [ ] **Step 5: Run tests to verify they pass**

Run: `./scripts/podman-dev.sh run cargo test --manifest-path src-tauri/Cargo.toml sftp::`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add src-tauri/Cargo.toml src-tauri/Cargo.lock src-tauri/src/error.rs src-tauri/src/sftp/
git commit -m "feat: add russh-sftp session manager and offline SFTP test harness"
```

---

### Task 2: Cancellable Streaming Upload & Download + SFTP Tauri IPC Commands

**Files:**
- Create: `src-tauri/src/sftp/transfer.rs`
- Create: `src-tauri/src/commands/sftp.rs`
- Modify: `src-tauri/src/commands/mod.rs`
- Modify: `src-tauri/src/state.rs` (hold `Arc<SftpManager>`)
- Modify: `src-tauri/src/lib.rs` (register `tauri_plugin_dialog` and SFTP commands)

**Interfaces:**
- Produces:
  - `TransferProgress { transfer_id: Uuid, direction: TransferDirection, bytes_transferred: u64, total_bytes: Option<u64>, done: bool }`
  - `SftpManager::upload_file`, `download_file`, `cancel_transfer`
  - Tauri commands: `sftp_open`, `sftp_list_dir`, `sftp_mkdir`, `sftp_rename`, `sftp_delete`, `sftp_chmod`, `sftp_upload`, `sftp_download`, `sftp_cancel_transfer`, `sftp_close`

- [ ] **Step 1: Write failing tests in `src-tauri/src/sftp/transfer.rs` (including Review Focus item #2)**

```rust
#[tokio::test]
async fn upload_and_download_stream_accurately_and_cancel_cleans_part_file() {
    // Upload 512 KiB payload with UTF-8 filename -> verify byte-for-byte match on server.
    // Start download to local_dest, cancel mid-flight via cancel_transfer(id).
    // Assert Err(SolariusError::TransferCancelled) and neither local_dest nor local_dest.part exists.
}
```

- [ ] **Step 2: Run test to verify it fails**

Run: `./scripts/podman-dev.sh run cargo test --manifest-path src-tauri/Cargo.toml sftp::transfer`
Expected: FAIL (`transfer` module not defined).

- [ ] **Step 3: Implement `src-tauri/src/sftp/transfer.rs` and `src-tauri/src/commands/sftp.rs`**

Stream in 64 KiB chunks (`const CHUNK_SIZE: usize = 65_536`). Write downloads to `<local_path>.part`, flush/sync, and rename on completion; on `CancellationToken` trigger or error, drop file handle and `tokio::fs::remove_file(&part_path)`.

- [ ] **Step 4: Run full Rust test suite and clippy inside Podman**

Run: `./scripts/podman-dev.sh run cargo test --manifest-path src-tauri/Cargo.toml && ./scripts/podman-dev.sh run cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src-tauri/src/
git commit -m "feat: add streaming SFTP upload/download with cancellation and Tauri IPC"
```

---

### Task 3: SFTP Browser UI (`SftpBrowser`, `TransferBar`, `FileActionModals`)

**Files:**
- Modify: `package.json` (add `@tauri-apps/plugin-dialog`)
- Modify: `src/lib/ipc.ts` (add SFTP + export/import IPC methods)
- Create: `src/components/sftp/SftpBrowser.tsx`
- Create: `src/components/sftp/TransferBar.tsx`
- Create: `src/components/sftp/FileActionModals.tsx`
- Modify: `src/components/layout/AppShell.tsx` (render `SftpBrowser` in `sftp` sidebar tab)
- Modify: `src/i18n/locales/en.json` & `tr.json`
- Test: `src/components/sftp/SftpBrowser.test.tsx`

**Interfaces:**
- Consumes: `ipc.sftpOpen`, `ipc.sftpListDir`, `ipc.sftpMkdir`, `ipc.sftpRename`, `ipc.sftpDelete`, `ipc.sftpChmod`, `ipc.sftpUpload`, `ipc.sftpDownload`, `ipc.sftpCancelTransfer`

- [ ] **Step 1: Write failing component test in `src/components/sftp/SftpBrowser.test.tsx`**

```tsx
it('navigates directories via breadcrumbs, handles permission denied toast, and triggers cancel on active transfer', async () => {
  // Mock sftpListDir returning directories and UTF-8 filenames; mock /root returning SftpPermissionDenied.
  // Verify clicking folder updates path, /root error shows toast without clearing session, and Cancel calls sftpCancelTransfer.
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `./scripts/podman-dev.sh run pnpm test -- --run src/components/sftp/SftpBrowser.test.tsx`
Expected: FAIL.

- [ ] **Step 3: Install `@tauri-apps/plugin-dialog` and implement SFTP UI components**

Run `SOLARIUS_NET=1 ./scripts/podman-dev.sh run pnpm add @tauri-apps/plugin-dialog`. Build `SftpBrowser` with host picker, clickable breadcrumb path bar, sortable table (name, size, permissions, modified), action buttons (Upload, Download, New Folder, Rename, Chmod, Delete), and `TransferBar` with progress percentage and Cancel button.

- [ ] **Step 4: Run test to verify it passes**

Run: `./scripts/podman-dev.sh run pnpm test -- --run src/components/sftp/SftpBrowser.test.tsx`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add package.json pnpm-lock.yaml src/
git commit -m "feat: add SFTP browser UI with file operations and transfer progress"
```

---

### Task 4: Vault Portability UX (`Export` / `Import` `.solarius`) & Final Podman Package Verification

**Files:**
- Create: `src/components/vault/PortabilityModal.tsx`
- Modify: `src/components/settings/SettingsView.tsx` (add Export / Import `.solarius` and YubiKey management buttons)
- Modify: `src/i18n/locales/en.json` & `tr.json`
- Test: `src/components/vault/PortabilityModal.test.tsx`

**Interfaces:**
- Consumes: `ipc.vaultExport`, `ipc.vaultImport`

- [ ] **Step 1: Write failing component test in `src/components/vault/PortabilityModal.test.tsx` (including Review Focus item #4)**

```tsx
it('imports .solarius in Merge mode and preserves existing vault on InvalidCredentials error', async () => {
  // Mock vaultImport rejecting with InvalidCredentials -> error banner shown, reloadVault NOT called.
  // Mock vaultImport resolving ImportReport { added_hosts: 2, renamed_hosts: 1, ... } -> summary displayed.
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `./scripts/podman-dev.sh run pnpm test -- --run src/components/vault/PortabilityModal.test.tsx`
Expected: FAIL.

- [ ] **Step 3: Implement `PortabilityModal.tsx` and wire into `SettingsView.tsx`**

Support native save/open file dialogs (`*.solarius` filter), password input for import, `Merge` vs `Replace` mode selector with clear warning on `Replace`, and `ImportReport` summary display.

- [ ] **Step 4: Run complete offline test suite, clippy, TypeScript check, and Linux bundle build (in Podman or offloaded to Colab CPU <= 2 CU/hr)**

Run locally inside Podman:
```bash
./scripts/podman-dev.sh run cargo test --manifest-path src-tauri/Cargo.toml
./scripts/podman-dev.sh run cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings
./scripts/podman-dev.sh run pnpm test -- --run
./scripts/podman-dev.sh run pnpm exec tsc --noEmit
./scripts/podman-dev.sh run pnpm tauri build --bundles deb,rpm
```
Or offload the heavy Linux bundle build to Google Colab (CPU runtime, auto-stopped on exit):
```bash
./scripts/colab-build.sh --download-bundle -- pnpm tauri build --bundles deb,rpm
```
Expected: PASS (all Rust & Vitest tests pass, 0 clippy/TS errors, `.deb` and `.rpm` artifacts produced in `/cache/target/release/bundle/` or `dist-artifacts/`).

- [ ] **Step 5: Commit**

```bash
git add src/
git commit -m "feat: add .solarius vault export/import UI and verify Linux bundle build"
```
