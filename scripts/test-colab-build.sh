#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$REPO_ROOT"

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

# 4. Explicit --tpu flag is rejected before allocating a VM
if ./scripts/colab-build.sh --tpu v6e1 --dry-run -- cargo check 2>/dev/null; then
  echo "Expected --tpu to be rejected" >&2
  exit 1
fi

# 5. Custom session, oauth2 auth, and --download-bundle appear in dry-run output
OUT_CUSTOM="$(./scripts/colab-build.sh --session my-sess --auth oauth2 --download-bundle --dry-run -- pnpm tauri build)"
echo "$OUT_CUSTOM" | grep -q "colab --auth=oauth2 new -s my-sess"
echo "$OUT_CUSTOM" | grep -q "colab --auth=oauth2 ssh -s my-sess --"
echo "$OUT_CUSTOM" | grep -q "colab --auth=oauth2 download -s my-sess"
echo "$OUT_CUSTOM" | grep -q "colab --auth=oauth2 stop -s my-sess"

# 6. Invalid --auth and missing command fail cleanly
if ./scripts/colab-build.sh --auth invalid --dry-run -- cargo check 2>/dev/null; then
  echo "Expected invalid --auth to be rejected" >&2
  exit 1
fi

if ./scripts/colab-build.sh --dry-run 2>/dev/null; then
  echo "Expected missing command to fail" >&2
  exit 1
fi

echo "All colab-build.sh verification checks passed."
