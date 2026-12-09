# Phase 1: Podman Dev Environment & Tauri v2 Scaffold Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Establish a 100% isolated rootless Podman development container and a working Tauri v2 + React 19 + TypeScript + Tailwind v4 + i18next (`en`/`tr`) application skeleton.

**Architecture:** All toolchains (Rust 1.84+, Node 22, pnpm, GTK/WebKitGTK, libudev/hidapi) live inside a Fedora 41 Podman image (`Containerfile`), invoked via `./scripts/podman-dev.sh` with `--userns=keep-id` and named cache volumes. The Tauri v2 backend exposes an `app_info` health command and `SolariusError` boundary, while the React frontend initializes Tailwind CSS v4, Dark/Light CSS variables, and `en`/`tr` localization.

**Tech Stack:** Podman 5+, Fedora 41, Bash, Rust (edition 2021, MSRV 1.82+), Tauri v2, React 19, TypeScript (strict), Vite, Tailwind CSS v4, Vitest, i18next.

**Spec:** [2026-12-09-solarius-spec.md](../specs/2026-12-09-solarius-spec.md)

## Global Constraints

- Host OS MUST remain 100% clean: NO Rust, Cargo, Node.js, pnpm, or GTK/WebKit dev packages installed on the host.
- Every build, test, lint, format, and Tauri command MUST run inside Podman via `./scripts/podman-dev.sh run <cmd>` (except Task 1 which builds and verifies `podman-dev.sh` itself).
- Rootless Podman MUST use `--userns=keep-id` so workspace files keep host UID/GID.
- Persistent named volumes: `solarius-cargo-registry`, `solarius-cargo-git`, `solarius-target-cache`, `solarius-pnpm-store`.
- Rust edition `2021`, MSRV `1.82+`, `cargo clippy --all-targets -- -D warnings` clean.
- TypeScript `strict: true`; `en` default + `tr` Turkish i18n; Dark-first + Light theme toggle.
- All tests MUST pass 100% offline inside headless Podman.
- Heavy compilation/test/bundle runs MAY be offloaded to Google Colab via `./scripts/colab-build.sh` (CPU runtime default, strict <= 2 compute units/hour cap: only `cpu` or `t4` allowed, never `L4`/`G4`/`A100`/`H100`/`TPU`; VM MUST be stopped immediately via `trap ... EXIT` after each run). Local execution remains strictly inside Podman.

## Review Focus

1. Rootless UID/GID file ownership mismatch when creating files inside the container (`stat -c '%u:%g'` must match host `id -u`:`id -g`).
2. Missing `WAYLAND_DISPLAY` or `DISPLAY` env vars in `./scripts/podman-dev.sh gui` mode must fail fast with an actionable error instead of launching a broken container.
3. Passing `--yubikey` to `./scripts/podman-dev.sh gui` when no `/dev/hidraw*` devices exist must warn and continue instead of failing `podman run`.
4. Stale permissions or lockfiles across `solarius-target-cache` named volume rebuilds must remain writable by the `--userns=keep-id` user.
5. Invalid or unreadable `SOLARIUS_VAULT_PATH` environment override in `AppState::resolve_vault_path` must return `SolariusError::InvalidConfig` rather than panicking.
6. `./scripts/colab-build.sh` MUST reject disallowed accelerators (`A100`, `H100`, `L4`, `G4`, `v6e1`, or unrecognized values) BEFORE invoking `colab new`, and wire `trap ... EXIT` to `colab stop`.

---

## File Structure

