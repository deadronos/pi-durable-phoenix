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
    if (command === "dbus-daemon") {
      return { code: 0, stdout: "unix:path=/tmp/dbus-test,guid=abc\n4242\n", stderr: "" };
    }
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
        ["Xvfb", "xfwm4", "xfce4-panel", "x11vnc"],
        "XFCE: window manager first, then the panel, then the VNC server",
      );
      // xfce4-panel exits immediately without a session bus; both children must see one.
      const bus = h.calls.find((c) => c.command === "dbus-daemon");
      assert.ok(bus !== undefined, "a D-Bus session bus must be started");
      assert.equal(bus.args.includes("--session"), true);
      for (const daemon of ["xfwm4", "xfce4-panel"]) {
        const spawned = h.daemons.find((d) => d.command === daemon);
        assert.equal(
          spawned?.env?.DBUS_SESSION_BUS_ADDRESS,
          "unix:path=/tmp/dbus-test,guid=abc",
          `${daemon} must inherit the session bus address`,
        );
      }
      const vnc = h.daemons.find((d) => d.command === "x11vnc");
      assert.ok(vnc?.args.includes("-rfbauth"));
      const passFile = vnc?.args[vnc.args.indexOf("-rfbauth") + 1] ?? "";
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
        if (command === "dbus-daemon") {
          return { code: 0, stdout: "unix:path=/tmp/dbus-test,guid=abc\n4242\n", stderr: "" };
        }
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
      // A flat background keeps screenshots small; the old fluxbox/fbsetbg popup hack is gone with
      // fluxbox itself (#94).
      assert.ok(
        h.calls.some((c) => c.command === "xsetroot" && c.args.join(" ") === "-solid #101820"),
        "start must set a flat background",
      );
      assert.equal(
        h.calls.some((c) => c.command === "pkill" && c.args.join(" ").includes("xmessage")),
        false,
        "no fbsetbg workaround with XFCE",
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

  it("seeds the XFCE panel and dock once, without clobbering a human's layout", async () => {
    const h = harness();
    const home = mkdtempSync(join(tmpdir(), "phoenix-xfce-home-"));
    const previousHome = process.env.HOME;
    process.env.HOME = home;
    try {
      await h.desktop.ensureStarted();
      const panelXml = join(home, ".config", "xfce4", "xfce-perchannel-xml", "xfce4-panel.xml");
      assert.equal(existsSync(panelXml), true, "a panel layout must exist");
      const xml = readFileSync(panelXml, "utf8");
      // CI has no /usr/share/applications entries to copy (the runner has no XFCE), so the launcher
      // plugins only exist when the desktop files do — assert on what the seed guarantees: the two
      // panels, the menu, the tasklist and the clock.
      for (const item of ["applicationsmenu", "tasklist", "clock"]) {
        assert.match(xml, new RegExp(item), `panel should include ${item}`);
      }
      assert.match(xml, /panel-2/, "the dock panel is declared");
      // A launcher plugin is a *directory* of .desktop files in 4.20; hand-written .rc files are
      // silently ignored — which is exactly how the first attempt produced a default dock.
      // Where the system has the desktop files, the dock gets a launcher directory for each.
      const hasChromium = existsSync("/usr/share/applications/chromium.desktop");
      assert.equal(
        existsSync(join(home, ".config", "xfce4", "panel", "launcher-2", "chromium.desktop")),
        hasChromium,
        "a launcher directory is copied when the desktop file exists",
      );
      if (hasChromium) assert.match(xml, /chromium\.desktop/, "and the plugin points at it");

      // A human rearranging the dock must survive the next start (seeding is marker-based).
      writeFileSync(panelXml, "<!-- custom -->");
      await h.desktop.ensureStarted();
      assert.equal(readFileSync(panelXml, "utf8"), "<!-- custom -->", "existing layout is kept");
      assert.equal(existsSync(join(home, ".config", "xfce4", ".phoenix-panel-seeded")), true);
    } finally {
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      rmSync(home, { recursive: true, force: true });
      h.cleanup();
    }
  });

  it("kills the window manager and panel on stop, so panels cannot accumulate", async () => {
    const h = harness();
    try {
      await h.desktop.ensureStarted();
      await h.desktop.stop();
      const pkills = h.calls.filter((c) => c.command === "pkill").map((c) => c.args.join(" "));
      for (const name of ["xfwm4", "xfce4-panel", "Xvfb", "x11vnc"]) {
        assert.ok(
          pkills.includes(`-x ${name}`),
          `stop must kill ${name}; got ${JSON.stringify(pkills)}`,
        );
      }
    } finally {
      h.cleanup();
    }
  });
});
