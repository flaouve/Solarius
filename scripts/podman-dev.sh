#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
IMAGE="solarius-dev:latest"
VOLUMES=(
  solarius-cargo-registry
  solarius-cargo-git
  solarius-target-cache
  solarius-pnpm-store
)

usage() {
  cat >&2 <<'EOF'
Usage: ./scripts/podman-dev.sh <command> [options]

Commands:
  build                                 Build dev container image and create cache volumes
  run <cmd...>                          Run command headless in container (network disabled unless SOLARIUS_NET=1)
  gui [--yubikey] [--dry-run] [cmd...]  Run command with Wayland/X11 + DRI forwarding
  clean-cache                           Remove persistent Cargo/target/pnpm cache volumes
EOF
}

build_common_args() {
  PODMAN_ARGS=(
    --rm
    --userns=keep-id
    -v "$ROOT:/workspace:Z"
    -v "solarius-cargo-registry:/cache/cargo/registry"
    -v "solarius-cargo-git:/cache/cargo/git"
    -v "solarius-target-cache:/cache/target"
    -v "solarius-pnpm-store:/cache/pnpm-store"
    -e "CARGO_HOME=/cache/cargo"
    -e "CARGO_TARGET_DIR=/cache/target"
    -e "HOME=/cache/home"
    -e "XDG_CACHE_HOME=/cache/xdg/cache"
    -e "XDG_CONFIG_HOME=/cache/xdg/config"
    -e "XDG_DATA_HOME=/cache/xdg/data"
    -e "XDG_STATE_HOME=/cache/xdg/state"
    -e "npm_config_store_dir=/cache/pnpm-store"
    -e "pnpm_config_store_dir=/cache/pnpm-store"
    -e "PNPM_STORE_PATH=/cache/pnpm-store"
  )

  if [[ "${SOLARIUS_NET:-0}" != "1" ]]; then
    PODMAN_ARGS+=(--network=none)
  fi

  if [[ -t 0 && -t 1 ]]; then
    PODMAN_ARGS+=(-it)
  fi
}

cmd_build() {
  podman build -t "$IMAGE" -f "$ROOT/Containerfile" "$ROOT"
  for vol in "${VOLUMES[@]}"; do
    if ! podman volume exists "$vol" >/dev/null 2>&1; then
      podman volume create "$vol" >/dev/null
    fi
  done
}

cmd_run() {
  if [[ $# -eq 0 ]]; then
    echo "Error: 'run' requires a command." >&2
    usage
    exit 1
  fi

  build_common_args
  podman run "${PODMAN_ARGS[@]}" "$IMAGE" "$@"
}

cmd_gui() {
  local yubikey=0
  local dry_run=0

  while [[ $# -gt 0 ]]; do
    case "$1" in
      --yubikey)
        yubikey=1
        shift
        ;;
      --dry-run)
        dry_run=1
        shift
        ;;
      --)
        shift
        break
        ;;
      -*)
        echo "Error: Unknown option for 'gui': $1" >&2
        usage
        exit 1
        ;;
      *)
        break
        ;;
    esac
  done

  if [[ -z "${WAYLAND_DISPLAY:-}" && -z "${DISPLAY:-}" ]]; then
    echo "Error: Neither WAYLAND_DISPLAY nor DISPLAY is set; cannot launch GUI container." >&2
    exit 1
  fi

  build_common_args
  PODMAN_ARGS+=(--security-opt label=disable)

  if [[ -n "${WAYLAND_DISPLAY:-}" ]]; then
    local host_runtime_dir="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
    PODMAN_ARGS+=(-e "WAYLAND_DISPLAY=$WAYLAND_DISPLAY" -e "XDG_RUNTIME_DIR=/cache/xdg")
    if [[ -S "$host_runtime_dir/$WAYLAND_DISPLAY" ]]; then
      PODMAN_ARGS+=(-v "$host_runtime_dir/$WAYLAND_DISPLAY:/cache/xdg/$WAYLAND_DISPLAY")
    fi
  fi

  if [[ -n "${DISPLAY:-}" ]]; then
    PODMAN_ARGS+=(-e "DISPLAY=$DISPLAY")
    if [[ -d /tmp/.X11-unix ]]; then
      PODMAN_ARGS+=(-v "/tmp/.X11-unix:/tmp/.X11-unix")
    fi
    if [[ -n "${XAUTHORITY:-}" && -f "$XAUTHORITY" ]]; then
      PODMAN_ARGS+=(-v "$XAUTHORITY:/cache/xdg/xauthority:ro" -e "XAUTHORITY=/cache/xdg/xauthority")
    fi
  fi

  if [[ -e /dev/dri ]]; then
    PODMAN_ARGS+=(--device /dev/dri)
  fi

  if [[ "$yubikey" -eq 1 ]]; then
    local found_hidraw=0
    local dev
    for dev in /dev/hidraw*; do
      if [[ -e "$dev" ]]; then
        PODMAN_ARGS+=(--device "$dev")
        found_hidraw=1
      fi
    done
    if [[ "$found_hidraw" -eq 0 ]]; then
      echo "Warning: --yubikey specified, but no /dev/hidraw* devices found." >&2
    fi
  fi

  if [[ $# -eq 0 ]]; then
    set -- bash
  fi

  if [[ "$dry_run" -eq 1 ]]; then
    printf '%q ' podman run "${PODMAN_ARGS[@]}" "$IMAGE" "$@"
    printf '\n'
    exit 0
  fi

  podman run "${PODMAN_ARGS[@]}" "$IMAGE" "$@"
}

cmd_clean_cache() {
  podman volume rm -f "${VOLUMES[@]}"
}

main() {
  if [[ $# -eq 0 ]]; then
    usage
    exit 1
  fi

  local subcmd="$1"
  shift

  case "$subcmd" in
    build)
      cmd_build "$@"
      ;;
    run)
      cmd_run "$@"
      ;;
    gui)
      cmd_gui "$@"
      ;;
    clean-cache)
      cmd_clean_cache "$@"
      ;;
    -h|--help|help)
      usage
      ;;
    *)
      echo "Error: Unknown command '$subcmd'." >&2
      usage
      exit 1
      ;;
  esac
}

main "$@"
