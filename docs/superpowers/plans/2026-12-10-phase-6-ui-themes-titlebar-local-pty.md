# Phase 6: Ashy-Style UI Overhaul, Custom Tauri Titlebar, Theme Engine & Local Terminal Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Overhaul Solarius with an Ashy-Terminal-inspired frameless layout, a custom Tauri v2 titlebar (`decorations: false`), a cross-platform Local Terminal PTY (`portable-pty`) sharing the split-pane xterm.js workspace, and an 11-preset + Custom Theme engine with live UI & terminal palette syncing.

**Architecture:** `LocalPtyManager` spawns local shell PTYs via `portable-pty` and streams raw bytes through the existing `TerminalEventSink` (`Channel<TerminalEvent>`), integrated into `workspaceStore` alongside SSH panes. On the frontend, `decorations: false` hands window chrome to a `38px` Solarius-native `TitleBar` using `@tauri-apps/api/window`, `Sidebar` adopts the Ashy-style top icon bar + collapsible Group/Host/Local-Terminal tree + bottom `Search sessions...` input, and `src/lib/themes/` drives both CSS variables and live `terminalRegistry` xterm.js `ITheme` palettes across 11 built-in presets plus validated user-defined Custom Themes.

**Tech Stack:** Rust (`portable-pty = "0.9"`, `tokio`, `tokio-util`), Tauri v2 (`core:window:*`), React 19, TypeScript (strict), Tailwind CSS v4, `@xterm/xterm`, Zustand, `i18next`, Vitest, Testing Library.

**Spec:** [2026-12-09-solarius-spec.md](../specs/2026-12-09-solarius-spec.md)

## Global Constraints

- Host OS MUST remain 100% clean: NO Rust, Cargo, Node.js, pnpm, or GTK/WebKit dev packages installed on the host.
- All `cargo`, `pnpm`, and test commands MUST run inside Podman via `./scripts/podman-dev.sh run <cmd>` (or `./scripts/colab-build.sh` <= 2 CU/hr CPU/T4).
- `cargo clippy --all-targets -- -D warnings` (both default and `--features hardware-fido2`), `cargo test`, `pnpm test`, `pnpm exec tsc --noEmit`, and `pnpm build` MUST pass with 0 errors/warnings.
- `cargo audit` and `pnpm audit` MUST remain at 0 vulnerabilities.
- Cross-platform PTY (`portable-pty`) and Tauri v2 window APIs (`@tauri-apps/api/window`); native GNOME/KDE titlebars MUST be disabled (`decorations: false`).

## Review Focus

1. Closing a Local Terminal pane or tab (or locking the vault) MUST terminate its child shell process cleanly via `LocalPtyManager::close` / `close_all` without leaving zombie processes.
2. Local PTY resize (`cols`, `rows`) with `0` or `> 1000` MUST return `SolariusError::InvalidInput` without panicking.
3. Switching among built-in or custom themes MUST live-update both document CSS variables AND all open `@xterm/xterm` instances' `options.theme` without disconnecting any SSH or Local Terminal session.
4. Importing or saving an invalid Custom Theme (malformed hex color, missing name, or unsafe CSS characters) MUST be rejected with validation errors and leave the active theme untouched.
5. Custom Titlebar window controls (`minimize`, `toggleMaximize`, `close`) MUST gracefully no-op in non-Tauri Vitest/browser environments instead of throwing runtime errors.

---

## File Structure

