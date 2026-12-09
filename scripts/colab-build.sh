#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"

RUNTIME="cpu"
SESSION="solarius-build"
AUTH="adc"
DOWNLOAD_BUNDLE=0
DRY_RUN=0

usage() {
  cat >&2 <<'EOF'
Usage: ./scripts/colab-build.sh [options] -- <cmd...>

Options:
  --runtime cpu|t4      Compute runtime (default: cpu; max <= 2 CU/hr budget)
  --session <name>      Colab session name (default: solarius-build)
  --auth adc|oauth2     Colab CLI auth mode (default: adc)
  --download-bundle     Download .deb/.rpm/binary outputs to dist-artifacts/
  --dry-run             Print colab new, ssh/build, and stop commands without allocating a VM
  -h, --help            Show this help message
EOF
}

reject_budget_exceeded() {
  local detail="$1"
  echo "Error: $detail is forbidden by the <= 2 CU/hr budget. Allowed --runtime values: cpu, t4." >&2
  exit 1
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --runtime)
      if [[ $# -lt 2 ]]; then
        echo "Error: --runtime requires a value (cpu|t4)." >&2
        exit 1
      fi
      RUNTIME="$2"
      shift 2
      ;;
    --runtime=*)
      RUNTIME="${1#*=}"
      shift
      ;;
    --tpu|--tpu=*)
      reject_budget_exceeded "TPU ($1)"
      ;;
    --gpu|--gpu=*)
      reject_budget_exceeded "Direct --gpu flag ($1)"
      ;;
    --session)
      if [[ $# -lt 2 ]]; then
        echo "Error: --session requires a value." >&2
        exit 1
      fi
      SESSION="$2"
      shift 2
      ;;
    --session=*)
      SESSION="${1#*=}"
      shift
      ;;
    --auth)
      if [[ $# -lt 2 ]]; then
        echo "Error: --auth requires a value (adc|oauth2)." >&2
        exit 1
      fi
      AUTH="$2"
      shift 2
      ;;
    --auth=*)
      AUTH="${1#*=}"
      shift
      ;;
    --download-bundle)
      DOWNLOAD_BUNDLE=1
      shift
      ;;
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    --)
      shift
      break
      ;;
    -*)
      echo "Error: Unknown option '$1'." >&2
      usage
      exit 1
      ;;
    *)
      break
      ;;
  esac
done

ACCEL_ARGS=()
case "$RUNTIME" in
  cpu)
    ACCEL_ARGS=()
    ;;
  t4)
    ACCEL_ARGS=(--gpu T4)
    ;;
  *)
    reject_budget_exceeded "Runtime '$RUNTIME'"
    ;;
esac

case "$AUTH" in
  adc|oauth2)
    ;;
  *)
    echo "Error: Invalid --auth '$AUTH'. Expected 'adc' or 'oauth2'." >&2
    exit 1
    ;;
esac

if [[ -z "$SESSION" ]]; then
  echo "Error: --session cannot be empty." >&2
  exit 1
fi

