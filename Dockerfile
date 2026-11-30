FROM node:24-slim

ENV NODE_ENV=production
ENV PNPM_HOME=/pnpm
ENV PATH="$PNPM_HOME:$PATH"

RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates git curl \
  && rm -rf /var/lib/apt/lists/* \
  && corepack enable \
  && corepack prepare pnpm@12.25.1 --activate

WORKDIR /app

COPY pnpm-workspace.yaml pnpm-lock.yaml package.json tsconfig.base.json .oxlintrc.json .oxfmtrc.json ./
COPY packages/agent/package.json packages/agent/tsconfig.json ./packages/agent/
COPY packages/watchdog/package.json packages/watchdog/tsconfig.json ./packages/watchdog/

RUN pnpm install --frozen-lockfile

COPY packages ./packages
COPY docs ./docs

RUN groupadd --system --gid 1001 phoenix \
  && useradd --system --uid 1001 --gid phoenix --create-home phoenix \
  && mkdir -p /app/runtime /pnpm-store \
  && chown -R phoenix:phoenix /app /pnpm-store

USER phoenix

ENV PHOENIX_RUNTIME_DIR=/app/runtime
ENV PHOENIX_DASHBOARD_HOST=127.0.0.1
ENV PHOENIX_DASHBOARD_PORT=3030
ENV npm_config_store_dir=/pnpm-store

EXPOSE 3030

HEALTHCHECK --interval=15s --timeout=5s --start-period=20s --retries=3 \
  CMD curl -fsS "http://127.0.0.1:${PHOENIX_DASHBOARD_PORT}/healthz" >/dev/null || exit 1

ENTRYPOINT ["node", "packages/watchdog/src/watchdog.ts"]
