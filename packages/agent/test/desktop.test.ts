import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { resolveDesktopConfig } from "@pi-phoenix/core";
import { createDesktop, type DesktopRunner } from "../src/desktop.ts";

type Call = { command: string; args: string[]; env?: NodeJS.ProcessEnv };

function harness(options: { screenshot?: Buffer; window?: string } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), "phoenix-desktop-"));
  const calls: Call[] = [];
  const daemons: Call[] = [];
  let displayUp = false;

  const run: DesktopRunner = async (command, args, env) => {
    calls.push({ command, args, env });
    if (command === "xdpyinfo") return { code: displayUp ? 0 : 1, stdout: "", stderr: "" };
    if (command === "x11vnc" && args[0] === "-storepasswd") {
      // x11vnc writes the hashed password file itself.
      writeFileSync(args[2] ?? "", "hashed\n");
      return { code: 0, stdout: "", stderr: "" };
    }
    if (command === "scrot") {
      const target = args[args.indexOf("-o") + 1] ?? "";
      writeFileSync(target, options.screenshot ?? Buffer.from("PNGDATA"));
      return { code: 0, stdout: "", stderr: "" };
    }
    if (command === "xdotool" && args[0] === "getactivewindow") {
      return { code: 0, stdout: `${options.window ?? "Inbox — Chromium"}\n`, stderr: "" };
    }
    return { code: 0, stdout: "", stderr: "" };
  };

  const spawnDaemon = (command: string, args: string[], env: NodeJS.ProcessEnv) => {
    daemons.push({ command, args, env });
    if (command === "Xvfb") displayUp = true;
    return true;
  };

  const desktop = createDesktop({
    // Never the real /home/phoenix path: CI must not need write access to it.
    config: () =>
      resolveDesktopConfig({ enabled: true, persist: true, profileDir: join(dataDir, "chromium") }),
    dataDir,
    run,
    spawnDaemon,
    now: () => new Date("2026-12-01T14:00:00.000Z"),
  });

  return {
    desktop,
    dataDir,
    calls,
    daemons,
    cleanup: () => rmSync(dataDir, { recursive: true, force: true }),
  };
}

