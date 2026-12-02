import { execFileSync } from "node:child_process";
import type { BrokerCommandRunner } from "./types.ts";

export type SlotName = "blue" | "green";
export type SlotTarget = { slot: SlotName; generation: number };

// Query from inside the container so this also works with no published port.
const CHECK_WORKER = `
  const target = JSON.parse(process.argv[1]);
  const port = process.env.PHOENIX_DASHBOARD_PORT || "3030";
  const token = process.env.PHOENIX_DASHBOARD_TOKEN;
  const response = await fetch("http://127.0.0.1:" + port + "/api/status", {
    headers: token ? { Authorization: "Bearer " + token } : {},
    signal: AbortSignal.timeout(2500),
  });
  if (!response.ok) process.exit(1);
  const { process: worker, heartbeat, deployState } = await response.json();
  if (!worker?.healthy || !worker.pid ||
      heartbeat?.pid !== worker.pid || heartbeat.slot !== deployState.activeSlot ||
      heartbeat.generation !== deployState.generation ||
      heartbeat.ts < worker.startedAt || heartbeat.ts > Date.now() ||
      heartbeat.ageMs > Number(process.env.PHOENIX_HEARTBEAT_STALE_MS || 15000) ||
      (target && (deployState.activeSlot !== target.slot ||
        deployState.generation !== target.generation))) process.exit(1);
`;

export function defaultRunner(): BrokerCommandRunner {
  return {
    exec(cmd: string, args: string[], cwd: string): string {
      return execFileSync(cmd, args, {
        cwd,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      }).trim();
    },
    async checkHealth(container, cwd, timeoutMs, target) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        try {
          execFileSync(
            "docker",
            [
              "exec",
              container,
              "node",
              "--input-type=module",
              "-e",
              CHECK_WORKER,
              JSON.stringify(target ?? null),
            ],
            { cwd, stdio: "ignore", timeout: 5_000 },
          );
          return true;
        } catch {
          await new Promise((finish) => setTimeout(finish, 1_000));
        }
      }
      return false;
    },
  };
}

/**
 * Compose files to reproduce the operator's own invocation. `COMPOSE_FILE` is how an overlay
 * deployment (e.g. `docker-compose.tailscale.yml`) tells every `docker compose` call to include it;
 * ignoring it here would recreate `phoenix` without the Tailscale sidecar and publish host ports.
 */
export function composeFilesFromEnv(env: NodeJS.ProcessEnv = process.env): string[] {
  const raw = env.COMPOSE_FILE?.trim();
  if (!raw) return [];
  const separator =
    env.COMPOSE_PATH_SEPARATOR?.trim() || (process.platform === "win32" ? ";" : ":");
  return raw
    .split(separator)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

export function readSlotResult(output: string): Record<string, unknown> {
  const marker = "PHOENIX_SLOT_RESULT=";
  const line = output.split(/\r?\n/).findLast((entry) => entry.startsWith(marker));
  if (!line) throw new Error("Bootstrap did not report a slot result.");
  return JSON.parse(line.slice(marker.length)) as Record<string, unknown>;
}

export function isSlot(value: unknown): value is SlotName {
  return value === "blue" || value === "green";
}

export function createComposeRunner(
  runner: BrokerCommandRunner,
  repoRoot: string,
  composeFiles: string[],
): (...args: string[]) => string {
  return (...args) =>
    runner.exec(
      "docker",
      ["compose", ...composeFiles.flatMap((file) => ["-f", file]), ...args],
      repoRoot,
    );
}