| File | Responsibility |
| :--- | :--- |
| `Containerfile` | Fedora 41 image with Rust, Node 22, pnpm, Tauri v2 CLI, WebKitGTK 4.1, hidapi/udev. |
| `scripts/podman-dev.sh` | Wrapper CLI (`build`, `run`, `gui [--yubikey]`, `clean-cache`). |
| `scripts/test-podman-dev.sh` | Automated shell verification for UID/GID ownership, cache mounts, and gui/yubikey arg guards. |
| `scripts/colab-build.sh` | Google Colab remote build wrapper (`cpu`/`t4` <= 2 CU/hr allowlist, workspace sync, `EXIT` trap `colab stop`). |
| `scripts/test-colab-build.sh` | Automated shell verification for Colab `--dry-run`, budget allowlist, and disallowed accelerator rejection. |
| `src-tauri/Cargo.toml` | Rust crate manifest (`tauri = "2"`, `serde`, `thiserror`, `tokio`). |
| `src-tauri/tauri.conf.json` | Tauri v2 window, bundle (`deb`, `rpm`, `appimage`), and security config. |
| `src-tauri/capabilities/default.json` | Tauri v2 default window/dialog/core permissions. |
| `src-tauri/build.rs` | `tauri_build::build()`. |
| `src-tauri/src/error.rs` | `SolariusError` enum (`Serialize` for Tauri IPC). |
| `src-tauri/src/state.rs` | `AppState` with `vault_path: PathBuf` resolution (`SOLARIUS_VAULT_PATH` or `app_data_dir`). |
| `src-tauri/src/commands/app.rs` | `app_info() -> Result<AppInfo, SolariusError>` IPC command. |
| `src-tauri/src/lib.rs` & `main.rs` | Tauri builder wiring `AppState` and `commands::app::app_info`. |
| `package.json`, `tsconfig.json`, `vite.config.ts`, `vitest.config.ts` | Frontend build, strict TS, Tailwind v4, Vitest configuration. |
| `src/i18n/index.ts`, `src/i18n/locales/en.json`, `src/i18n/locales/tr.json` | `i18next` setup with `en` default and `tr` translations. |
| `src/lib/theme.ts`, `src/index.css` | CSS variable Dark/Light theme tokens and `applyTheme(mode)` helper. |
| `src/App.tsx`, `src/main.tsx` | Minimal root shell rendering app title, theme/language smoke controls, and `app_info` status. |

---

### Task 1: Podman Containerfile & `./scripts/podman-dev.sh` Isolation Harness

**Files:**
- Create: `Containerfile`
- Create: `scripts/podman-dev.sh`
- Create: `scripts/test-podman-dev.sh`

**Interfaces:**
- Produces: CLI `./scripts/podman-dev.sh {build|run <cmd...>|gui [--yubikey] [cmd...]|clean-cache}`

- [ ] **Step 1: Write the failing shell verification script `scripts/test-podman-dev.sh`**

```bash
#!/usr/bin/env bash
set -euo pipefail

# 1. Headless run keeps host UID/GID on newly created file
./scripts/podman-dev.sh run touch /workspace/.podman-uid-test
OWNERSHIP="$(stat -c '%u:%g' /home/flaouve/Projects/Solarius/.podman-uid-test)"
EXPECTED="$(id -u):$(id -g)"
rm -f /home/flaouve/Projects/Solarius/.podman-uid-test
test "$OWNERSHIP" = "$EXPECTED"

# 2. Toolchain versions inside container
./scripts/podman-dev.sh run rustc --version | grep -E "1\.(8[2-9]|9[0-9])"
./scripts/podman-dev.sh run node --version | grep -E "^v22\."
./scripts/podman-dev.sh run pnpm --version

# 3. GUI guard fails cleanly when neither WAYLAND_DISPLAY nor DISPLAY is set
if env -u WAYLAND_DISPLAY -u DISPLAY ./scripts/podman-dev.sh gui --dry-run 2>/dev/null; then
  echo "Expected gui without display to fail" >&2
  exit 1
fi

# 4. --yubikey dry-run succeeds even if no /dev/hidraw* exists
WAYLAND_DISPLAY=wayland-0 ./scripts/podman-dev.sh gui --yubikey --dry-run | grep -q "solarius-dev"
```

- [ ] **Step 2: Run verification script to confirm it fails**

Run: `bash scripts/test-podman-dev.sh`
Expected: FAIL (`./scripts/podman-dev.sh: No such file or directory`).

- [ ] **Step 3: Create `Containerfile`**

