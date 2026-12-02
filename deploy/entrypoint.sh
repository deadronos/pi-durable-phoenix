#!/usr/bin/env bash
set -euo pipefail

REPO_URL="${PHOENIX_REPO_URL:-https://github.com/deadronos/pi-durable-phoenix.git}"
REPO_BRANCH="${PHOENIX_REPO_BRANCH:-}"
WORKSPACE_DIR="${PHOENIX_WORKSPACE_DIR:-/home/phoenix/workspace}"
REPO_DIR="${WORKSPACE_DIR}/pi-durable-phoenix"

# Ensure persistent volumes are owned by phoenix (safe if freshly mounted as root)
if [ "$(id -u)" -eq 0 ]; then
  mkdir -p /app/runtime "$WORKSPACE_DIR" /home/phoenix/.local/bin /opt/phoenix/bin /pnpm-store
  chown -R phoenix:phoenix /app/runtime /home/phoenix /opt/phoenix /pnpm-store

  # Pre-clone this repository into the persistent workspace on first boot
  if [ -n "$REPO_URL" ] && [ ! -d "$REPO_DIR/.git" ]; then
    echo "[entrypoint] Pre-cloning $REPO_URL into $REPO_DIR..."
    if [ -n "$REPO_BRANCH" ]; then
      # shellcheck disable=SC2016 # deliberate: "$1".. must expand inside the su shell, not here
      su -s /bin/bash phoenix -c 'git clone --branch "$1" "$2" "$3"' -- _ "$REPO_BRANCH" "$REPO_URL" "$REPO_DIR" \
        || echo "[entrypoint] Warning: failed to clone $REPO_URL, continuing boot."
    else
      # shellcheck disable=SC2016 # deliberate: "$1".. must expand inside the su shell, not here
      su -s /bin/bash phoenix -c 'git clone "$1" "$2"' -- _ "$REPO_URL" "$REPO_DIR" \
        || echo "[entrypoint] Warning: failed to clone $REPO_URL, continuing boot."
    fi
  fi

  # Re-apply any custom system setup script the agent persisted across container rebuilds
  if [ -f /app/runtime/data/init.sh ]; then
    echo "[entrypoint] Running persisted /app/runtime/data/init.sh..."
    bash /app/runtime/data/init.sh || echo "[entrypoint] Warning: init.sh exited non-zero, continuing boot."
  fi

  exec su -s /bin/bash phoenix -c 'exec "$@"' -- _ "$@"
fi

exec "$@"
