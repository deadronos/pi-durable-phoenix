#!/usr/bin/env bash
set -euo pipefail

# Ensure persistent volumes are owned by phoenix (safe if freshly mounted as root)
if [ "$(id -u)" -eq 0 ]; then
  mkdir -p /app/runtime /home/phoenix/workspace /home/phoenix/.local/bin /opt/phoenix /pnpm-store
  chown -R phoenix:phoenix /app/runtime /home/phoenix /opt/phoenix /pnpm-store

  # Re-apply any custom system setup script the agent persisted across container rebuilds
  if [ -f /app/runtime/data/init.sh ]; then
    echo "[entrypoint] Running persisted /app/runtime/data/init.sh..."
    bash /app/runtime/data/init.sh || echo "[entrypoint] Warning: init.sh exited non-zero, continuing boot."
  fi

  exec su -s /bin/bash phoenix -c 'exec "$@"' -- _ "$@"
fi

exec "$@"
