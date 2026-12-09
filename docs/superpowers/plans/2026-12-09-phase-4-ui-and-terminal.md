# Phase 4: Termius-Style UI, Host/Keychain Manager & xterm.js Terminal Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build the Termius-inspired React UI: typed IPC client & Zustand stores, Vault Lock/Unlock & FIDO2 Setup screens, collapsible Sidebar (`Hosts`, `Keychain`, `SFTP`, `Settings`), Host/Group & Keychain CRUD modals, multi-tab binary-tree Split-Pane terminal workspace with `@xterm/xterm` (`FitAddon`, `WebglAddon` + Canvas fallback), and TOFU Fingerprint / MITM modal.

**Architecture:** `src/lib/ipc.ts` wraps all Tauri `invoke` and `Channel` calls behind a mockable `SolariusIpc` interface so Vitest tests run without a Tauri WebView. Zustand stores (`vaultStore`, `workspaceStore`, `settingsStore`) hold vault metadata, tab/split-pane binary trees, and theme/language settings. `TerminalPane` manages `@xterm/xterm` instances, WebGL fallback, debounced resize, and TOFU host key prompts.

**Tech Stack:** React 19, TypeScript (strict), Tailwind CSS v4, Zustand, `react-resizable-panels`, `@xterm/xterm`, `@xterm/addon-fit`, `@xterm/addon-webgl`, `lucide-react`, `i18next`, Vitest, Testing Library.

**Spec:** [2026-12-09-solarius-spec.md](../specs/2026-12-09-solarius-spec.md)

## Global Constraints

- Host OS MUST remain 100% clean; all `pnpm` commands run via `./scripts/podman-dev.sh run <cmd>`.
- TypeScript `strict: true`; `tsc --noEmit` and `pnpm build` MUST pass with 0 errors.
- Dark-first + Light theme toggle (`data-theme="dark" | "light"`), English default + Turkish (`tr`) i18n.
- All frontend unit/component tests MUST pass 100% offline inside headless Podman via `pnpm test -- --run`.
- Heavy compilation/test/bundle runs MAY be offloaded to Google Colab via `./scripts/colab-build.sh` (CPU runtime default, strict <= 2 compute units/hour cap: only `cpu` or `t4` allowed, never `L4`/`G4`/`A100`/`H100`/`TPU`; VM MUST be stopped immediately after each run). Local execution remains strictly inside Podman (`./scripts/podman-dev.sh`).

## Review Focus

1. Closing a split pane or tab MUST call `ipc.sshDisconnect(sessionId)` for every leaf pane in that subtree so no backend SSH handles leak.
2. When `WebglAddon` throws or fails to acquire a WebGL2 context (e.g., software rendering in Podman), `TerminalPane` MUST catch and fall back to the default Canvas renderer without crashing.
3. Resizing the sidebar or split-pane divider MUST trigger `FitAddon.fit()` and a debounced `ipc.sshResize(sessionId, cols, rows)`.
4. Switching language (`en` <-> `tr`) or theme (`dark` <-> `light`) MUST preserve all live terminal sessions and xterm buffers without unmounting or reconnecting.
5. Rapid double-click on a Host "Connect" button MUST be guarded (`connecting` state per pane/action) so duplicate SSH sessions are never spawned.

---

## File Structure

