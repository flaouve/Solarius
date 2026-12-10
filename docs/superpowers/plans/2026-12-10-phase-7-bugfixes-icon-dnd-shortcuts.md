# Phase 7: Bugfixes, App Icon, First-Run Import, Drag-to-Split & Custom Shortcuts Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ship Solarius `v0.2.0` fixing all live-tested `v0.1.0` issues (real multi-res app icon, first-run `.solarius` vault import, blank terminal on tab switch, auto-close on `exit`/`Ctrl+D`) and adding Sidebar Drag-to-Split, a customizable Keyboard Shortcuts engine, and clean `release.yml` AppImage filtering.

**Architecture:**
1. Generate a crisp Solarius SVG + multi-resolution RGBA PNGs (`32x32`, `128x128`, `256x256`, `512x512`) and `icon.ico`, wire them into `tauri.conf.json` and `flatpak/dev.solarius.app.yml`, and filter `release.yml` to `Solarius*.AppImage`.
2. Add `import_initial_vault` in `portability.rs` + `vault_import_initial` Tauri IPC so first-run users can import an existing `.solarius` vault directly from `VaultLockScreen` (verifying credentials before touching `vault_path`).
3. Replace `display: none` (`hidden`) in `WorkspaceTabs.tsx` with `invisible opacity-0 pointer-events-none` on an `absolute inset-0` layer so WebGL/xterm canvases never lose their backing store, call `fitAddon.fit()` + `term.refresh(0, rows - 1)` + `term.focus()` on tab activation, and track `wasConnected` on `TerminalRuntime` to auto-close cleanly exited panes (`exit` / `Ctrl+D`).
4. Add HTML5 drag-and-drop from `Sidebar` (`HostEntry` or `Local Terminal`) onto `TerminalPane` quadrants (`left`/`right`/`top`/`bottom`) backed by `workspaceStore.splitPaneWithTarget`.
5. Build a centralized `src/lib/keybindings.ts` engine wired into both `terminalRegistry` (`term.attachCustomKeyEventHandler` with smart `Ctrl+C` selection-vs-SIGINT handling) and `AppShell` global listeners, with an interactive key-recorder UI in `SettingsView`.

**Tech Stack:** Rust, Tauri v2, React 19, TypeScript (strict), Tailwind CSS v4, `@xterm/xterm`, Zustand, `i18next`, Vitest, Testing Library.

**Spec:** [2026-12-09-solarius-spec.md](../specs/2026-12-09-solarius-spec.md)

## Global Constraints

- Host OS MUST remain 100% clean: NO Rust, Cargo, Node.js, pnpm, or GTK/WebKit dev packages installed on the host.
- All `cargo`, `pnpm`, and test commands MUST run inside Podman via `./scripts/podman-dev.sh run <cmd>` (or `./scripts/colab-build.sh` <= 2 CU/hr CPU/T4).
- `cargo clippy --all-targets -- -D warnings` (both default and `--features hardware-fido2`), `cargo test`, `pnpm test`, `pnpm exec tsc --noEmit`, `pnpm build`, and `pnpm audit` (0 vulnerabilities) MUST all pass.

## Review Focus

