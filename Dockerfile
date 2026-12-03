FROM node:24-trixie

ARG EXTRA_APT_PACKAGES=""
ARG EXTRA_NPM_PACKAGES=""

ENV NODE_ENV=production
ENV LANG=C.UTF-8
ENV LC_ALL=C.UTF-8
ENV PNPM_HOME=/pnpm
ENV PATH="/home/phoenix/.local/bin:/opt/phoenix/bin:$PNPM_HOME:$PATH"

RUN set -eux; \
  apt-get update; \
  apt-get install -y --no-install-recommends ca-certificates curl git sudo bash; \
  rm -rf /var/lib/apt/lists/*

COPY deploy/apt-packages.txt /tmp/apt-packages.txt
RUN set -eux; \
  APT_PKGS="$(grep -vE '^[[:space:]]*(#|$)' /tmp/apt-packages.txt | tr '\n' ' ') ${EXTRA_APT_PACKAGES}"; \
  apt-get update; \
  if [ -n "$(printf '%s' "$APT_PKGS" | tr -d ' ')" ]; then \
    apt-get install -y --no-install-recommends ${APT_PKGS}; \
  fi; \
  rm -rf /var/lib/apt/lists/* /tmp/apt-packages.txt; \
  corepack enable; \
  corepack prepare pnpm@12.25.1 --activate

# Debian's fd-find ships the binary as `fdfind` (name clash with fdclone); expose the upstream
# name the agent expects at the image level. runtime/data/init.sh mirrors this for older images.
RUN ln -sf /usr/bin/fdfind /usr/local/bin/fd

# Shared headless desktop (#78). Xvfb cannot create /tmp/.X11-unix as a non-root user, and the
# container drops to `phoenix` (uid 1001), so the directory is created here with the sticky bit.
# The browser profile lives under /home/phoenix (persisted volume) so logins survive a rebuild; that
# directory is created with the user below, because `chown phoenix` needs the account to exist.
RUN set -eux; \
  mkdir -p /tmp/.X11-unix; \
  chmod 1777 /tmp/.X11-unix

COPY deploy/npm-packages.txt /tmp/npm-packages.txt
RUN set -eux; \
  NPM_PKGS="$(grep -vE '^[[:space:]]*(#|$)' /tmp/npm-packages.txt | tr '\n' ' ') ${EXTRA_NPM_PACKAGES}"; \
  if [ -n "$(printf '%s' "$NPM_PKGS" | tr -d ' ')" ]; then \
    npm install -g --no-audit --no-fund ${NPM_PKGS}; \
  fi; \
  rm -f /tmp/npm-packages.txt

WORKDIR /app

COPY pnpm-workspace.yaml pnpm-lock.yaml package.json tsconfig.base.json .oxlintrc.json .oxfmtrc.json ./
COPY packages/core/package.json packages/core/tsconfig.json ./packages/core/
COPY packages/backups/package.json packages/backups/tsconfig.json ./packages/backups/
COPY packages/memory/package.json packages/memory/tsconfig.json ./packages/memory/
COPY packages/channel-telegram/package.json packages/channel-telegram/tsconfig.json ./packages/channel-telegram/
COPY packages/agent/package.json packages/agent/tsconfig.json ./packages/agent/
COPY packages/watchdog/package.json packages/watchdog/tsconfig.json ./packages/watchdog/

RUN pnpm install --frozen-lockfile

COPY packages ./packages
COPY docs ./docs
# Agent entrypoint + the docs drift check it points at must exist inside the container,
# otherwise `pnpm docs:check` fails with MODULE_NOT_FOUND where the agent actually runs.
COPY AGENTS.md ./AGENTS.md
COPY scripts ./scripts
COPY deploy/entrypoint.sh /usr/local/bin/phoenix-entrypoint.sh
RUN chmod +x /usr/local/bin/phoenix-entrypoint.sh

# Create non-root phoenix user with passwordless sudo inside the container.
# Image code (including /app/packages/watchdog) stays owned by root:root, but this is NOT an
# isolation boundary: phoenix has NOPASSWD:ALL sudo, and deploy/entrypoint.sh runs
# /app/runtime/data/init.sh as root on every boot. The Watchdog is crash supervision inside one
# shared privilege boundary — see docs/agents/architecture.md and deploy-and-runtime.md.
RUN groupadd --system --gid 1001 phoenix \
  && useradd --system --uid 1001 --gid phoenix --create-home --shell /bin/bash phoenix \
  && echo "phoenix ALL=(ALL) NOPASSWD:ALL" > /etc/sudoers.d/phoenix \
  && chmod 0440 /etc/sudoers.d/phoenix \
  && mkdir -p /app/runtime /app/runtime/broker /home/phoenix/workspace /home/phoenix/.local/bin /home/phoenix/desktop/chromium /opt/phoenix/bin /pnpm-store \
  && chown -R phoenix:phoenix /app/runtime /home/phoenix /opt/phoenix /pnpm-store

ENV PHOENIX_RUNTIME_DIR=/app/runtime
ENV PHOENIX_WORKSPACE_DIR=/home/phoenix/workspace
ENV PHOENIX_DASHBOARD_HOST=127.0.0.1
ENV PHOENIX_DASHBOARD_PORT=3030
ENV npm_config_store_dir=/pnpm-store

EXPOSE 3030

HEALTHCHECK --interval=15s --timeout=5s --start-period=20s --retries=3 \
  CMD curl -fsS "http://127.0.0.1:${PHOENIX_DASHBOARD_PORT}/healthz" >/dev/null || exit 1

ENTRYPOINT ["/usr/local/bin/phoenix-entrypoint.sh"]
CMD ["node", "packages/watchdog/src/watchdog.ts"]