if [[ $# -eq 0 ]]; then
  echo "Error: Build/test command required after '--'." >&2
  usage
  exit 1
fi

CMD=("$@")
CMD_QUOTED="$(printf '%q ' "${CMD[@]}")"
CMD_QUOTED="${CMD_QUOTED% }"

build_remote_script() {
  cat <<EOF
set -euo pipefail
mkdir -p /content/src
tar -xzf /content/src.tar.gz -C /content/src

export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq \
  build-essential \
  ca-certificates \
  curl \
  gnupg \
  pkg-config \
  libssl-dev \
  libwebkit2gtk-4.1-dev \
  libgtk-3-dev \
  librsvg2-dev \
  libudev-dev \
  libhidapi-dev \
  patchelf

NODE_MAJOR="\$(node -v 2>/dev/null | sed -E 's/^v([0-9]+).*/\1/' || echo 0)"
if [[ "\$NODE_MAJOR" -lt 22 ]]; then
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
  apt-get install -y -qq nodejs
fi

if ! command -v pnpm >/dev/null 2>&1; then
  npm install -g pnpm
fi

export RUSTUP_HOME="/root/.rustup"
export CARGO_HOME="/root/.cargo"
export PATH="\$CARGO_HOME/bin:\$PATH"

if ! command -v rustc >/dev/null 2>&1; then
  curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs \
    | sh -s -- -y --no-modify-path --default-toolchain stable --component clippy,rustfmt
fi

RUST_VER="\$(rustc --version | awk '{print \$2}')"
RUST_MAJOR="\$(echo "\$RUST_VER" | cut -d. -f1)"
RUST_MINOR="\$(echo "\$RUST_VER" | cut -d. -f2)"
if [[ "\$RUST_MAJOR" -lt 1 || ( "\$RUST_MAJOR" -eq 1 && "\$RUST_MINOR" -lt 82 ) ]]; then
  rustup toolchain install stable --component clippy,rustfmt
  rustup default stable
fi

if ! cargo tauri --version >/dev/null 2>&1; then
  cargo install tauri-cli --version "^2" --locked
fi

cd /content/src
${CMD_QUOTED}
EOF

  if [[ "$DOWNLOAD_BUNDLE" -eq 1 ]]; then
    cat <<'EOF'
mkdir -p /content/dist-artifacts
rm -f /content/dist-artifacts.tar.gz
if [[ -d /content/src/src-tauri/target/release ]]; then
  find /content/src/src-tauri/target/release -maxdepth 1 -type f -executable \
    -exec cp -t /content/dist-artifacts {} + 2>/dev/null || true
fi
if [[ -d /content/src/src-tauri/target/release/bundle ]]; then
  find /content/src/src-tauri/target/release/bundle -type f \( -name '*.deb' -o -name '*.rpm' -o -name '*.AppImage' \) \
    -exec cp -t /content/dist-artifacts {} + 2>/dev/null || true
fi
tar -czf /content/dist-artifacts.tar.gz -C /content/dist-artifacts .
EOF
  fi
}

if [[ "$DRY_RUN" -eq 1 ]]; then
  ARCHIVE_PREVIEW="/tmp/solarius-src.tar.gz"
  format_cmd() {
    printf '%q ' "$@"
  }
  remote_preview="$(build_remote_script)"
  indented_remote="${remote_preview//$'\n'/$'\n  '}"
  dry_output="$(cat <<EOF
$(format_cmd tar --exclude=.git --exclude=.worktrees --exclude=node_modules --exclude=target --exclude=dist-artifacts -czf "$ARCHIVE_PREVIEW" -C "$REPO_ROOT" .)
$(format_cmd colab "--auth=$AUTH" new -s "$SESSION" ${ACCEL_ARGS[@]+"${ACCEL_ARGS[@]}"})
$(format_cmd colab "--auth=$AUTH" upload -s "$SESSION" "$ARCHIVE_PREVIEW" /content/src.tar.gz)
$(format_cmd colab "--auth=$AUTH" ssh -s "$SESSION" -- bash -s)
  ${indented_remote}
EOF
)"
  if [[ "$DOWNLOAD_BUNDLE" -eq 1 ]]; then
    dry_output+=$'\n'"$(format_cmd colab "--auth=$AUTH" download -s "$SESSION" /content/dist-artifacts.tar.gz "$REPO_ROOT/dist-artifacts/dist-artifacts.tar.gz")"
  fi
  dry_output+=$'\n'"$(format_cmd colab "--auth=$AUTH" stop -s "$SESSION")"
  printf '%s\n' "$dry_output"
  exit 0
fi

if ! command -v colab >/dev/null 2>&1; then
  echo "Error: 'colab' CLI not found in PATH. Install with 'uv tool install google-colab-cli'." >&2
  exit 1
fi

ARCHIVE_PATH="$(mktemp /tmp/solarius-colab-XXXXXX.tar.gz)"
cleanup_archive() {
  rm -f "${ARCHIVE_PATH:-}"
}
trap cleanup_archive EXIT

tar --exclude=.git --exclude=.worktrees --exclude=node_modules --exclude=target --exclude=dist-artifacts \
  -czf "$ARCHIVE_PATH" -C "$REPO_ROOT" .

trap 'colab "--auth=$AUTH" stop -s "$SESSION" >/dev/null 2>&1 || true; cleanup_archive' EXIT
colab "--auth=$AUTH" new -s "$SESSION" ${ACCEL_ARGS[@]+"${ACCEL_ARGS[@]}"}

colab "--auth=$AUTH" upload -s "$SESSION" "$ARCHIVE_PATH" /content/src.tar.gz
build_remote_script | colab "--auth=$AUTH" ssh -s "$SESSION" -- bash -s

if [[ "$DOWNLOAD_BUNDLE" -eq 1 ]]; then
  mkdir -p "$REPO_ROOT/dist-artifacts"
  colab "--auth=$AUTH" download -s "$SESSION" /content/dist-artifacts.tar.gz "$REPO_ROOT/dist-artifacts/dist-artifacts.tar.gz"
  tar -xzf "$REPO_ROOT/dist-artifacts/dist-artifacts.tar.gz" -C "$REPO_ROOT/dist-artifacts"
  rm -f "$REPO_ROOT/dist-artifacts/dist-artifacts.tar.gz"
  echo "Saved build artifacts to $REPO_ROOT/dist-artifacts:"
  ls -lh "$REPO_ROOT/dist-artifacts"
fi