| File | Responsibility |
| :--- | :--- |
| `src-tauri/Cargo.toml` | Add `portable-pty = "0.9"`. |
| `src-tauri/src/local_pty/mod.rs` | `LocalPtyManager` (`spawn`, `send_input`, `resize`, `close`, `close_all`) streaming raw bytes via `TerminalEventSink`. |
| `src-tauri/src/commands/local_pty.rs` | Tauri IPC commands (`local_pty_spawn`, `local_pty_send_input`, `local_pty_resize`, `local_pty_close`). |
| `src-tauri/src/state.rs` & `lib.rs` | Manage `Arc<LocalPtyManager>`, wire `local_pty_*` commands, and hook `close_all` on vault lock if desired. |
| `src-tauri/tauri.conf.json` | Set `decorations: false`, `width: 1200`, `height: 780`, `minWidth: 820`, `minHeight: 540`. |
| `src-tauri/capabilities/default.json` | Add `core:window:allow-start-dragging`, `allow-minimize`, `allow-toggle-maximize`, `allow-close`, `allow-is-maximized`. |
| `src/lib/themes/types.ts`, `presets.ts`, `apply.ts` | 11 built-in presets (Catppuccin x4, Adwaita x2, Ayu x3, Rust, Navy), Custom Theme validator, CSS var & xterm.js `ITheme` applier. |
| `src/lib/theme.ts`, `src/index.css` | Re-export theme helpers and define `--titlebar-bg`, `--sidebar-bg`, `--terminal-bg` CSS token defaults. |
| `src/stores/settingsStore.ts` | Active theme ID (`catppuccin-mocha` default), `customThemes: CustomTheme[]`, CRUD + import/export actions. |
| `src/components/settings/ThemeEditorModal.tsx` & `SettingsView.tsx` | Preset gallery with color swatches + Custom Theme builder/JSON import/export UI. |
| `src/components/layout/TitleBar.tsx` | `38px` Solarius-native frameless titlebar (`data-tauri-drag-region`, quick actions, centered title, flat min/max/close). |
| `src/components/layout/Sidebar.tsx` & `AppShell.tsx` | Ashy-inspired sidebar (top 5-icon bar, Group->Host tree, pinned `Local Terminal`, bottom `Search sessions...`), full-bleed terminal canvas. |
| `src/lib/ipc.ts` & `src/stores/workspaceStore.ts` | `localPty*` IPC methods; `paneKind: 'ssh' | 'local'`, `openLocalTab`, `splitPaneLocal`, `closePane` cleanup. |
| `src/components/terminal/terminalRegistry.ts`, `TerminalPane.tsx`, `WorkspaceTabs.tsx` | Live `applyThemeToAll(xtermTheme)`, local PTY spawn/resize/input wiring, compact tab bar. |
| `src/i18n/locales/en.json` & `tr.json` | Translations for themes, custom theme editor, titlebar, and local terminal. |

---

### Task 1: Local Terminal PTY Backend (`portable-pty`) & Tauri IPC Commands

**Files:**
- Modify: `src-tauri/Cargo.toml` (add `portable-pty = "0.9"`)
- Create: `src-tauri/src/local_pty/mod.rs`
- Create: `src-tauri/src/commands/local_pty.rs`
- Modify: `src-tauri/src/commands/mod.rs`
- Modify: `src-tauri/src/state.rs` (hold `Arc<LocalPtyManager>`)
- Modify: `src-tauri/src/lib.rs` (register `pub mod local_pty;` and `local_pty_*` commands)

**Interfaces:**
- Consumes: `TerminalEvent`, `TerminalEventSink`, `SessionState` from `src-tauri/src/ssh/`
- Produces:
  - `LocalPtyManager::spawn(&self, cols: u16, rows: u16, sink: TerminalEventSink) -> Result<Uuid, SolariusError>`
  - `LocalPtyManager::send_input(&self, session_id: Uuid, data: Vec<u8>) -> Result<(), SolariusError>`
  - `LocalPtyManager::resize(&self, session_id: Uuid, cols: u16, rows: u16) -> Result<(), SolariusError>`
  - `LocalPtyManager::close(&self, session_id: Uuid) -> Result<(), SolariusError>`
  - `LocalPtyManager::close_all(&self)`
  - Tauri commands: `local_pty_spawn`, `local_pty_send_input`, `local_pty_resize`, `local_pty_close`

