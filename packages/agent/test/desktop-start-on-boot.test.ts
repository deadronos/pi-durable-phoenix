import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { PhoenixConfigStore } from "@pi-phoenix/core";
import { createDesktopExtension } from "../src/desktop/extension.ts";
import type { Desktop, DesktopStatus } from "../src/desktop/types.ts";

/**
 * `desktop.startOnBoot` (#270): the VNC stack is lazy, so after a restart nothing listens on the VNC
 * port and the noVNC page reports a bare "failed to connect" until someone asks the agent for a
 * screenshot. These tests pin the config gate — including the case that matters most, a desktop that
 * cannot start at all, which must degrade to a log line instead of taking the agent down with it.
 */

const running: DesktopStatus = {
  enabled: true,
  running: true,
  display: ":99",
  geometry: "1280x800x24",
  vnc: { enabled: true, port: 5900, bind: "0.0.0.0", passwordFile: null },
  persist: true,
  profileDir: "/tmp/profile",
  browserRunning: false,
};

function fakeDesktop(
  options: { fails?: boolean } = {},
): Desktop & { starts: number; stopped: number } {
  const fake = {
    starts: 0,
    stopped: 0,
    status: async () => running,
    ensureStarted: async () => {
      fake.starts += 1;
      if (options.fails === true) throw new Error("x11vnc missing");
      return running;
    },
    screenshot: async () => ({ data: "", mimeType: "image/png" }),
    input: async () => ({ ok: true, message: "ok" }),
    stop: async () => {
      fake.stopped += 1;
      return { ...running, running: false };
    },
  };
  return fake as unknown as Desktop & { starts: number; stopped: number };
}

function withConfig(desktop: Record<string, unknown>): PhoenixConfigStore {
  const store = { get: () => ({ desktop }) };
  return store as unknown as PhoenixConfigStore;
}

function tempDataDir(): string {
  return mkdtempSync(join(tmpdir(), "phoenix-desktop-boot-"));
}

describe("desktop start on boot (#270)", () => {
  it("starts the stack when enabled, VNC-enabled and asked to", async () => {
    const dir = tempDataDir();
    try {
      const desktop = fakeDesktop();
      createDesktopExtension({
        configStore: withConfig({ enabled: true, startOnBoot: true, vnc: { enabled: true } }),
        dataDir: dir,
        desktop,
      });
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(desktop.starts, 1, "the port must be serving before the first noVNC click");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("stays lazy by default", async () => {
    const dir = tempDataDir();
    try {
      for (const config of [
        { enabled: true, vnc: { enabled: true } },
        { enabled: true, startOnBoot: false, vnc: { enabled: true } },
      ]) {
        const desktop = fakeDesktop();
        createDesktopExtension({
          configStore: withConfig(config),
          dataDir: dir,
          desktop,
        });
        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(desktop.starts, 0, "no start without the explicit flag");
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not start a desktop nobody can reach", async () => {
    const dir = tempDataDir();
    try {
      for (const config of [
        { enabled: false, startOnBoot: true, vnc: { enabled: true } },
        { enabled: true, startOnBoot: true, vnc: { enabled: false } },
      ]) {
        const desktop = fakeDesktop();
        createDesktopExtension({
          configStore: withConfig(config),
          dataDir: dir,
          desktop,
        });
        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(desktop.starts, 0, "a disabled desktop or a disabled VNC port starts nothing");
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("survives a stack that cannot start", async () => {
    const dir = tempDataDir();
    const warnings: string[] = [];
    const original = console.warn;
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map(String).join(" "));
    };
    try {
      const desktop = fakeDesktop({ fails: true });
      assert.doesNotThrow(() =>
        createDesktopExtension({
          configStore: withConfig({ enabled: true, startOnBoot: true, vnc: { enabled: true } }),
          dataDir: dir,
          desktop,
        }),
      );
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(desktop.starts, 1);
      // Unhandled here would surface as an unhandled rejection and fail the run; assert the message
      // too, because a silent swallow would leave the owner with a dead VNC port and no explanation.
      assert.equal(warnings.length, 1);
      assert.match(warnings[0] ?? "", /desktop start-on-boot failed: x11vnc missing/);
    } finally {
      console.warn = original;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