| File | Responsibility |
| :--- | :--- |
| `package.json` | Add `@xterm/xterm`, `@xterm/addon-fit`, `@xterm/addon-webgl`, `react-resizable-panels`. |
| `src/lib/ipc.ts` | Typed `SolariusIpc` interface, Tauri `invoke`/`Channel` implementation, and `setIpcClient` test hook. |
| `src/stores/vaultStore.ts` | Vault lock state, hosts, groups, keys CRUD actions, FIDO2 enrollment state. |
| `src/stores/workspaceStore.ts` | Multi-tab state, binary-tree `SplitNode` (`splitPane`, `closePane`, `setActivePane`), active `sessionId` mapping. |
| `src/stores/settingsStore.ts` | Theme (`dark`/`light`), language (`en`/`tr`), terminal font family/size. |
| `src/components/vault/VaultLockScreen.tsx` & `VaultSetupModal.tsx` & `RecoveryKeyModal.tsx` | First-run vault creation, unlock (password + YubiKey touch prompt + recovery unlock), recovery key display. |
| `src/components/layout/AppShell.tsx` & `Sidebar.tsx` | Collapsible Termius-style sidebar (`Hosts`, `Keychain`, `SFTP`, `Settings`, `Lock`). |
| `src/components/hosts/HostList.tsx`, `HostModal.tsx`, `GroupModal.tsx` | Searchable host/group tree, Connect action (double-click guarded), Host/Group CRUD. |
| `src/components/keychain/KeychainView.tsx` & `KeyModal.tsx` | SSH Private Key import, FIDO2 SK key registration, Agent entry CRUD. |
| `src/components/terminal/WorkspaceTabs.tsx`, `SplitPaneNode.tsx`, `TerminalPane.tsx`, `HostKeyModal.tsx` | Tabs, `react-resizable-panels` split tree, xterm.js + WebGL fallback + TOFU/MITM modal. |
| `src/components/settings/SettingsView.tsx` | Theme, language (`en`/`tr`), font size, auto-lock, and YubiKey 2FA enrollment controls. |
| `src/i18n/locales/en.json` & `tr.json` | Complete UI translations for all views and error states. |

---

### Task 1: Typed IPC Client & Zustand Stores (`vaultStore`, `workspaceStore`, `settingsStore`)

**Files:**
- Modify: `package.json` (add `@xterm/xterm`, `@xterm/addon-fit`, `@xterm/addon-webgl`, `react-resizable-panels`)
- Create: `src/lib/ipc.ts`
- Create: `src/stores/vaultStore.ts`
- Create: `src/stores/workspaceStore.ts`
- Create: `src/stores/settingsStore.ts`
- Test: `src/stores/workspaceStore.test.ts`

**Interfaces:**
- Produces:
  - `SolariusIpc` & `ipc` singleton in `src/lib/ipc.ts`
  - `SplitNode` (`{ type: 'leaf'; paneId: string; hostId?: string; sessionId?: string; status: PaneStatus } | { type: 'split'; id: string; direction: 'horizontal' | 'vertical'; first: SplitNode; second: SplitNode }`)
  - `useWorkspaceStore`: `openTab(hostId)`, `splitPane(paneId, direction)`, `closePane(tabId, paneId)`, `closeTab(tabId)`