1. Switching away from an active terminal tab and back MUST keep the tab container mounted with non-zero layout (`invisible pointer-events-none`, NEVER `display: none`) and invoke `fitAddon.fit()` + `term.refresh(0, rows - 1)` + `term.focus()`.
2. A clean shell exit (`exit` / `Ctrl+D` after `connected`) MUST auto-close the pane (and tab if last pane), whereas a connection error or MITM host-key mismatch MUST keep the pane open so the user sees the error/modal.
3. Importing an existing `.solarius` file on first-run (`exists === false`) with a wrong password or corrupt file MUST fail cleanly and leave `vault_status.exists === false` (never leaving a half-copied vault file behind).
4. Dropping a dragged Sidebar Host or Local Terminal onto a terminal pane quadrant (`left`/`right`/`top`/`bottom`) MUST split that exact target pane with the dragged target (NOT duplicate the existing pane's host).
5. Custom keyboard shortcuts (including `Ctrl+T`, `Ctrl+W`, custom Copy/Paste) MUST work while `@xterm/xterm` has focus via `attachCustomKeyEventHandler`, and `Ctrl+C` bound as Copy MUST still send `SIGINT` (`\x03`) to the terminal when no text is selected.

---

## File Structure

| File | Responsibility |
| :--- | :--- |
| `src-tauri/icons/*`, `src-tauri/tauri.conf.json`, `flatpak/dev.solarius.app.yml`, `.github/workflows/release.yml` | Real multi-res Solarius icons (`32`, `128`, `256`, `512`, `.ico`) + `Solarius*.AppImage` release filter. |
| `src-tauri/src/vault/portability.rs`, `manager.rs`, `commands/vault.rs`, `lib.rs` | `import_initial_vault` + `vault_import_initial` IPC command. |
| `src/lib/ipc.ts`, `src/stores/vaultStore.ts`, `src/components/vault/VaultLockScreen.tsx`, `VaultSetupModal.tsx` | First-run "Import Existing `.solarius`" flow alongside "Create New Vault". |
| `src/components/terminal/WorkspaceTabs.tsx`, `SplitPaneNode.tsx`, `TerminalPane.tsx`, `terminalRegistry.ts` | Fix WebGL blank-tab bug (`invisible` instead of `hidden`), `fit()`+`refresh()`+`focus()`, auto-close on `exit`/`Ctrl+D`, and drag-over quadrant drop-to-split. |
| `src/stores/workspaceStore.ts`, `src/components/layout/Sidebar.tsx` | `splitPaneWithTarget`, draggable Host & Local Terminal sidebar items. |
| `src/lib/keybindings.ts`, `src/stores/settingsStore.ts`, `src/components/layout/AppShell.tsx`, `src/components/settings/ShortcutsSection.tsx`, `SettingsView.tsx` | Customizable shortcuts engine, smart `Ctrl+C`, interactive key recorder UI, `autoCloseOnExit` toggle. |
| `src/i18n/locales/en.json` & `tr.json` | Translations for first-run import, drag-to-split hints, shortcuts UI, and auto-close setting. |

---

### Task 1: Real Multi-Resolution Solarius App Icon & Clean `release.yml` AppImage Filter

**Files:**
- Create: `src-tauri/icons/solarius.svg`
- Modify: `src-tauri/icons/icon.png` (512x512 RGBA)
- Create: `src-tauri/icons/32x32.png`, `128x128.png`, `128x128@2x.png`, `icon.ico`
- Modify: `src-tauri/tauri.conf.json`
- Modify: `flatpak/dev.solarius.app.yml`
- Modify: `.github/workflows/release.yml`

- [ ] **Step 1: Generate crisp Solarius SVG and multi-resolution RGBA PNGs + ICO inside Podman**

Design `src-tauri/icons/solarius.svg` (dark slate/indigo rounded squircle `#181825` -> `#1e1e2e` with subtle `#89b4fa` border, glowing `#f59e0b` / `#89b4fa` terminal `>_` emblem). Render `32x32.png`, `128x128.png`, `128x128@2x.png` (256x256), `icon.png` (512x512), and `icon.ico` inside Podman using a deterministic Python script (RGBA PNG + ICO writer or `rsvg-convert` / `python3-pillow` if installed, or zero-dep `zlib`+`struct` antialiased RGBA renderer).

- [ ] **Step 2: Update `tauri.conf.json`, `flatpak/dev.solarius.app.yml`, and `.github/workflows/release.yml`**

- `tauri.conf.json`: `"icon": ["icons/32x32.png", "icons/128x128.png", "icons/128x128@2x.png", "icons/icon.ico", "icons/icon.png"]`.
- `flatpak/dev.solarius.app.yml`: install `128x128.png` and `icon.png` (512x512) into `/app/share/icons/hicolor/{128x128,512x512}/apps/dev.solarius.app.png`.
- `.github/workflows/release.yml`: change `-name '*.AppImage'` to `-name 'Solarius*.AppImage'` in `build-linux` and `cp src-tauri/icons/128x128.png flatpak/128x128.png` in `build-flatpak`.

- [ ] **Step 3: Verify icon PNG dimensions, ICO header, and YAML syntax**

Run:
```bash
./scripts/podman-dev.sh run python3 -c '
import struct, yaml
for p, exp in [("src-tauri/icons/32x32.png",(32,32)),("src-tauri/icons/128x128.png",(128,128)),("src-tauri/icons/128x128@2x.png",(256,256)),("src-tauri/icons/icon.png",(512,512))]:
    data = open(p,"rb").read()
    assert data[:8] == b"\x89PNG\r\n\x1a\n"
    w, h = struct.unpack(">II", data[16:24])
    assert (w, h) == exp, f"{p}: {(w,h)}"
    print("ICON_OK", p, w, h)
for y in ["flatpak/dev.solarius.app.yml", ".github/workflows/release.yml"]:
    yaml.safe_load(open(y))
    print("YAML_OK", y)
'
```
Expected: PASS (`ICON_OK` for all 4 PNGs, `YAML_OK` for both YAML files).

- [ ] **Step 4: Commit**

```bash
git add src-tauri/icons/ src-tauri/tauri.conf.json flatpak/dev.solarius.app.yml .github/workflows/release.yml
git commit -m "feat: add multi-resolution Solarius app icons and filter release AppImage"
```

---

### Task 2: First-Run Existing `.solarius` Vault Import (Backend + `VaultLockScreen` UI)

**Files:**
- Modify: `src-tauri/src/vault/portability.rs` (`import_initial_vault`)
- Modify: `src-tauri/src/vault/manager.rs` (`import_initial`)
- Modify: `src-tauri/src/commands/vault.rs` (`vault_import_initial`)
- Modify: `src-tauri/src/lib.rs` (register `vault_import_initial`)
- Modify: `src/lib/ipc.ts` (`vaultImportInitial`)
- Modify: `src/stores/vaultStore.ts` (`importInitialVault`)
- Modify: `src/components/vault/VaultLockScreen.tsx`, `VaultSetupModal.tsx`, `VaultLockScreen.test.tsx`
- Modify: `src/i18n/locales/en.json`, `tr.json`

**Interfaces:**
- Produces:
  - `VaultManager::import_initial(&self, source_path: &Path, password: &str, recovery_key: Option<&str>) -> Result<VaultStatus, SolariusError>`
  - `#[tauri::command] pub async fn vault_import_initial(state: State<'_, AppState>, source_path: String, password: String, recovery_key: Option<String>) -> Result<VaultStatus, SolariusError>`

- [ ] **Step 1: Write failing tests in `portability.rs` and `VaultLockScreen.test.tsx` (including Review Focus item #3)**

Verify:
- `import_initial_vault` rejects when `vault_path` already exists (`VaultAlreadyExists`), rejects wrong password/corrupt file leaving `vault_path` nonexistent, and on valid `.solarius` atomically copies it to `vault_path` and unlocks the vault.
- `VaultLockScreen.test.tsx`: when `status.exists === false`, displays both **Create New Vault** and **Import Existing `.solarius` Vault** options; submitting Import calls `importInitialVault(sourcePath, password)` and surfaces errors cleanly without leaving setup broken.

- [ ] **Step 2: Run tests to verify they fail**

Run: `./scripts/podman-dev.sh run cargo test --manifest-path src-tauri/Cargo.toml import_initial && ./scripts/podman-dev.sh run pnpm test src/components/vault/VaultLockScreen.test.tsx`
Expected: FAIL.

- [ ] **Step 3: Implement backend `import_initial` / `vault_import_initial` and frontend first-run Import UI**

In `VaultLockScreen.tsx`, when `!status.exists`, provide a clean two-tab or toggle switcher (`Create New Vault` | `Import Existing Vault`) with `@tauri-apps/plugin-dialog` `open({ filters: [{ name: 'Solarius Vault', extensions: ['solarius'] }] })` file picker + password (and optional recovery key fallback) input.

- [ ] **Step 4: Run tests to verify they pass**

Run: `./scripts/podman-dev.sh run cargo test --manifest-path src-tauri/Cargo.toml vault:: && ./scripts/podman-dev.sh run pnpm test src/components/vault/VaultLockScreen.test.tsx`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src-tauri/src/ src/
git commit -m "feat: allow importing an existing .solarius vault on first launch"
```

---

### Task 3: Fix Blank Terminal on Tab Switch & Auto-Close Pane/Tab on `exit` / `Ctrl+D`

**Files:**
- Modify: `src/stores/settingsStore.ts` (`autoCloseOnExit: boolean`, default `true`)
- Modify: `src/components/terminal/WorkspaceTabs.tsx`
- Modify: `src/components/terminal/SplitPaneNode.tsx`
- Modify: `src/components/terminal/TerminalPane.tsx`
- Modify: `src/components/terminal/terminalRegistry.ts`
- Modify: `src/components/settings/SettingsView.tsx` (toggle for `autoCloseOnExit`)
- Test: `src/components/terminal/TerminalPane.test.tsx`

**Interfaces:**
- Produces: `SplitPaneNodeProps` & `TerminalPaneProps` accepting `isTabVisible?: boolean` (default `true`)

- [ ] **Step 1: Write failing tests in `TerminalPane.test.tsx` (including Review Focus items #1 and #2)**

```tsx
it('keeps inactive tab mounted without display:none and refreshes/focuses when tab becomes visible', () => {
  // Render WorkspaceTabs with 2 tabs; verify inactive tab panel uses 'invisible' (NOT 'hidden').
  // Switch back to first tab -> verify fitAddon.fit() and term.refresh() are invoked.
});

it('auto-closes pane on clean exit after connected, but keeps pane open on connection error', () => {
  // Emit state_changed 'connected' then 'disconnected' -> verify workspaceStore.closePane called.
  // In second test, emit 'disconnected' with error without prior 'connected' (or MITM) -> closePane NOT called.
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `./scripts/podman-dev.sh run pnpm test src/components/terminal/TerminalPane.test.tsx`
Expected: FAIL.

- [ ] **Step 3: Implement `WorkspaceTabs` visibility fix, `fit`/`refresh`/`focus` effect, and `wasConnected` auto-close**

- In `WorkspaceTabs.tsx`: render each tab panel as `isSelected ? 'absolute inset-0 visible opacity-100 z-10' : 'absolute inset-0 invisible opacity-0 pointer-events-none z-0'`.
- In `TerminalPane.tsx`: when `isTabVisible` transitions to `true`, schedule `requestAnimationFrame` to call `fitAddon.fit()`, `term.refresh(0, Math.max(0, term.rows - 1))`, and (if `isActive`) `term.focus()`.
- Track `runtime.wasConnected = true` when `state === 'connected'`. On `state === 'disconnected'`, if `runtime.wasConnected && !isMismatchMessage(reason) && useSettingsStore.getState().autoCloseOnExit`, call `void useWorkspaceStore.getState().closePane(tabId, pane.paneId)`.

- [ ] **Step 4: Run tests to verify they pass**

Run: `./scripts/podman-dev.sh run pnpm test src/components/terminal/TerminalPane.test.tsx`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/
git commit -m "fix: preserve WebGL terminal on tab switch and auto-close pane on clean shell exit"
```

---

### Task 4: Sidebar Drag & Drop onto Terminal Pane to Auto-Split

**Files:**
- Modify: `src/stores/workspaceStore.ts` (`splitPaneWithTarget`)
- Modify: `src/components/layout/Sidebar.tsx` (draggable Host & Local Terminal items)
- Modify: `src/components/terminal/TerminalPane.tsx` (quadrant drag-over preview & drop handler)
- Modify: `src/i18n/locales/en.json`, `tr.json`
- Test: `src/stores/workspaceStore.test.ts`, `src/components/terminal/TerminalPane.test.tsx`

**Interfaces:**
- Produces:
  - `SOLARIUS_DND_MIME = 'application/x-solarius-session'`
  - `DropTargetPayload = { paneKind: 'local'; title: string } | { paneKind: 'ssh'; hostId: string; title: string }`
  - `workspaceStore.splitPaneWithTarget(targetPaneId: string, direction: 'horizontal' | 'vertical', position: 'before' | 'after', target: DropTargetPayload): string | null`

- [ ] **Step 1: Write failing tests in `workspaceStore.test.ts` and `TerminalPane.test.tsx` (including Review Focus item #4)**

Verify:
- `splitPaneWithTarget` splits `targetPaneId` inserting the new `target` leaf at `before` (`first`) or `after` (`second`) without overwriting the existing pane's `hostId`/`sessionId`.
- Dragging a `Host` or `Local Terminal` payload onto the right/bottom/left/top quadrant of `TerminalPane` shows the drop-zone overlay and invokes `splitPaneWithTarget` with the dragged target on `drop`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `./scripts/podman-dev.sh run pnpm test src/stores/workspaceStore.test.ts src/components/terminal/TerminalPane.test.tsx`
Expected: FAIL.

- [ ] **Step 3: Implement `splitPaneWithTarget`, draggable `Sidebar` items, and `TerminalPane` quadrant drop overlay**

Compute normalized `(x / width, y / height)` inside `TerminalPane` on `dragOver`: pick whichever edge (`left`, `right`, `top`, `bottom`) the pointer is closest to, render a translucent `bg-[var(--accent-muted)] border-2 border-[var(--accent)]` half-pane preview, and on `drop` parse `SOLARIUS_DND_MIME` and call `splitPaneWithTarget`.

- [ ] **Step 4: Run tests to verify they pass**

Run: `./scripts/podman-dev.sh run pnpm test src/stores/workspaceStore.test.ts src/components/terminal/TerminalPane.test.tsx`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/
git commit -m "feat: add sidebar drag-and-drop onto terminal panes to auto-split"
```

---

### Task 5: Customizable Keyboard Shortcuts Engine (`Ctrl+T`, `Ctrl+W`, Copy/Paste, Split, Tabs, Sidebar)

**Files:**
- Create: `src/lib/keybindings.ts`
- Modify: `src/stores/settingsStore.ts` (`keybindings`, `setKeybinding`, `resetKeybindings`)
- Modify: `src/stores/workspaceStore.ts` (add `cycleTab(delta: 1 | -1)`)
- Modify: `src/components/terminal/terminalRegistry.ts` (`attachCustomKeyEventHandler` + smart `Ctrl+C` selection check + clipboard paste)
- Modify: `src/components/layout/AppShell.tsx` (global `keydown` handler when focus is outside xterm)
- Create: `src/components/settings/ShortcutsSection.tsx`
- Modify: `src/components/settings/SettingsView.tsx`
- Modify: `src/i18n/locales/en.json`, `tr.json`
- Test: `src/lib/keybindings.test.ts`, `src/components/settings/ShortcutsSection.test.tsx`

**Interfaces:**
- Produces:
  - `ShortcutAction = 'newLocalTab' | 'closeActivePane' | 'copy' | 'paste' | 'splitHorizontal' | 'splitVertical' | 'nextTab' | 'prevTab' | 'toggleSidebar'`
  - `DEFAULT_KEYBINDINGS: Record<ShortcutAction, string>` (`'Ctrl+Shift+T'`, `'Ctrl+Shift+W'`, `'Ctrl+Shift+C'`, `'Ctrl+Shift+V'`, `'Ctrl+Shift+D'`, `'Ctrl+Shift+E'`, `'Ctrl+Tab'`, `'Ctrl+Shift+Tab'`, `'Ctrl+B'`)
  - `matchesShortcut(e: KeyboardEvent, combo: string): boolean`
  - `eventToShortcutString(e: KeyboardEvent): string | null`

- [ ] **Step 1: Write failing tests in `src/lib/keybindings.test.ts` and `ShortcutsSection.test.tsx` (including Review Focus item #5)**

Verify:
- `matchesShortcut` handles `Ctrl+T`, `Ctrl+W`, `Ctrl+Shift+C`, `Ctrl+Tab`, and rejects mismatched modifiers.
- `eventToShortcutString` formats user-pressed combos cleanly (e.g., pressing `Ctrl` + `T` -> `'Ctrl+T'`), ignoring bare modifier keys.
- Smart Copy rule: when `copy` is bound to `'Ctrl+C'` and `term.hasSelection()` is `false`, `attachCustomKeyEventHandler` returns `true` (so xterm sends `SIGINT` `\x03`); when `term.hasSelection()` is `true`, copies selection and returns `false`.
- `ShortcutsSection`: clicking a shortcut button enters recording mode, pressing `Ctrl+T` updates `settingsStore.keybindings.newLocalTab` to `'Ctrl+T'`, and Reset restores defaults.

- [ ] **Step 2: Run tests to verify they fail**

Run: `./scripts/podman-dev.sh run pnpm test src/lib/keybindings.test.ts src/components/settings/ShortcutsSection.test.tsx`
Expected: FAIL.

- [ ] **Step 3: Implement `keybindings.ts`, `settingsStore.ts` actions, `terminalRegistry.ts` handler, `AppShell.tsx` global listener, and `ShortcutsSection.tsx`**

Use a clean callback dispatcher registry (`registerShortcutExecutor`) so `terminalRegistry` can trigger workspace/UI actions (`newLocalTab`, `closeActivePane`, `splitHorizontal`, `splitVertical`, `nextTab`, `prevTab`, `toggleSidebar`) without circular store imports.

- [ ] **Step 4: Run tests to verify they pass**

Run: `./scripts/podman-dev.sh run pnpm test src/lib/keybindings.test.ts src/components/settings/ShortcutsSection.test.tsx`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/
git commit -m "feat: add customizable keyboard shortcuts engine with smart Ctrl+C and recorder UI"
```

---

### Task 6: Full Podman Verification & Security Audit Gate

- [ ] **Step 1: Run complete Rust, FIDO2, Clippy, Vitest, TypeScript, Vite production build, and `pnpm audit` inside Podman**

Run:
```bash
./scripts/podman-dev.sh run bash -c 'set -euo pipefail; cargo test --manifest-path src-tauri/Cargo.toml && cargo test --manifest-path src-tauri/Cargo.toml --features hardware-fido2 && cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings && cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets --features hardware-fido2 -- -D warnings && pnpm test && pnpm exec tsc --noEmit && pnpm build'
SOLARIUS_NET=1 ./scripts/podman-dev.sh run pnpm audit
```
Expected: PASS (0 failures, 0 warnings, 0 vulnerabilities).
