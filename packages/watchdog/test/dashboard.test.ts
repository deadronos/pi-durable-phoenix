import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { createDashboardServer } from "../src/dashboard.ts";
import { getWatchdogPaths } from "../src/state.ts";
import { type WatchdogSnapshot, WatchdogSupervisor } from "../src/watchdog.ts";

async function waitFor(predicate: () => boolean, timeoutMs = 4_000, stepMs = 40): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition.`);
}

function writeHealthyAgent(slotDir: string): void {
  mkdirSync(join(slotDir, "src"), { recursive: true });
  writeFileSync(
    join(slotDir, "src/index.ts"),
    `
import { writeFileSync } from "node:fs";
import { join } from "node:path";

const dataDir = process.env.PHOENIX_DATA_DIR!;
const slot = process.env.PHOENIX_SLOT!;
const generation = Number(process.env.PHOENIX_GENERATION!);

const beat = () => {
  writeFileSync(
    join(dataDir, "heartbeat.json"),
    JSON.stringify({ pid: process.pid, slot, generation, ts: Date.now(), status: "ready" }),
  );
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

describe("Watchdog Dashboard HTTP & SSE API", () => {
  it("serves HTML UI, /healthz, /api/status, SSE stream, and manual swap action", async () => {
    const runtimeDir = mkdtempSync(join(tmpdir(), "phoenix-dash-test-"));
    const paths = getWatchdogPaths(runtimeDir);
    writeHealthyAgent(paths.blueDir);
    writeHealthyAgent(paths.greenDir);

    const supervisor = new WatchdogSupervisor({
      runtimeDir,
      bootGraceMs: 1_500,
      heartbeatPollMs: 40,
      heartbeatStaleMs: 1_500,
      silent: true,
    });

    const dashboard = createDashboardServer(supervisor, { host: "127.0.0.1", port: 0 });

    try {
      supervisor.start();
      const { host, port } = await dashboard.start();
      const baseUrl = `http://${host}:${port}`;

      await waitFor(() => supervisor.getSnapshot().process.healthy);

      // 1. HTML dashboard
      const htmlRes = await fetch(`${baseUrl}/`);
      assert.equal(htmlRes.status, 200);
      const html = await htmlRes.text();
      assert.match(html, /pi-phoenix/);
      assert.match(html, /color-scheme/);
      assert.match(html, /<dialog id="confirm-dialog"/);

      // 2. /healthz
      const healthRes = await fetch(`${baseUrl}/healthz`);
      assert.equal(healthRes.status, 200);
      assert.deepEqual(await healthRes.json(), { ok: true });

      // 3. /api/status
      const statusRes = await fetch(`${baseUrl}/api/status`);
      assert.equal(statusRes.status, 200);
      const snapshot = (await statusRes.json()) as WatchdogSnapshot;
      assert.equal(snapshot.deployState.activeSlot, "blue");
      assert.equal(snapshot.process.healthy, true);

      // 4. SSE /api/events sends initial status event
      const abort = new AbortController();
      const sseRes = await fetch(`${baseUrl}/api/events`, { signal: abort.signal });
      assert.equal(sseRes.status, 200);
      assert.match(sseRes.headers.get("content-type") ?? "", /text\/event-stream/);
      const reader = sseRes.body?.getReader();
      assert.ok(reader !== undefined);
      const firstChunk = await reader.read();
      const text = new TextDecoder().decode(firstChunk.value);
      assert.match(text, /event: status/);
      abort.abort();

      // 5. POST /api/actions/swap switches blue -> green
      const swapRes = await fetch(`${baseUrl}/api/actions/swap`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ reason: "Dashboard integration test" }),
      });
      assert.equal(swapRes.status, 202);

      await waitFor(() => {
        const snap = supervisor.getSnapshot();
        return snap.deployState.activeSlot === "green" && snap.process.healthy;
      });
    } finally {
      await dashboard.stop();
      await supervisor.stop();
      rmSync(runtimeDir, { recursive: true, force: true });
    }
  });
});