Use `fedora:41`, install `gcc`, `gcc-c++`, `make`, `pkgconf-pkg-config`, `webkit2gtk4.1-devel`, `gtk3-devel`, `librsvg2-devel`, `libudev-devel`, `hidapi-devel`, `openssl-devel`, `patchelf`, `fuse`, `nodejs` (22.x via NodeSource or Fedora module), `corepack` (`pnpm`), `curl`, `git`. Install `rustup` non-interactively with `1.84.0` (or `stable` >= `1.82`), `clippy`, `rustfmt`, and `tauri-cli` (`^2`) into `/opt/rust` (`RUSTUP_HOME=/opt/rust/rustup`, `CARGO_HOME=/opt/rust/cargo` with `chmod -R a+rX /opt/rust` and `0777` cache dirs `/cache/cargo-registry`, `/cache/cargo-git`, `/cache/target`, `/cache/pnpm-store`). Set `WORKDIR /workspace`.

- [ ] **Step 4: Create `scripts/podman-dev.sh` (`chmod +x`)**

Implement subcommands:
- `build`: `podman build -t solarius-dev:latest -f Containerfile .` and create volumes `solarius-cargo-registry`, `solarius-cargo-git`, `solarius-target-cache`, `solarius-pnpm-store`.
- `run <cmd...>`: `podman run --rm --userns=keep-id -v "$ROOT:/workspace:Z"` + 4 cache volume mounts (`CARGO_HOME=/cache/cargo`, `CARGO_TARGET_DIR=/cache/target`, `PNPM_STORE_PATH=/cache/pnpm-store`) + `--network=none` unless `SOLARIUS_NET=1` is set.
- `gui [--yubikey] [--dry-run] [cmd...]`: Require `WAYLAND_DISPLAY` or `DISPLAY` (exit 1 with clear message if both unset). Forward `WAYLAND_DISPLAY` + `$XDG_RUNTIME_DIR/$WAYLAND_DISPLAY` or `DISPLAY` + `/tmp/.X11-unix`, plus `/dev/dri`. If `--yubikey`, loop `/dev/hidraw*` and add `--device` for each existing node, or print a warning if none found. If `--dry-run`, print the `podman run` command and exit 0.
- `clean-cache`: `podman volume rm -f solarius-cargo-registry solarius-cargo-git solarius-target-cache solarius-pnpm-store`.

- [ ] **Step 5: Build image and run `scripts/test-podman-dev.sh`**

Run: `./scripts/podman-dev.sh build && bash scripts/test-podman-dev.sh`
Expected: PASS (all 4 checks pass, `.podman-uid-test` matches host UID:GID).

- [ ] **Step 6: Commit**

```bash
git add Containerfile scripts/podman-dev.sh scripts/test-podman-dev.sh
git commit -m "chore: add rootless Podman dev container and wrapper script"
```

---

### Task 2: Tauri v2 + Rust Backend Scaffold

**Files:**
- Create: `src-tauri/Cargo.toml`
- Create: `src-tauri/build.rs`
- Create: `src-tauri/tauri.conf.json`
- Create: `src-tauri/capabilities/default.json`
- Create: `src-tauri/src/error.rs`
- Create: `src-tauri/src/state.rs`
- Create: `src-tauri/src/commands/mod.rs`
- Create: `src-tauri/src/commands/app.rs`
- Create: `src-tauri/src/lib.rs`
- Create: `src-tauri/src/main.rs`

**Interfaces:**
- Produces:
  - `SolariusError` in `src-tauri/src/error.rs` (`InvalidConfig(String)`, `Io(String)`, `Internal(String)`, implementing `serde::Serialize`)
  - `AppState::resolve_vault_path(env_override: Option<&str>, app_data_dir: &Path) -> Result<PathBuf, SolariusError>` in `src-tauri/src/state.rs`
  - `AppInfo { name: String, version: String, vault_path: String }` and `#[tauri::command] pub fn app_info(state: State<'_, AppState>) -> Result<AppInfo, SolariusError>` in `src-tauri/src/commands/app.rs`

- [ ] **Step 1: Write failing unit tests in `src-tauri/src/state.rs` and `src-tauri/src/commands/app.rs`**

