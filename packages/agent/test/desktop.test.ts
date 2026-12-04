import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  closeSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { resolveDesktopConfig } from "@pi-phoenix/core";
import {
  buildPanelSeedCommands,
  createDesktop,
  createDesktopRunner,
  type DesktopRunner,
  isValidKeysym,
  resolveDockItems,
} from "../src/desktop.ts";

type Call = { command: string; args: string[]; env?: NodeJS.ProcessEnv; stdin?: string };

/** The trailing single-quoted argument of a `script -c` shell command (the password file path). */
function quotedTarget(commandLine: string | undefined): string | undefined {
  return /'([^']+)'\s*$/.exec(commandLine ?? "")?.[1];
}

function harness(
  options: {
    screenshot?: Buffer;
    window?: string;
    panelAlreadyUp?: boolean;
    /** Simulate an image without `script`, so the argv fallback is exercised. */
    promptedStorepasswd?: boolean;
    vncPassword?: string;
  } = {},
) {
  const dataDir = mkdtempSync(join(tmpdir(), "phoenix-desktop-"));
  const calls: Call[] = [];
  const daemons: Call[] = [];
  let displayUp = false;

  const spawnFailures: string[] = [];

  const run: DesktopRunner = async (command, args, env, stdin) => {
    calls.push({ command, args, env, stdin });
    if (command === "xdpyinfo") return { code: displayUp ? 0 : 1, stdout: "", stderr: "" };
    if (command === "dbus-daemon") {
      return { code: 0, stdout: "unix:path=/tmp/dbus-test,guid=abc\n4242\n", stderr: "" };
    }
    if (command === "script") {
      if (options.promptedStorepasswd === false) {
        return { code: 127, stdout: "", stderr: "script: not found" };
      }
      // `script -c` runs through a shell, so the password file is the trailing quoted argument.
      const target = quotedTarget(args[1]);
      if (target !== undefined) writeFileSync(target, "hashed\n");
      return { code: 0, stdout: "", stderr: "" };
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
    if (command === "xdotool" && args[0] === "search") {
      // The panel window only exists once the panel has been spawned (optionally pre-existing).
      const up =
        options.panelAlreadyUp === true || daemons.some((d) => d.command === "xfce4-panel");
      return { code: up ? 0 : 1, stdout: up ? "8388609\n" : "", stderr: up ? "" : "no window" };
    }
    return { code: 0, stdout: "", stderr: "" };
  };

  const spawnDaemon = (
    command: string,
    args: string[],
    env: NodeJS.ProcessEnv,
    logFile?: string,
  ) => {
    // Emulate the real `spawnDetached`: it opens the log file, which fails when the state dir
    // does not exist yet — the clean-boot bug from #108.
    if (logFile !== undefined) {
      try {
        closeSync(openSync(logFile, "a"));
      } catch {
        spawnFailures.push(command);
        return false;
      }
    }
    daemons.push({ command, args, env });
    if (command === "Xvfb") displayUp = true;
    return true;
  };

  const desktop = createDesktop({
    // Never the real /home/phoenix path: CI must not need write access to it.
    config: () =>
      resolveDesktopConfig({
        enabled: true,
        persist: true,
        profileDir: join(dataDir, "chromium"),
        ...(options.vncPassword === undefined
          ? {}
          : { vnc: { enabled: true, password: options.vncPassword } }),
      }),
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
    spawnFailures,
    cleanup: () => rmSync(dataDir, { recursive: true, force: true }),
  };
}

describe("desktop lifecycle (#78)", () => {
  it("does nothing when disabled, and says why", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "phoenix-desktop-off-"));
    const commands: string[] = [];
    const desktop = createDesktop({
      config() {
        assert.equal(this.dataDir, dataDir);
        return resolveDesktopConfig(undefined);
      },
      dataDir,
      run: async (command) => {
        commands.push(command);
        return { code: 1, stdout: "", stderr: "" };
      },
      spawnDaemon: () => {
        throw new Error("must not spawn when disabled");
      },
    });
    try {
      const status = await desktop.status();
      assert.equal(status.enabled, false);
      assert.match(status.reason ?? "", /desktop\.enabled is false/);
      const started = await desktop.ensureStarted();
      assert.equal(started.running, false);
      assert.match(started.reason ?? "", /desktop\.enabled is false/);
      const shot = await desktop.screenshot();
      assert.equal(shot.ok, false);
      assert.match(shot.ok === false ? shot.error : "", /desktop\.enabled is false/);
      const input = await desktop.input({ action: "start" });
      assert.equal(input.ok, false);
      assert.match(input.message, /desktop\.enabled is false/);
      assert.deepEqual(commands, [], "disabled runner does not invoke external commands");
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
      // #108: the password reaches x11vnc over stdin, never through argv.
      const prompted = h.calls.find((c) => c.command === "script");
      assert.match(prompted?.stdin ?? "", new RegExp(`^${plain}\\n${plain}\\ny\\n$`));
      assert.ok(existsSync(join(h.dataDir, "desktop", "vnc.pass")));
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
      run: async (command, args, env, stdin) => {
        calls.push({ command, args, env, stdin });
        if (command === "xdpyinfo") return { code: displayUp ? 0 : 1, stdout: "", stderr: "" };
        if (command === "dbus-daemon") {
          return { code: 0, stdout: "unix:path=/tmp/dbus-test,guid=abc\n4242\n", stderr: "" };
        }
        if (command === "script") {
          const target = quotedTarget(args[1]);
          if (target !== undefined) writeFileSync(target, "hashed\n");
        }
        if (command === "x11vnc" && args[0] === "-storepasswd") {
          writeFileSync(args[2] ?? "", "hashed\n");
        }
        // The panel window appears as soon as the panel is spawned; otherwise the start would poll
        // for it until the timeout in every fake.
        if (command === "xdotool" && args[0] === "search") {
          return { code: 0, stdout: "8388609\n", stderr: "" };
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
      const stores = calls.filter((c) => c.command === "script");
      assert.match(stores[0]?.stdin ?? "", /^hunter2\nhunter2\ny\n$/);
      assert.equal(
        calls.filter((c) => c.command === "x11vnc").length,
        0,
        "the password must not be passed in argv",
      );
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
      // #108: the log keeps the shape of the action, never what was typed.
      assert.equal(lines[2]?.text, undefined, "typed text must not be logged");
      assert.equal(lines[2]?.textChars, 7);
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
      assert.deepEqual(browser.args.slice(-2), ["--", "https://example.com"]);
    } finally {
      h.cleanup();
    }
  });

  it("rejects flag-shaped browser URLs without launching the browser (#240)", async () => {
    const h = harness();
    try {
      await h.desktop.input({ action: "start" });
      for (const url of [
        "--remote-debugging-port=9222",
        "-flag",
        "  --gpu-launcher=id",
        "",
        "https://example.com\n--flag",
      ]) {
        const result = await h.desktop.input({ action: "launch_browser", url });
        assert.equal(result.ok, false, `${JSON.stringify(url)} must be rejected`);
      }
      assert.equal(
        h.daemons.some((d) => d.command === "chromium"),
        false,
        "a rejected URL must never launch the browser",
      );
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

  it("seeds the panel over xfconf, not by writing the XML behind xfconfd's back", async () => {
    const h = harness();
    const home = mkdtempSync(join(tmpdir(), "phoenix-xfce-home-"));
    const previousHome = process.env.HOME;
    process.env.HOME = home;
    try {
      await h.desktop.ensureStarted();
      const xfconf = h.calls.filter((call) => call.command === "xfconf-query");
      assert.ok(xfconf.length > 0, "the panel is seeded through xfconf-query, the supported API");
      for (const call of xfconf) {
        assert.equal(
          call.env?.DBUS_SESSION_BUS_ADDRESS,
          "unix:path=/tmp/dbus-test,guid=abc",
          "xfconf-query must talk to the session bus the panel will use",
        );
      }
      // Seeding has to finish before the panel exists, or the panel autosaves its default layout.
      const commands = h.calls.map((call) => call.command);
      const lastXfconf = commands.lastIndexOf("xfconf-query");
      const panelProbe = h.calls.findIndex(
        (call) => call.command === "xdotool" && call.args[0] === "search",
      );
      assert.ok(panelProbe > lastXfconf, "the seed completes before the panel is even looked for");
      assert.equal(
        h.daemons.some((daemon) => daemon.command === "xfce4-panel"),
        true,
        "the panel is spawned after the seed",
      );
      const seedCalls = commands.filter((command) => command === "xfconf-query").length;

      // The old bug in one assertion: the layout used to be written to a path XFCE 4.20 never reads.
      assert.equal(
        existsSync(join(home, ".config", "xfce4", "xfce-perchannel-xml", "xfce4-panel.xml")),
        false,
        "no hand-written panel XML: xfconfd owns that file",
      );
      assert.equal(existsSync(join(home, ".config", "xfce4", ".phoenix-panel-seeded")), true);

      // A human rearranging the dock must survive the next start (seeding is marker-based).
      await h.desktop.ensureStarted();
      const after = h.calls.filter((call) => call.command === "xfconf-query").length;
      assert.equal(after, seedCalls, "the marker stops a second seed from touching the layout");
    } finally {
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      rmSync(home, { recursive: true, force: true });
      h.cleanup();
    }
  });

  it("docks the applications this image ships, and names them the way Debian does", () => {
    const installed = new Set([
      "/usr/share/applications/chromium.desktop",
      "/usr/share/applications/xfce4-terminal.desktop",
      "/usr/share/applications/org.xfce.mousepad.desktop",
      "/usr/share/applications/org.pwmt.zathura.desktop",
    ]);
    const items = resolveDockItems(["/usr/share/applications"], (path) => installed.has(path));
    assert.deepEqual(
      items.map((item) => item.desktopId),
      [
        "chromium.desktop",
        "xfce4-terminal.desktop",
        "org.xfce.mousepad.desktop",
        "org.pwmt.zathura.desktop",
      ],
      "only installed applications, under their real desktop ids",
    );
  });

  it("builds the xfconf commands the panel reads back as its dock", () => {
    const commands = buildPanelSeedCommands({
      launchers: [
        { pluginId: 2, desktopId: "chromium.desktop" },
        { pluginId: 3, desktopId: "xfce4-terminal.desktop" },
      ],
      tasklistId: 4,
      clockId: 5,
    });
    const find = (property: string) => commands.find((argv) => argv.includes(property));
    const values = (property: string) => {
      const argv = find(property);
      assert.ok(argv !== undefined, `a command must set ${property}`);
      return argv.reduce<string[]>((acc, arg, index) => {
        if (index > 0 && argv[index - 1] === "-s") acc.push(arg);
        return acc;
      }, []);
    };
    // The plugin list is what the dock actually renders; asserting it is asserting the bug that failed.
    assert.deepEqual(values("/panels/panel-2/plugin-ids"), ["2", "3"]);
    assert.deepEqual(values("/panels/panel-1/plugin-ids"), ["1", "4", "5"]);
    assert.deepEqual(values("/plugins/plugin-2/items"), ["chromium.desktop"]);
    assert.deepEqual(values("/plugins/plugin-3/items"), ["xfce4-terminal.desktop"]);
    assert.deepEqual(values("/plugins/plugin-2"), ["launcher"]);
    assert.deepEqual(values("/plugins/plugin-1"), ["applicationsmenu"]);
    // `-a` keeps a one-element launcher `items` an array; a scalar there drops the icon.
    assert.ok(find("/plugins/plugin-2/items")?.includes("-a"));
    // A stale default dock (demo launchers) would otherwise survive the merge.
    assert.deepEqual(commands[0], ["-c", "xfce4-panel", "-p", "/", "-r", "-R"]);
  });

  it("does not start a second panel when one is already running and the layout is seeded", async () => {
    const h = harness({ panelAlreadyUp: true });
    const home = mkdtempSync(join(tmpdir(), "phoenix-xfce-home-"));
    const previousHome = process.env.HOME;
    process.env.HOME = home;
    try {
      // Marker present = a human's layout (or ours from an earlier start): hands off entirely.
      mkdirSync(join(home, ".config", "xfce4"), { recursive: true });
      writeFileSync(join(home, ".config", "xfce4", ".phoenix-panel-seeded"), "done\n");
      await h.desktop.ensureStarted();
      assert.deepEqual(
        h.daemons.map((daemon) => daemon.command).filter((name) => name !== "x11vnc"),
        ["Xvfb", "xfwm4"],
        "no second xfce4-panel, and the running one is not killed",
      );
      const pkills = h.calls
        .filter((call) => call.command === "pkill")
        .map((call) => call.args.join(" "));
      assert.deepEqual(pkills, [], "never kill a panel it did not start");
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

describe("desktop hardening (#108)", () => {
  it("creates the state directory before spawning daemons on a clean boot", async () => {
    const h = harness();
    try {
      // A fresh data dir has no `desktop/` yet: `daemons.log` used to be opened first, so the
      // window manager and panel spawn failed silently.
      assert.equal(existsSync(join(h.dataDir, "desktop")), false);
      const started = await h.desktop.input({ action: "start" });
      assert.equal(started.ok, true, started.message);
      assert.deepEqual(h.spawnFailures, []);
      assert.ok(h.daemons.some((d) => d.command === "xfwm4"));
      assert.ok(h.daemons.some((d) => d.command === "xfce4-panel"));
      assert.ok(existsSync(join(h.dataDir, "desktop", "daemons.log")));
    } finally {
      h.cleanup();
    }
  });

  it("passes `--` so a leading dash is typed instead of parsed as a flag", async () => {
    const h = harness();
    try {
      await h.desktop.input({ action: "start" });
      const typed = await h.desktop.input({ action: "type", text: "--help" });
      assert.equal(typed.ok, true);
      const call = h.calls.find((c) => c.command === "xdotool" && c.args[0] === "type");
      assert.ok(call !== undefined);
      assert.deepEqual(call.args, ["type", "--delay", "12", "--", "--help"]);

      const key = await h.desktop.input({ action: "key", key: "ctrl+l" });
      assert.equal(key.ok, true);
      const keyCall = h.calls.find((c) => c.command === "xdotool" && c.args[0] === "key");
      assert.deepEqual(keyCall?.args, ["key", "--", "ctrl+l"]);
    } finally {
      h.cleanup();
    }
  });

  it("accepts keysyms and chords, and rejects flag-shaped values", async () => {
    const h = harness();
    try {
      await h.desktop.input({ action: "start" });
      for (const key of [
        "--window",
        "-a",
        "keysym; rm -rf /",
        "",
        "ctrl+alt+shift+super+x+Return",
      ]) {
        const result = await h.desktop.input({ action: "key", key });
        assert.equal(result.ok, false, `"${key}" must be rejected`);
      }
      assert.equal(
        h.calls.some((c) => c.command === "xdotool" && c.args[0] === "key"),
        false,
        "a rejected keysym must not reach xdotool",
      );
      for (const key of ["Return", "ctrl+l", "alt+Tab", "F5", "super+space"]) {
        assert.equal(isValidKeysym(key), true, `${key} is a valid chord`);
      }
      // Digits are keysyms: `ctrl+1` is how a browser switches to the first tab (#108 review).
      for (const key of ["1", "0", "ctrl+1", "alt+2", "0x41"]) {
        assert.equal(isValidKeysym(key), true, `${key} is a valid keysym or chord`);
      }
      // The delimiter is what stops flag injection, so a leading dash stays rejected either way.
      for (const key of ["-1", "--1", "ctrl+-"]) {
        assert.equal(isValidKeysym(key), false, `${key} must stay rejected`);
      }
    } finally {
      h.cleanup();
    }
  });

  it("stores the VNC password over stdin, not in argv", async () => {
    const h = harness({ vncPassword: "s3cret12" });
    try {
      await h.desktop.ensureStarted();
      assert.equal(
        h.calls.some((c) => c.args.some((arg) => arg.includes("s3cret12"))),
        false,
        "the password must never appear in argv",
      );
      const prompted = h.calls.find((c) => c.command === "script");
      assert.ok(prompted !== undefined, "expected the pty-prompt path");
      assert.match(prompted.stdin ?? "", /^s3cret12\ns3cret12\ny\n$/);
      assert.ok(existsSync(join(h.dataDir, "desktop", "vnc.pass")));
    } finally {
      h.cleanup();
    }
  });

  it("falls back to argv and says so when `script` is missing", async () => {
    const h = harness({ promptedStorepasswd: false });
    try {
      await h.desktop.input({ action: "start" });
      const fallback = h.calls.find((c) => c.command === "x11vnc" && c.args[0] === "-storepasswd");
      assert.ok(fallback !== undefined, "the fallback must still store a password");
      assert.ok(existsSync(join(h.dataDir, "desktop", "vnc.pass")));
    } finally {
      h.cleanup();
    }
  });

  it("kills a hung command instead of wedging the tool call", async () => {
    const runner = createDesktopRunner({ timeoutMs: 150 });
    const started = Date.now();
    const result = await runner("sleep", ["10"]);
    assert.equal(result.code, 124);
    assert.match(result.stderr, /timed out after 150ms/);
    assert.ok(Date.now() - started < 5_000, "the timeout must fire, not the sleep");
  });

  it("caps collected output", async () => {
    const runner = createDesktopRunner({ maxOutputBytes: 1_024 });
    const result = await runner("sh", ["-c", "printf 'x%.0s' $(seq 1 20000)"]);
    assert.equal(result.stdout.length, 1_024);
  });

  it("describes accurately what a stop signals", async () => {
    const h = harness();
    try {
      await h.desktop.input({ action: "start" });
      const stopped = await h.desktop.input({ action: "stop" });
      assert.equal(stopped.ok, true);
      assert.match(stopped.message, /Xvfb, x11vnc, xfwm4, xfce4-panel/);
      assert.doesNotMatch(stopped.message, /^\(processes keep their own lifetime\)/);
    } finally {
      h.cleanup();
    }
  });
});