- [ ] **Step 1: Write failing tests in `src-tauri/src/local_pty/mod.rs` (including Review Focus items #1 and #2)**

```rust
#[tokio::test]
async fn spawn_echo_resize_validation_and_close_terminate_child_cleanly() {
    let mgr = LocalPtyManager::new();
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    assert!(matches!(
        mgr.spawn(0, 24, TerminalEventSink::from(tx.clone())).await,
        Err(SolariusError::InvalidInput(_))
    ));

    let id = mgr.spawn(80, 24, TerminalEventSink::from(tx)).await.unwrap();
    assert!(matches!(
        mgr.resize(id, 1001, 24).await,
        Err(SolariusError::InvalidInput(_))
    ));

    mgr.send_input(id, b"echo SOLARIUS_PTY_OK\n".to_vec()).await.unwrap();
    // Read TerminalEvent::Data chunks until "SOLARIUS_PTY_OK" appears.
    mgr.close(id).await.unwrap();
    assert!(matches!(
        mgr.send_input(id, b"ls\n".to_vec()).await,
        Err(SolariusError::SessionNotFound(_))
    ));
}
```

- [ ] **Step 2: Run test to verify it fails**

Run: `./scripts/podman-dev.sh run cargo test --manifest-path src-tauri/Cargo.toml local_pty`
Expected: FAIL (`local_pty` module not defined).

- [ ] **Step 3: Add `portable-pty = "0.9"` to `src-tauri/Cargo.toml` and fetch**

Run `SOLARIUS_NET=1 ./scripts/podman-dev.sh run cargo fetch --manifest-path src-tauri/Cargo.toml`.

- [ ] **Step 4: Implement `src-tauri/src/local_pty/mod.rs`, `src-tauri/src/commands/local_pty.rs`, and wire `state.rs` / `lib.rs`**

Validate `cols` and `rows` in `1..=1000`. Resolve shell via `$SHELL` on Unix (falling back to `/bin/sh`) or `COMSPEC` / `powershell.exe` on Windows. Run blocking PTY reader/writer on `tokio::task::spawn_blocking` and ensure `close()`/`close_all()` invokes `child.kill()` + `child.wait()` so no zombie processes remain.

- [ ] **Step 5: Run tests and clippy inside Podman**

Run: `./scripts/podman-dev.sh run cargo test --manifest-path src-tauri/Cargo.toml local_pty && ./scripts/podman-dev.sh run cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add src-tauri/Cargo.toml src-tauri/Cargo.lock src-tauri/src/
git commit -m "feat: add portable-pty LocalPtyManager and Tauri IPC commands"
```

---

### Task 2: Rich Theme Engine (11 Presets + Custom Theme Builder & Live xterm.js Sync)

**Files:**
- Create: `src/lib/themes/types.ts`
- Create: `src/lib/themes/presets.ts`
- Create: `src/lib/themes/apply.ts`
- Modify: `src/lib/theme.ts`
- Modify: `src/index.css`
- Modify: `src/stores/settingsStore.ts`
- Modify: `src/components/terminal/terminalRegistry.ts`
- Create: `src/components/settings/ThemeEditorModal.tsx`
- Modify: `src/components/settings/SettingsView.tsx`
- Test: `src/lib/themes/apply.test.ts`

**Interfaces:**
- Produces:
  - `BuiltInThemeId`: `'catppuccin-mocha' | 'catppuccin-macchiato' | 'catppuccin-frappe' | 'catppuccin-latte' | 'adwaita-dark' | 'adwaita-light' | 'ayu-dark' | 'ayu-mirage' | 'ayu-light' | 'rust' | 'navy'`
  - `SolariusTheme` (`id`, `name`, `appearance: 'dark' | 'light'`, `ui: UiColorTokens`, `terminal: XtermColorPalette`)
  - `validateCustomTheme(input: unknown): { ok: true; theme: SolariusTheme } | { ok: false; error: string }`
  - `applySolariusTheme(theme: SolariusTheme): void`
  - `terminalRegistry.applyThemeToAll(theme: XtermColorPalette): void`

- [ ] **Step 1: Write failing tests in `src/lib/themes/apply.test.ts` (including Review Focus items #3 and #4)**

```ts
import { describe, it, expect, vi } from 'vitest';
import { BUILT_IN_THEMES } from './presets';
import { applySolariusTheme, validateCustomTheme } from './apply';

describe('theme engine', () => {
  it('provides all 11 required presets including catppuccin, adwaita, ayu, rust, and navy', () => {
    const ids = BUILT_IN_THEMES.map((t) => t.id);
    expect(ids).toEqual([
      'catppuccin-mocha', 'catppuccin-macchiato', 'catppuccin-frappe', 'catppuccin-latte',
      'adwaita-dark', 'adwaita-light',
      'ayu-dark', 'ayu-mirage', 'ayu-light',
      'rust', 'navy',
    ]);
  });

  it('applies CSS variables and updates live terminal instances without disconnecting', () => {
    const rustTheme = BUILT_IN_THEMES.find((t) => t.id === 'rust')!;
    const updateTerminals = vi.fn();
    applySolariusTheme(rustTheme, updateTerminals);
    expect(document.documentElement.dataset.theme).toBe('light');
    expect(document.documentElement.style.getPropertyValue('--bg-primary')).toBe(rustTheme.ui.bgPrimary);
    expect(updateTerminals).toHaveBeenCalledWith(rustTheme.terminal);
  });

  it('rejects malformed hex colors, empty names, or unsafe CSS values in custom themes', () => {
    expect(validateCustomTheme({ name: '', ui: {}, terminal: {} }).ok).toBe(false);
    const badHex = structuredClone(BUILT_IN_THEMES[0]);
    badHex.ui.bgPrimary = 'red; background: url(evil)';
    expect(validateCustomTheme(badHex).ok).toBe(false);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `./scripts/podman-dev.sh run pnpm test src/lib/themes/apply.test.ts`
Expected: FAIL (`presets` / `apply` not found).

- [ ] **Step 3: Implement `types.ts`, `presets.ts`, `apply.ts`, `settingsStore.ts`, `terminalRegistry.ts`, `ThemeEditorModal.tsx`, and `SettingsView.tsx`**

Pin authentic hex palettes for all 11 presets (`catppuccin-mocha` default `#1e1e2e`, `rust` warm mdBook parchment `#e1e1db` / `#262625` / `#c14d1f`, `navy` `#161923` / `#bcbdd0` / `#2b79a2`, `adwaita-dark`/`light`, `ayu-dark`/`mirage`/`light`). Validate every color token against `/^#([0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/`. Wire `terminalRegistry.applyThemeToAll(theme.terminal)` so every mounted xterm.js instance updates `term.options.theme` live.

- [ ] **Step 4: Run tests to verify they pass**

Run: `./scripts/podman-dev.sh run pnpm test src/lib/themes/apply.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/
git commit -m "feat: add 11-preset and custom theme engine with live xterm.js sync"
```

---

### Task 3: Frameless Custom Tauri Titlebar (`decorations: false` + Solarius Chrome)

**Files:**
- Modify: `src-tauri/tauri.conf.json` (`decorations: false`, `width: 1200`, `height: 780`, `minWidth: 820`, `minHeight: 540`)
- Modify: `src-tauri/capabilities/default.json` (window drag/min/max/close permissions)
- Create: `src/components/layout/TitleBar.tsx`
- Test: `src/components/layout/TitleBar.test.tsx`

**Interfaces:**
- Produces: `TitleBar` component accepting `{ title, sidebarOpen, onToggleSidebar, onNewLocalTerminal, onNavigate, onLockVault }`

- [ ] **Step 1: Write failing test in `src/components/layout/TitleBar.test.tsx` (including Review Focus item #5)**

```tsx
it('renders centered title, quick actions, and safely no-ops window controls outside Tauri', () => {
  render(
    <TitleBar
      title="Solarius — prod@10.0.0.5"
      sidebarOpen={true}
      onToggleSidebar={vi.fn()}
      onNewLocalTerminal={vi.fn()}
      onNavigate={vi.fn()}
      onLockVault={vi.fn()}
    />
  );
  expect(screen.getByText('Solarius — prod@10.0.0.5')).toBeInTheDocument();
  expect(() => {
    fireEvent.click(screen.getByRole('button', { name: /minimize/i }));
    fireEvent.click(screen.getByRole('button', { name: /maximize/i }));
    fireEvent.click(screen.getByRole('button', { name: /close/i }));
  }).not.toThrow();
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `./scripts/podman-dev.sh run pnpm test src/components/layout/TitleBar.test.tsx`
Expected: FAIL.

- [ ] **Step 3: Update `tauri.conf.json`, `capabilities/default.json`, and implement `TitleBar.tsx`**

Build a `38px` sleek bar (`bg-[var(--titlebar-bg)]`, `border-b border-[var(--border-color)]`, `data-tauri-drag-region`) with custom flat Solarius window buttons (neither GNOME pill nor KDE icon style), double-click-to-maximize on the title region, and runtime Tauri detection (`'__TAURI_INTERNALS__' in window`) guarding `getCurrentWindow()` calls.

- [ ] **Step 4: Run test to verify it passes**

Run: `./scripts/podman-dev.sh run pnpm test src/components/layout/TitleBar.test.tsx`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src-tauri/tauri.conf.json src-tauri/capabilities/default.json src/components/layout/TitleBar.tsx src/components/layout/TitleBar.test.tsx
git commit -m "feat: add frameless custom Tauri titlebar with Solarius window controls"
```

---

### Task 4: Ashy-Terminal Sidebar Tree, Full-Bleed Workspace & Local Terminal Integration

**Files:**
- Modify: `src/lib/ipc.ts` (add `localPtySpawn`, `localPtySendInput`, `localPtyResize`, `localPtyClose`)
- Modify: `src/stores/workspaceStore.ts` (`paneKind: 'ssh' | 'local'`, `openLocalTab`, `splitPaneLocal`, `closePane` calling `localPtyClose`)
- Modify: `src/components/layout/Sidebar.tsx` & `AppShell.tsx`
- Modify: `src/components/terminal/TerminalPane.tsx` & `WorkspaceTabs.tsx`
- Modify: `src/i18n/locales/en.json` & `tr.json`
- Test: `src/components/layout/Sidebar.test.tsx`, `src/stores/workspaceStore.test.ts`, `src/components/terminal/TerminalPane.test.tsx`

**Interfaces:**
- Consumes: `TitleBar`, `useWorkspaceStore`, `useVaultStore`, `useSettingsStore`, `ipc.localPty*`

- [ ] **Step 1: Write failing tests for Ashy sidebar, Local Terminal store lifecycle, and live theme preservation**

Verify:
- `Sidebar.test.tsx`: top 5-icon bar (`+` Host, Folder `+` Group, Edit, SFTP, Delete), collapsible Group->Host tree, pinned `Local Terminal` entry, and bottom `Search sessions...` filter input.
- `workspaceStore.test.ts`: `openLocalTab()` + `splitPaneLocal()` + `closeTab()` invokes `ipc.localPtyClose(sessionId)` for every local leaf pane.
- `TerminalPane.test.tsx`: `paneKind === 'local'` spawns via `ipc.localPtySpawn`, forwards input via `localPtySendInput`, and preserves active session on theme change.

- [ ] **Step 2: Run tests to verify they fail**

Run: `./scripts/podman-dev.sh run pnpm test src/components/layout/Sidebar.test.tsx src/stores/workspaceStore.test.ts src/components/terminal/TerminalPane.test.tsx`
Expected: FAIL.

- [ ] **Step 3: Implement Ashy-style `Sidebar.tsx`, `AppShell.tsx`, `workspaceStore.ts`, `TerminalPane.tsx`, `WorkspaceTabs.tsx`, and `en.json`/`tr.json`**

Match the Ashy Terminal layout: `TitleBar` at top, collapsible left sidebar (`240px`) with top action icon row, collapsible Group->Host tree + pinned `Local Terminal`, bottom `Search sessions...` input, and full-bleed terminal workspace with zero wasted padding.

- [ ] **Step 4: Run tests to verify they pass**

Run: `./scripts/podman-dev.sh run pnpm test`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/
git commit -m "feat: redesign Ashy-style sidebar, full-bleed workspace, and Local Terminal integration"
```

---

### Task 5: End-to-End Verification & Security Audit Gate

**Files:**
- Verify only (no new feature files)

- [ ] **Step 1: Run complete Rust, FIDO2, Clippy, Vitest, TypeScript, and Vite production checks inside Podman**

Run:
```bash
./scripts/podman-dev.sh run bash -c 'set -euo pipefail; cargo test --manifest-path src-tauri/Cargo.toml && cargo test --manifest-path src-tauri/Cargo.toml --features hardware-fido2 && cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings && cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets --features hardware-fido2 -- -D warnings && pnpm test && pnpm exec tsc --noEmit && pnpm build'
```
Expected: PASS (0 failures, 0 warnings).

- [ ] **Step 2: Run dependency security audits**

Run:
```bash
SOLARIUS_NET=1 ./scripts/podman-dev.sh run pnpm audit
```
And check `cargo audit` (0 vulnerabilities).
Expected: 0 vulnerabilities.