```rust
#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    #[test]
    fn resolve_vault_path_uses_default_when_env_none() {
        let dir = PathBuf::from("/tmp/solarius-data");
        let resolved = AppState::resolve_vault_path(None, &dir).unwrap();
        assert_eq!(resolved, dir.join("default.solarius"));
    }

    #[test]
    fn resolve_vault_path_rejects_empty_or_dir_override() {
        let dir = PathBuf::from("/tmp/solarius-data");
        assert!(matches!(
            AppState::resolve_vault_path(Some("   "), &dir),
            Err(SolariusError::InvalidConfig(_))
        ));
        assert!(matches!(
            AppState::resolve_vault_path(Some("/tmp/"), &dir),
            Err(SolariusError::InvalidConfig(_))
        ));
    }
}
```

- [ ] **Step 2: Run `cargo test` inside Podman to verify it fails**

Run: `./scripts/podman-dev.sh run cargo test --manifest-path src-tauri/Cargo.toml`
Expected: FAIL (manifest / modules do not exist yet).

- [ ] **Step 3: Create `src-tauri/Cargo.toml`, `build.rs`, `tauri.conf.json`, `capabilities/default.json`**

Configure `tauri = { version = "2", features = [] }`, `tauri-build = "2"`, `serde = { version = "1", features = ["derive"] }`, `serde_json = "1"`, `thiserror = "2"`, `tokio = { version = "1", features = ["full"] }`. Set `tauri.conf.json` productName `"Solarius"`, identifier `"dev.solarius.app"`, `frontendDist: "../dist"`, `devUrl: "http://localhost:1420"`, `bundle.targets: ["deb", "rpm", "appimage"]`. (Run `SOLARIUS_NET=1 ./scripts/podman-dev.sh run cargo fetch --manifest-path src-tauri/Cargo.toml` once to populate `solarius-cargo-registry`.)

- [ ] **Step 4: Implement `error.rs`, `state.rs`, `commands/app.rs`, `lib.rs`, `main.rs`**

Implement `SolariusError` with `thiserror::Error` and custom `Serialize` returning `{ kind, message }`. Implement `AppState::resolve_vault_path` validating non-empty path and non-trailing-slash directory path. Implement `app_info` returning `env!("CARGO_PKG_NAME")`, `env!("CARGO_PKG_VERSION")`, and `vault_path`.

- [ ] **Step 5: Run `cargo test` and `cargo clippy` offline inside Podman**

Run: `./scripts/podman-dev.sh run cargo test --manifest-path src-tauri/Cargo.toml && ./scripts/podman-dev.sh run cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings`
Expected: PASS (2 passed, 0 warnings).

- [ ] **Step 6: Commit**

```bash
git add src-tauri/
git commit -m "feat: scaffold Tauri v2 backend with AppState and app_info"
```

---

### Task 3: React 19 + TypeScript + Tailwind v4 + i18next (`en`/`tr`) + Theme Scaffold

**Files:**
- Create: `package.json`
- Create: `tsconfig.json`
- Create: `vite.config.ts`
- Create: `vitest.config.ts`
- Create: `index.html`
- Create: `src/index.css`
- Create: `src/lib/theme.ts`
- Create: `src/i18n/index.ts`
- Create: `src/i18n/locales/en.json`
- Create: `src/i18n/locales/tr.json`
- Create: `src/App.tsx`
- Create: `src/main.tsx`
- Test: `src/App.test.tsx`

**Interfaces:**
- Produces:
  - `ThemeMode = 'dark' | 'light'` and `applyTheme(mode: ThemeMode): void` in `src/lib/theme.ts`
  - `SupportedLanguage = 'en' | 'tr'` and configured `i18n` instance in `src/i18n/index.ts`

- [ ] **Step 1: Write failing test `src/App.test.tsx`**

