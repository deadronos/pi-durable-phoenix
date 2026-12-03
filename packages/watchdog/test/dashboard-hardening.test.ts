import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { createDashboardServer } from "../src/dashboard.ts";
import { WatchdogSupervisor } from "../src/watchdog.ts";
import { rawUpgrade } from "./dashboard-test-support.ts";

describe("Watchdog dashboard hardening (#107)", () => {
  it("sends baseline security headers and enforces upgrade guards", async () => {
    const runtimeDir = mkdtempSync(join(tmpdir(), "phoenix-dash-hard-"));
    const supervisor = new WatchdogSupervisor({ runtimeDir, silent: true });
    const dashboard = createDashboardServer(supervisor, {
      host: "127.0.0.1",
      port: 0,
      authToken: "upgrade-token",
    });
    try {
      const { host, port } = await dashboard.start();

      const html = await fetch(`http://${host}:${port}/`);
      assert.equal(html.status, 200);
      assert.equal(html.headers.get("x-frame-options"), "DENY");
      assert.equal(html.headers.get("x-content-type-options"), "nosniff");
      assert.equal(html.headers.get("referrer-policy"), "no-referrer");
      assert.match(html.headers.get("content-security-policy") ?? "", /frame-ancestors 'none'/);
      await html.text();

      // No token: the upgrade is refused before the desktop proxy sees it.
      assert.match(
        await rawUpgrade(port, "/desktop/websockify", { host: `127.0.0.1:${port}` }),
        /^HTTP\/1\.1 401/,
      );
      // Bearer token but a hostile Origin: Cross-Site WebSocket Hijacking attempt.
      assert.match(
        await rawUpgrade(port, "/desktop/websockify", {
          host: `127.0.0.1:${port}`,
          authorization: "Bearer upgrade-token",
          origin: "https://evil.example",
        }),
        /^HTTP\/1\.1 403/,
      );
      // Bad Host header, with a valid token.
      assert.match(
        await rawUpgrade(port, "/desktop/websockify", {
          host: "evil.example",
          authorization: "Bearer upgrade-token",
        }),
        /^HTTP\/1\.1 403/,
      );
      // Authorized, same-origin upgrade: the desktop proxy takes over (no VNC server here, so the
      // answer is its 502, not a dashboard rejection).
      assert.doesNotMatch(
        await rawUpgrade(port, "/desktop/websockify", {
          host: `127.0.0.1:${port}`,
          authorization: "Bearer upgrade-token",
          origin: `http://127.0.0.1:${port}`,
        }),
        /^HTTP\/1\.1 (401|403)/,
      );
    } finally {
      await dashboard.stop();
      await supervisor.stop();
      rmSync(runtimeDir, { recursive: true, force: true });
    }
  });

  it("answers a malformed backup name and an oversized body without crashing", async () => {
    const runtimeDir = mkdtempSync(join(tmpdir(), "phoenix-dash-bad-"));
    const supervisor = new WatchdogSupervisor({ runtimeDir, silent: true });
    const dashboard = createDashboardServer(supervisor, { host: "127.0.0.1", port: 0 });
    try {
      const { host, port } = await dashboard.start();
      const base = `http://${host}:${port}`;

      // Percent-encoded garbage used to throw out of the request handler (URIError).
      const badPath = await fetch(`${base}/api/backups/%E0%A4%A`);
      assert.equal(badPath.status, 400);
      await badPath.text();

      // The dashboard is still serving: a crash here would have killed the process.
      assert.equal((await fetch(`${base}/api/backups`)).status, 200);

      const huge = await fetch(`${base}/api/actions/swap`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ reason: "x".repeat(70 * 1024) }),
      });
      assert.equal(huge.status, 413);
      await huge.text();

      const stillAlive = await fetch(`${base}/healthz`);
      assert.ok([200, 503].includes(stillAlive.status));
      await stillAlive.text();
    } finally {
      await dashboard.stop();
      await supervisor.stop();
      rmSync(runtimeDir, { recursive: true, force: true });
    }
  });

  it("rejects a POST control mutation that is not declared as JSON", async () => {
    const runtimeDir = mkdtempSync(join(tmpdir(), "phoenix-dash-ct-"));
    const supervisor = new WatchdogSupervisor({ runtimeDir, silent: true });
    const dashboard = createDashboardServer(supervisor, {
      host: "127.0.0.1",
      port: 0,
      authToken: "ct-token",
    });
    try {
      const { host, port } = await dashboard.start();
      const res = await fetch(`http://${host}:${port}/api/control/v1/sessions`, {
        method: "POST",
        headers: { authorization: "Bearer ct-token", "content-type": "text/plain" },
        body: "{}",
      });
      assert.equal(res.status, 415);
      await res.text();

      // DELETE is a body-carrying mutation route too (/api/auth/opencode), so it gets the same
      // guard instead of being the one method that slipped past it.
      const del = await fetch(`http://${host}:${port}/api/auth/opencode`, {
        method: "DELETE",
        headers: { authorization: "Bearer ct-token" },
      });
      assert.equal(del.status, 415);
      await del.text();

      // #142: the clear handler resolves the credential store from `process.env`, so this request
      // used to write `{}` to the **live** store — 3 bytes, byte-identical to the file the issue
      // reports, and indistinguishable from an operator clearing the key. Sandbox the store for the
      // duration of the request; the guard refuses the real one from a test process either way.
      const savedHome = process.env.HOME;
      const savedXdg = process.env.XDG_DATA_HOME;
      process.env.HOME = runtimeDir;
      process.env.XDG_DATA_HOME = join(runtimeDir, "xdg");
      try {
        const delJson = await fetch(`http://${host}:${port}/api/auth/opencode`, {
          method: "DELETE",
          headers: { authorization: "Bearer ct-token", "content-type": "application/json" },
        });
        assert.equal(delJson.status, 200);
        await delJson.text();
        // Nothing was written anywhere real: the temp store had no key to remove.
        assert.equal(existsSync(join(runtimeDir, "xdg", "opencode", "auth.json")), false);
      } finally {
        if (savedHome === undefined) delete process.env.HOME;
        else process.env.HOME = savedHome;
        if (savedXdg === undefined) delete process.env.XDG_DATA_HOME;
        else process.env.XDG_DATA_HOME = savedXdg;
      }
    } finally {
      await dashboard.stop();
      await supervisor.stop();
      rmSync(runtimeDir, { recursive: true, force: true });
    }
  });

  it("refuses to clear a credential store outside the sandbox, and leaves it untouched (#142)", async () => {
    const runtimeDir = mkdtempSync(join(tmpdir(), "phoenix-dash-guard-"));
    // A scratch store outside os.tmpdir(): the shape of the live path, without being it.
    const scratch = mkdtempSync(join("/var/tmp", "phoenix-142-dash-"));
    const scratchStore = join(scratch, "auth.json");
    writeFileSync(
      scratchStore,
      `${JSON.stringify({ "opencode-go": { type: "api", key: "oc_test" } }, null, 2)}\n`,
    );
    const bytesBefore = readFileSync(scratchStore, "utf8");
    const mtimeBefore = statSync(scratchStore).mtimeMs;
    const savedPath = process.env.PHOENIX_OPENCODE_AUTH_PATH;
    process.env.PHOENIX_OPENCODE_AUTH_PATH = scratchStore;

    const supervisor = new WatchdogSupervisor({ runtimeDir, silent: true });
    const dashboard = createDashboardServer(supervisor, {
      host: "127.0.0.1",
      port: 0,
      authToken: "guard-token",
    });
    try {
      const { host, port } = await dashboard.start();
      const res = await fetch(`http://${host}:${port}/api/auth/opencode`, {
        method: "DELETE",
        headers: { authorization: "Bearer guard-token", "content-type": "application/json" },
      });
      // 409 + the reason, not 200 + an emptied store, and not an opaque 500.
      assert.equal(res.status, 409);
      const body = (await res.json()) as { error?: string };
      assert.match(body.error ?? "", /from a test process/);
      assert.match(body.error ?? "", /auth\.json/);

      assert.equal(readFileSync(scratchStore, "utf8"), bytesBefore);
      assert.equal(statSync(scratchStore).mtimeMs, mtimeBefore);
    } finally {
      if (savedPath === undefined) delete process.env.PHOENIX_OPENCODE_AUTH_PATH;
      else process.env.PHOENIX_OPENCODE_AUTH_PATH = savedPath;
      await dashboard.stop();
      await supervisor.stop();
      rmSync(runtimeDir, { recursive: true, force: true });
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});

describe("Watchdog dashboard request errors (#107)", () => {
  it("answers a throwing handler with 500 JSON instead of crashing the process", async () => {
    const runtimeDir = mkdtempSync(join(tmpdir(), "phoenix-dash-throw-"));
    const supervisor = new WatchdogSupervisor({ runtimeDir, silent: true });
    const fake = Object.create(supervisor) as WatchdogSupervisor;
    Object.defineProperty(fake, "getSnapshot", {
      value: () => {
        throw new Error("snapshot exploded");
      },
    });
    const dashboard = createDashboardServer(fake, { host: "127.0.0.1", port: 0 });
    try {
      const { host, port } = await dashboard.start();
      const logged: string[] = [];
      const originalError = console.error;
      console.error = (...args: unknown[]) => {
        logged.push(args.map(String).join(" "));
      };
      let res: Response;
      try {
        res = await fetch(`http://${host}:${port}/api/status`);
      } finally {
        console.error = originalError;
      }
      assert.equal(res.status, 500);
      const body = (await res.json()) as { error: string };
      assert.equal(body.error, "Internal server error", "internals must not reach the client");
      assert.doesNotMatch(body.error, /snapshot exploded/);
      assert.ok(
        logged.some((line) => line.includes("snapshot exploded")),
        "the detail must still be logged",
      );
      // Still serving afterwards: the rejection was handled, not fatal.
      assert.ok([200, 503].includes((await fetch(`http://${host}:${port}/healthz`)).status));
    } finally {
      await dashboard.stop();
      await supervisor.stop();
      rmSync(runtimeDir, { recursive: true, force: true });
    }
  });
});