describe("desktop lifecycle (#78)", () => {
  it("does nothing when disabled, and says why", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "phoenix-desktop-off-"));
    const desktop = createDesktop({
      config: () => resolveDesktopConfig(undefined),
      dataDir,
      run: async () => ({ code: 1, stdout: "", stderr: "" }),
      spawnDaemon: () => {
        throw new Error("must not spawn when disabled");
      },
    });
    try {
      const status = await desktop.status();
      assert.equal(status.enabled, false);
      assert.match(status.reason ?? "", /desktop\.enabled is false/);
      const shot = await desktop.screenshot();
      assert.equal(shot.ok, false);
      assert.match(shot.ok === false ? shot.error : "", /desktop\.enabled is false/);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("starts Xvfb, a window manager, and an authenticated VNC server once", async () => {
    const h = harness();
    try {
      const first = await h.desktop.ensureStarted();
      assert.equal(first.running, true);
      assert.deepEqual(
        h.daemons.map((d) => d.command),
        ["Xvfb", "fluxbox", "x11vnc"],
      );
      assert.ok(h.daemons[2]?.args.includes("-rfbauth"));
      const passFile = h.daemons[2]?.args[h.daemons[2].args.indexOf("-rfbauth") + 1] ?? "";
      assert.equal(existsSync(passFile), true, "the password file must exist before x11vnc starts");

      const second = await h.desktop.ensureStarted();
      assert.equal(second.running, true);
      assert.equal(h.daemons.filter((d) => d.command === "Xvfb").length, 1, "no second X server");
    } finally {
      h.cleanup();
    }
  });

  it("makes a generated VNC password readable, because a secret nobody can read is a lockout", async () => {
    const h = harness();
    try {
      await h.desktop.ensureStarted();
      const plain = readFileSync(join(h.dataDir, "desktop", "vnc-password.txt"), "utf8").trim();
      assert.ok(plain.length > 0);
      assert.ok(plain.length <= 8, "RFB truncates to 8 characters");
      const storeCall = h.calls.find((c) => c.command === "x11vnc" && c.args[0] === "-storepasswd");
      assert.equal(storeCall?.args[1], plain, "the stored hash matches the readable password");
      assert.equal(storeCall?.args[2], join(h.dataDir, "desktop", "vnc.pass"));
    } finally {
      h.cleanup();
    }
  });

  it("uses the configured password and re-stores it on every start", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "phoenix-desktop-pw-"));
    const calls: Call[] = [];
    let displayUp = false;
    const desktop = createDesktop({
      config: () =>
        resolveDesktopConfig({
          enabled: true,
          profileDir: join(dataDir, "chromium"),
          vnc: { password: "hunter2" },
        }),
      dataDir,
      run: async (command, args, env) => {
        calls.push({ command, args, env });
        if (command === "xdpyinfo") return { code: displayUp ? 0 : 1, stdout: "", stderr: "" };
        if (command === "x11vnc" && args[0] === "-storepasswd") {
          writeFileSync(args[2] ?? "", "hashed\n");
        }
        return { code: 0, stdout: "", stderr: "" };
      },
      spawnDaemon: (command) => {
        if (command === "Xvfb") displayUp = true;
        return true;
      },
    });
    try {
      await desktop.ensureStarted();
      await desktop.ensureStarted();
      const stores = calls.filter((c) => c.command === "x11vnc" && c.args[0] === "-storepasswd");
      assert.equal(stores[0]?.args[1], "hunter2");
      assert.equal(stores.length, 1, "the second start sees a live display and does not re-store");
      assert.equal(
        existsSync(join(dataDir, "desktop", "vnc-password.txt")),
        false,
        "a configured password is not copied into a plain-text file",
      );
      const status = await desktop.status();
      assert.equal(status.vnc.passwordSource, "config");
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("returns a PNG image and logs nothing for a read-only look", async () => {
    const h = harness({ screenshot: Buffer.from("fake-png-bytes") });
    try {
      const shot = await h.desktop.screenshot();
      assert.equal(shot.ok, true);
      if (shot.ok) {
        assert.equal(shot.mimeType, "image/png");
        assert.equal(Buffer.from(shot.data, "base64").toString("utf8"), "fake-png-bytes");
      }
      assert.equal(existsSync(join(h.dataDir, "desktop", "desktop-actions.jsonl")), true);
      const lines = readFileSync(join(h.dataDir, "desktop", "desktop-actions.jsonl"), "utf8")
        .trim()
        .split("\n");
      assert.equal(lines.length, 1, "only the start action is logged, not the screenshot");
      // fluxbox's wallpaper-error popup is closed after start: it is modal and covers the screen.
      assert.ok(
        h.calls.some((c) => c.command === "pkill" && c.args.join(" ") === "-x xmessage"),
        "start must clear the fbsetbg popup",
      );
    } finally {
      h.cleanup();
    }
  });

  it("logs every input action with the frontmost window", async () => {
    const h = harness({ window: "Login — Chromium" });
    try {
      const click = await h.desktop.input({ action: "click", x: 300, y: 130 });
      assert.equal(click.ok, true);
      await h.desktop.input({ action: "type", text: "hunter2" });
      await h.desktop.input({ action: "key", key: "Return" });

      const lines = readFileSync(join(h.dataDir, "desktop", "desktop-actions.jsonl"), "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      const actions = lines.map((l) => l.action);
      assert.deepEqual(
        actions,
        ["start", "click", "type", "key"],
        "one line per action, no duplicates",
      );
      assert.equal(lines[1]?.x, 300);
      assert.equal(lines[1]?.button, 1);
      assert.equal(lines[1]?.window, "Login — Chromium");
      assert.equal(lines[2]?.text, "hunter2");
      assert.equal(lines[3]?.key, "Return");
    } finally {
      h.cleanup();
    }
  });

  it("launches the browser with the persistent profile, or says it failed", async () => {
    const h = harness();
    try {
      const ok = await h.desktop.input({ action: "launch_browser", url: "https://example.com" });
      assert.equal(ok.ok, true);
      const browser = h.daemons.find((d) => d.command === "chromium");
      assert.ok(browser !== undefined);
      assert.ok(browser.args.includes(`--user-data-dir=${join(h.dataDir, "chromium")}`));
      assert.equal(browser.args.at(-1), "https://example.com");
    } finally {
      h.cleanup();
    }
  });

  it("refuses incomplete input instead of clicking at 0,0", async () => {
    const h = harness();
    try {
      const result = await h.desktop.input({ action: "click" });
      assert.equal(result.ok, false);
      assert.match(result.message, /click needs x and y/);
    } finally {
      h.cleanup();
    }
  });
});