- [ ] **Step 1: Write failing unit tests in `src/stores/workspaceStore.test.ts` (including Review Focus items #1 and #5)**

```ts
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { useWorkspaceStore } from './workspaceStore';
import { setIpcClient } from '../lib/ipc';

describe('workspaceStore', () => {
  const disconnectMock = vi.fn().mockResolvedValue(undefined);

  beforeEach(() => {
    disconnectMock.mockClear();
    setIpcClient({ sshDisconnect: disconnectMock } as never);
    useWorkspaceStore.setState({ tabs: [], activeTabId: null });
  });

  it('closing a split tab disconnects every leaf session in its subtree', async () => {
    const store = useWorkspaceStore.getState();
    const tabId = store.openTab('host-1');
    const firstPaneId = useWorkspaceStore.getState().tabs[0].root.type === 'leaf'
      ? useWorkspaceStore.getState().tabs[0].root.paneId : '';
    store.setPaneSession(firstPaneId, 'sess-1');
    const secondPaneId = store.splitPane(firstPaneId, 'horizontal');
    store.setPaneSession(secondPaneId!, 'sess-2');

    await store.closeTab(tabId);
    expect(disconnectMock).toHaveBeenCalledWith('sess-1');
    expect(disconnectMock).toHaveBeenCalledWith('sess-2');
  });

  it('blocks duplicate connect calls while pane status is connecting', () => {
    const store = useWorkspaceStore.getState();
    store.openTab('host-1');
    const paneId = (useWorkspaceStore.getState().tabs[0].root as { paneId: string }).paneId;
    expect(store.tryBeginConnect(paneId)).toBe(true);
    expect(store.tryBeginConnect(paneId)).toBe(false);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `./scripts/podman-dev.sh run pnpm test -- --run src/stores/workspaceStore.test.ts`
Expected: FAIL (`workspaceStore` not found).

- [ ] **Step 3: Install new frontend packages inside Podman**

Run `SOLARIUS_NET=1 ./scripts/podman-dev.sh run pnpm add @xterm/xterm @xterm/addon-fit @xterm/addon-webgl react-resizable-panels`.

- [ ] **Step 4: Implement `src/lib/ipc.ts`, `vaultStore.ts`, `workspaceStore.ts`, `settingsStore.ts`**

Ensure `closePane` and `closeTab` traverse the `SplitNode` subtree, collect all non-empty `sessionId`s, and invoke `ipc.sshDisconnect(sessionId)`.

- [ ] **Step 5: Run tests to verify they pass**

Run: `./scripts/podman-dev.sh run pnpm test -- --run src/stores/workspaceStore.test.ts`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add package.json pnpm-lock.yaml src/lib/ipc.ts src/stores/
git commit -m "feat: add typed Tauri IPC client and Zustand stores"
```

---

### Task 2: Vault Lock/Unlock, First-Run Setup & Recovery Key Screens

**Files:**
- Create: `src/components/vault/VaultLockScreen.tsx`
- Create: `src/components/vault/VaultSetupModal.tsx`
- Create: `src/components/vault/RecoveryKeyModal.tsx`
- Modify: `src/i18n/locales/en.json` & `tr.json`
- Test: `src/components/vault/VaultLockScreen.test.tsx`

**Interfaces:**
- Consumes: `useVaultStore` (`status`, `createVault`, `unlockWithPassword`, `unlockWithRecovery`)

- [ ] **Step 1: Write failing component tests in `src/components/vault/VaultLockScreen.test.tsx`**

```tsx
it('shows FIDO2 touch prompt when vault requires hardware key and allows switching to recovery key', async () => {
  // Mock vault status { exists: true, locked: true, fido2Enabled: true }
  // Submit password -> verify "Touch your YubiKey..." status shown.
  // Click "Use Recovery Key" -> verify recovery input appears and submits unlockWithRecovery.
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `./scripts/podman-dev.sh run pnpm test -- --run src/components/vault/VaultLockScreen.test.tsx`
Expected: FAIL.

- [ ] **Step 3: Implement `VaultLockScreen.tsx`, `VaultSetupModal.tsx`, `RecoveryKeyModal.tsx`, and i18n keys**

Include clear error differentiation for wrong password vs missing/failed YubiKey, and a copy-once warning on `RecoveryKeyModal`.

- [ ] **Step 4: Run test to verify it passes**

Run: `./scripts/podman-dev.sh run pnpm test -- --run src/components/vault/VaultLockScreen.test.tsx`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/components/vault/ src/i18n/
git commit -m "feat: add vault setup, lock/unlock, FIDO2 touch, and recovery screens"
```

---

### Task 3: Termius-Style AppShell, Sidebar, Host/Group Manager, Keychain & Settings

**Files:**
- Create: `src/components/layout/AppShell.tsx`
- Create: `src/components/layout/Sidebar.tsx`
- Create: `src/components/hosts/HostList.tsx`
- Create: `src/components/hosts/HostModal.tsx`
- Create: `src/components/hosts/GroupModal.tsx`
- Create: `src/components/keychain/KeychainView.tsx`
- Create: `src/components/keychain/KeyModal.tsx`
- Create: `src/components/settings/SettingsView.tsx`
- Modify: `src/App.tsx`
- Test: `src/components/hosts/HostList.test.tsx`

**Interfaces:**
- Consumes: `useVaultStore`, `useWorkspaceStore`, `useSettingsStore`

- [ ] **Step 1: Write failing component test in `src/components/hosts/HostList.test.tsx`**

```tsx
it('filters hosts by search query and opens terminal tab on Connect', () => {
  // Render HostList with 2 hosts ("prod-api", "staging-db").
  // Type "prod" into search -> only "prod-api" visible.
  // Click Connect -> workspaceStore.openTab called with prod-api id.
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `./scripts/podman-dev.sh run pnpm test -- --run src/components/hosts/HostList.test.tsx`
Expected: FAIL.

- [ ] **Step 3: Implement `AppShell`, `Sidebar`, `HostList`/`HostModal`/`GroupModal`, `KeychainView`/`KeyModal`, `SettingsView`, and wire `App.tsx`**

Keep active terminal workspace mounted (hidden via CSS `hidden` rather than unmounting) when switching sidebar views (`Hosts`, `Keychain`, `SFTP`, `Settings`) so live SSH connections and xterm buffers persist across navigation, theme changes, and language switches.

- [ ] **Step 4: Run test to verify it passes**

Run: `./scripts/podman-dev.sh run pnpm test -- --run src/components/hosts/HostList.test.tsx`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/components/layout/ src/components/hosts/ src/components/keychain/ src/components/settings/ src/App.tsx
git commit -m "feat: implement Termius-style shell, host/group manager, keychain, and settings"
```

---

### Task 4: Multi-Tab Split-Pane `@xterm/xterm` Terminal & TOFU Fingerprint Modal

**Files:**
- Create: `src/components/terminal/WorkspaceTabs.tsx`
- Create: `src/components/terminal/SplitPaneNode.tsx`
- Create: `src/components/terminal/TerminalPane.tsx`
- Create: `src/components/terminal/HostKeyModal.tsx`
- Modify: `src/components/layout/AppShell.tsx` (mount `WorkspaceTabs`)
- Test: `src/components/terminal/TerminalPane.test.tsx`

**Interfaces:**
- Consumes: `useWorkspaceStore`, `useSettingsStore`, `ipc.sshConnect`, `ipc.sshSendInput`, `ipc.sshResize`, `ipc.sshAcceptHostKey`

- [ ] **Step 1: Write failing tests in `src/components/terminal/TerminalPane.test.tsx` (including Review Focus items #2, #3, #4)**

```tsx
it('falls back to Canvas renderer when WebglAddon throws', () => {
  // Mock WebglAddon constructor to throw Error('WebGL2 unavailable').
  // Render TerminalPane -> does not throw, still attaches FitAddon and connects.
});

it('debounces sshResize on container ResizeObserver and preserves terminal on language switch', () => {
  // Trigger ResizeObserver callback -> FitAddon.fit() called and sshResize invoked with new cols/rows.
  // Switch i18n language 'en' -> 'tr' -> sshConnect is NOT called a second time.
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `./scripts/podman-dev.sh run pnpm test -- --run src/components/terminal/TerminalPane.test.tsx`
Expected: FAIL.

- [ ] **Step 3: Implement `WorkspaceTabs`, `SplitPaneNode`, `TerminalPane`, `HostKeyModal`**

Use `react-resizable-panels` (`PanelGroup`, `Panel`, `PanelResizeHandle`) recursively for `SplitPaneNode`. In `TerminalPane`, wrap `new WebglAddon()` in `try/catch`, observe container resize via `ResizeObserver` with a 75ms debounce for `FitAddon.fit()` + `ipc.sshResize`, and render `HostKeyModal` on `HostKeyPrompt` events (with distinct styling for unknown host approval vs MITM mismatch error).

- [ ] **Step 4: Run full frontend test suite, `tsc --noEmit`, and `pnpm build` inside Podman**

Run: `./scripts/podman-dev.sh run pnpm test -- --run && ./scripts/podman-dev.sh run pnpm exec tsc --noEmit && ./scripts/podman-dev.sh run pnpm build`
Expected: PASS (all tests pass, 0 TS errors, production bundle builds cleanly).

- [ ] **Step 5: Commit**

```bash
git add src/components/terminal/ src/components/layout/AppShell.tsx
git commit -m "feat: add split-pane xterm.js workspace with WebGL fallback and TOFU modal"
```