```tsx
import { render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect } from 'vitest';
import App from './App';
import './i18n';

describe('App scaffold', () => {
  it('renders Solarius in English by default and switches to Turkish', async () => {
    render(<App />);
    expect(screen.getByText('Solarius')).toBeInTheDocument();
    expect(screen.getByText(/Local SSH Workspace/i)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /TR/i }));
    expect(await screen.findByText(/Yerel SSH Çalışma Alanı/i)).toBeInTheDocument();
  });

  it('toggles data-theme between dark and light', () => {
    render(<App />);
    expect(document.documentElement.dataset.theme).toBe('dark');
    fireEvent.click(screen.getByRole('button', { name: /theme/i }));
    expect(document.documentElement.dataset.theme).toBe('light');
  });
});
```

- [ ] **Step 2: Run `pnpm test` inside Podman to verify it fails**

Run: `./scripts/podman-dev.sh run pnpm test -- --run`
Expected: FAIL (`package.json` missing).

- [ ] **Step 3: Create `package.json`, `tsconfig.json`, `vite.config.ts`, `vitest.config.ts`, `index.html`**

Include `react@^19`, `react-dom@^19`, `@tauri-apps/api@^2`, `i18next`, `react-i18next`, `lucide-react`, `zustand`, `tailwindcss@^4`, `@tailwindcss/vite`, `vitest`, `@testing-library/react`, `@testing-library/jest-dom`, `jsdom`, `typescript`. Fetch npm deps once with `SOLARIUS_NET=1 ./scripts/podman-dev.sh run pnpm install`.

- [ ] **Step 4: Implement `src/index.css`, `src/lib/theme.ts`, `src/i18n/*`, `src/App.tsx`, `src/main.tsx`**

Define `--bg-primary`, `--bg-secondary`, `--text-primary`, `--accent` CSS variables under `:root[data-theme="dark"]` and `:root[data-theme="light"]`. Default `applyTheme('dark')` on mount and `en` in `i18next`.

- [ ] **Step 5: Run `pnpm test`, `tsc --noEmit`, and `pnpm build` offline inside Podman**

Run: `./scripts/podman-dev.sh run pnpm test -- --run && ./scripts/podman-dev.sh run pnpm exec tsc --noEmit && ./scripts/podman-dev.sh run pnpm build`
Expected: PASS (2 tests passed, 0 TS errors, `dist/` built).

- [ ] **Step 6: Commit**

```bash
git add package.json pnpm-lock.yaml tsconfig.json vite.config.ts vitest.config.ts index.html src/
git commit -m "feat: scaffold React 19, Tailwind v4, i18next (en/tr), and theme toggle"
```

---

### Task 4: Tauri IPC Smoke Verification & Headless Bundle Check

**Files:**
- Modify: `src/App.tsx` (invoke `app_info` gracefully when running under Tauri runtime)
- Test: `src-tauri/src/lib.rs` (add `tauri::test::mock_builder` test for `app_info`)

**Interfaces:**
- Consumes: `app_info` from `src-tauri/src/commands/app.rs`

- [ ] **Step 1: Write failing Tauri command integration test in `src-tauri/src/lib.rs`**

```rust
#[cfg(test)]
mod tests {
    use super::*;
    use tauri::Manager;

    #[test]
    fn app_info_command_returns_package_metadata() {
        let app = tauri::test::mock_builder()
            .manage(AppState::new(std::path::PathBuf::from("/tmp/test.solarius")))
            .invoke_handler(tauri::generate_handler![commands::app::app_info])
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .unwrap();
        let state = app.state::<AppState>();
        let info = commands::app::app_info(state).unwrap();
        assert_eq!(info.name, "solarius");
        assert!(info.vault_path.ends_with("test.solarius"));
    }
}
```

- [ ] **Step 2: Run test to verify it fails**

Run: `./scripts/podman-dev.sh run cargo test --manifest-path src-tauri/Cargo.toml app_info_command`
Expected: FAIL (`AppState::new` not defined or test feature missing).

- [ ] **Step 3: Add `tauri = { version = "2", features = ["test"] }` in `[dev-dependencies]` and `AppState::new`**

Ensure `AppState::new(vault_path: PathBuf)` exists and `commands::app::app_info` is registered in `tauri::generate_handler!`.

- [ ] **Step 4: Run full Rust + Frontend + `cargo tauri build --no-bundle` check inside Podman**

