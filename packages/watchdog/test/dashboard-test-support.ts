/** Shared dashboard server fixtures, raw socket helpers, and proxy utilities for dashboard tests. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { type IncomingHttpHeaders, request, type Server } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { createDashboardServer } from "../src/dashboard.ts";
import { WatchdogSupervisor } from "../src/watchdog.ts";

export async function waitFor(
  predicate: () => boolean,
  timeoutMs = 4_000,
  stepMs = 40,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition.`);
}

export function writeHealthyAgent(slotDir: string): void {
  mkdirSync(join(slotDir, "src"), { recursive: true });
  writeFileSync(
    join(slotDir, "src/index.ts"),
    `
import { renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const dataDir = process.env.PHOENIX_DATA_DIR!;
const slot = process.env.PHOENIX_SLOT!;
const generation = Number(process.env.PHOENIX_GENERATION!);

const beat = () => {
  const temp = join(dataDir, "heartbeat.tmp");
  writeFileSync(temp, JSON.stringify({ pid: process.pid, slot, generation, ts: Date.now(), status: "ready" }));
  renameSync(temp, join(dataDir, "heartbeat.json"));
};

beat();
const timer = setInterval(beat, 60);
process.on("SIGTERM", () => {
  clearInterval(timer);
  process.exit(0);
});
`,
  );
}

export const number = (value: string | undefined): number => Number(value?.replaceAll("_", ""));

export function controlProxyFixture(t: TestContext) {
  const runtimeDir = mkdtempSync(join(tmpdir(), "phx-"));
  const supervisor = new WatchdogSupervisor({ runtimeDir, silent: true });
  const dashboard = createDashboardServer(supervisor, {
    authToken: "control-test-token",
    maxSseClients: 1,
    port: 0,
  });
  const { dataDir } = supervisor.paths;
  mkdirSync(dataDir, { recursive: true });
  t.after(async () => {
    try {
      await dashboard.stop();
    } finally {
      rmSync(runtimeDir, { recursive: true, force: true });
    }
  });
  return { dashboard, socketPath: join(dataDir, "phoenix-control.sock") };
}

export async function listenOnSocket(server: Server, socketPath: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, resolve);
  });
}

export async function closeSocketServer(server: Server): Promise<void> {
  if (!server.listening) return;
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

/** Send an upgrade request over a raw socket and return the first chunk of the response. */
export async function rawUpgrade(
  port: number,
  path: string,
  headers: Record<string, string>,
): Promise<string> {
  return await new Promise<string>((resolve) => {
    const socket = connect(port, "127.0.0.1");
    let data = "";
    const finish = (value: string) => {
      socket.destroy();
      resolve(value);
    };
    socket.on("connect", () => {
      const lines = [
        `GET ${path} HTTP/1.1`,
        "Upgrade: websocket",
        "Connection: Upgrade",
        "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
        "Sec-WebSocket-Version: 13",
        ...Object.entries(headers).map(([name, value]) => `${name}: ${value}`),
        "",
        "",
      ];
      socket.write(lines.join("\r\n"));
    });
    socket.on("data", (chunk) => {
      data += chunk.toString("latin1");
      if (data.includes("\r\n")) finish(data);
    });
    socket.on("close", () => resolve(data));
    socket.on("error", () => resolve(data));
    setTimeout(() => finish(data), 2_000);
  });
}

export function rawGet(
  port: number,
  path: string,
  headers: Record<string, string>,
  method: "GET" | "HEAD" = "GET",
): Promise<{ status: number; headers: IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, method, headers, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () =>
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: Buffer.concat(chunks),
        }),
      );
    });
    req.on("error", reject);
    req.end();
  });
}
