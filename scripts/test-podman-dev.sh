#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$REPO_ROOT"

# 1. Headless run keeps host UID/GID on newly created file
./scripts/podman-dev.sh run touch /workspace/.podman-uid-test
OWNERSHIP="$(stat -c '%u:%g' "$REPO_ROOT/.podman-uid-test")"
EXPECTED="$(id -u):$(id -g)"
rm -f "$REPO_ROOT/.podman-uid-test"
test "$OWNERSHIP" = "$EXPECTED"

# 2. Toolchain versions inside container
./scripts/podman-dev.sh run rustc --version | grep -E "1\.(8[2-9]|9[0-9]|[1-9][0-9]{2,})"
./scripts/podman-dev.sh run node --version | grep -E "^v22\."
./scripts/podman-dev.sh run pnpm --version

# 3. GUI guard fails cleanly when neither WAYLAND_DISPLAY nor DISPLAY is set
if env -u WAYLAND_DISPLAY -u DISPLAY ./scripts/podman-dev.sh gui --dry-run 2>/dev/null; then
  echo "Expected gui without display to fail" >&2
  exit 1
fi

# 4. --yubikey dry-run succeeds even if no /dev/hidraw* exists and includes SELinux label=disable + /cache/xdg
GUI_DRY_OUT="$(WAYLAND_DISPLAY=wayland-0 ./scripts/podman-dev.sh gui --yubikey --dry-run)"
echo "$GUI_DRY_OUT" | grep -q "solarius-dev"
echo "$GUI_DRY_OUT" | grep -q "label=disable"
echo "$GUI_DRY_OUT" | grep -q "XDG_RUNTIME_DIR=/cache/xdg"