Run: `./scripts/podman-dev.sh run cargo test --manifest-path src-tauri/Cargo.toml && ./scripts/podman-dev.sh run pnpm test -- --run && ./scripts/podman-dev.sh run pnpm tauri build --no-bundle`
Expected: PASS (all tests pass and release binary compiles inside Podman).

- [ ] **Step 5: Commit**

```bash
git add src-tauri/ src/App.tsx
git commit -m "test: verify Tauri app_info IPC and headless release build in Podman"
```

---

### Task 5: Google Colab Remote Build Wrapper (`./scripts/colab-build.sh`) with <= 2 CU/hr Guardrails

**Files:**
- Create: `scripts/colab-build.sh`
- Create: `scripts/test-colab-build.sh`

**Interfaces:**
- Produces: CLI `./scripts/colab-build.sh [--runtime cpu|t4] [--session <name>] [--auth adc|oauth2] [--download-bundle] [--dry-run] -- <cmd...>`

- [ ] **Step 1: Write failing shell verification script `scripts/test-colab-build.sh`**

```bash
#!/usr/bin/env bash
set -euo pipefail

# 1. Default runtime is CPU (no --gpu or --tpu flag) and includes EXIT teardown trap
OUT="$(./scripts/colab-build.sh --dry-run -- cargo test --manifest-path src-tauri/Cargo.toml)"
echo "$OUT" | grep -q "colab --auth=adc new -s solarius-build"
if echo "$OUT" | grep -qE -- "--gpu|--tpu"; then
  echo "Default CPU runtime must not pass --gpu or --tpu" >&2
  exit 1
fi
echo "$OUT" | grep -q "colab --auth=adc stop -s solarius-build"

# 2. --runtime t4 passes --gpu T4
./scripts/colab-build.sh --runtime t4 --dry-run -- cargo check | grep -q -- "--gpu T4"

# 3. Disallowed accelerators (> 2 CU/hr or TPU) fail before allocating a VM
for bad in a100 A100 h100 l4 g4 v6e1 unknown; do
  if ./scripts/colab-build.sh --runtime "$bad" --dry-run -- cargo check 2>/dev/null; then
    echo "Expected runtime '$bad' to be rejected" >&2
    exit 1
  fi
done
```

- [ ] **Step 2: Run verification script to confirm it fails**

Run: `bash scripts/test-colab-build.sh`
Expected: FAIL (`./scripts/colab-build.sh: No such file or directory`).

- [ ] **Step 3: Create `scripts/colab-build.sh` (`chmod +x`)**

Implement:
- Strict allowlist parsing: `--runtime cpu` (default, empty accelerator flags) or `--runtime t4` (`--gpu T4`). Any other `--runtime` or `--tpu` exits `1` immediately with a clear `<= 2 CU/hr budget` error before calling `colab`.
- `--session <name>` (default `solarius-build`), `--auth adc|oauth2` (default `adc`), `--download-bundle`, `--dry-run`.
- `trap 'colab "--auth=$AUTH" stop -s "$SESSION" >/dev/null 2>&1 || true' EXIT` registered immediately before `colab new`.
- Workspace archive/upload (excluding `target/`, `node_modules/`, `.git/`), VM setup script installing Rust `>= 1.82`, Node 22, pnpm, and Tauri Linux dev packages (`libwebkit2gtk-4.1-dev`, `libgtk-3-dev`, `librsvg2-dev`, `libudev-dev`, `libhidapi-dev`, `patchelf`), running the requested command via `colab ssh -s "$SESSION" -- ...`, and optionally downloading `.deb`/`.rpm`/binary outputs to `dist-artifacts/` when `--download-bundle` is set.
- In `--dry-run` mode, print the exact `new`, `ssh`/build, and `stop` commands and exit `0`.

- [ ] **Step 4: Run `scripts/test-colab-build.sh`**

Run: `bash scripts/test-colab-build.sh`
Expected: PASS (all 3 checks pass).

- [ ] **Step 5: Commit**

```bash
git add scripts/colab-build.sh scripts/test-colab-build.sh
git commit -m "chore: add Google Colab remote build wrapper with <= 2 CU/hr guardrails"
```
