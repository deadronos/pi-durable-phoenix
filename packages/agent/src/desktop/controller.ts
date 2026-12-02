import { spawn } from "node:child_process";
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { createDesktopRunner } from "./runner.ts";
import { seedXfceConfiguration } from "./panel.ts";
import { createDesktopInputHandler } from "./input-handler.ts";
import type { Desktop, DesktopDeps, DesktopStatus } from "./types.ts";
import {
  buildBrowserArgs,
  buildX11VncArgs,
  buildXvfbArgs,
  type DesktopAction,
  type DesktopConfig,
  desktopDisplay,
  formatDesktopAction,
} from "@pi-phoenix/core";

/**
 * Headless desktop lifecycle owner (#78).
 *
 * Starts Xvfb → fluxbox → x11vnc → (optionally) the browser on first use, keeps them alive for the
 * life of the process, and records every synthetic input action as one JSONL line. Commands are
 * injected (`run`) so the whole sequence is testable without X.
 */

const DESKTOP_BACKGROUND = "#101820";
const POLL_MS = 150;

const START_TIMEOUT_MS = 10_000;
function spawnDetached(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  logFile?: string,
): boolean {
  try {
    let stderr: number | "ignore" = "ignore";
    if (logFile !== undefined) {
      stderr = openSync(logFile, "a");
    }
    const child = spawn(command, args, {
      env: { ...process.env, ...env },
      detached: true,
      stdio: ["ignore", "ignore", stderr],
    });
    if (typeof stderr === "number") closeSync(stderr);
    child.unref();
    return true;
  } catch {
    return false;
  }
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * `xdotool key` arguments are keysym names and chords (`Return`, `ctrl+l`, `alt+Tab`). Anything
 * else is not a keystroke, and a value starting with `-` would be parsed as an xdotool flag (#108).
 *
 * Digits are keysyms in their own right: `xdotool key 1` and `ctrl+1` are how a browser switches
 * tabs, so a letters-only rule silently broke tab switching (review finding on #108).
 */
/** Single-quote a value for `sh -c` (used only for the `script` wrapper, never for user input). */
function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

export function createDesktop(deps: DesktopDeps): Desktop {
  const run = deps.run ?? createDesktopRunner();
  const spawnDaemon = deps.spawnDaemon ?? spawnDetached;
  const now = deps.now ?? (() => new Date());
  const log = deps.log ?? (() => {});
  const stateDir = join(deps.dataDir, "desktop");
  const passFile = join(stateDir, "vnc.pass");
  /** Clear-text twin of the hash file, written only when the password was generated. */
  const plainPasswordFile = join(stateDir, "vnc-password.txt");
  const actionLogPath = join(stateDir, "desktop-actions.jsonl");
  const screenshotPath = join(stateDir, "screen.png");
  let started = false;
  let browserRunning = false;
  let sessionBusAddress: string | undefined;
  let sessionBusPid = 0;

  function record(action: DesktopAction): void {
    try {
      mkdirSync(stateDir, { recursive: true });
      writeFileSync(actionLogPath, formatDesktopAction(action), { flag: "a" });
    } catch (err) {
      log(`[desktop] action log write failed: ${String(err)}`);
    }
  }

  async function activeWindow(env: NodeJS.ProcessEnv): Promise<string | undefined> {
    const result = await run("xdotool", ["getactivewindow", "getwindowname"], env);
    const title = result.stdout.trim();
    return result.code === 0 && title !== "" ? title : undefined;
  }

  async function displayReady(env: NodeJS.ProcessEnv): Promise<boolean> {
    const result = await run("xdpyinfo", [], env);
    return result.code === 0;
  }

  /** Is an `xfce4-panel` window already mapped on this display? Display-wide, not per session bus. */
  async function panelWindowPresent(env: NodeJS.ProcessEnv): Promise<boolean> {
    const result = await run("xdotool", ["search", "--class", "xfce4-panel"], env);
    return result.code === 0 && /\d/.test(result.stdout);
  }

  async function waitForPanelWindow(env: NodeJS.ProcessEnv): Promise<void> {
    const deadline = Date.now() + START_TIMEOUT_MS;
    while (Date.now() < deadline && !(await panelWindowPresent(env))) {
      await sleep(POLL_MS);
    }
    // The window exists before GTK has drawn the launcher icons into it.
    await sleep(POLL_MS * 2);
  }

  async function ensureSessionBus(env: NodeJS.ProcessEnv): Promise<NodeJS.ProcessEnv> {
    if (sessionBusAddress !== undefined) {
      return { ...env, DBUS_SESSION_BUS_ADDRESS: sessionBusAddress };
    }
    if (process.env.DBUS_SESSION_BUS_ADDRESS !== undefined) {
      sessionBusAddress = process.env.DBUS_SESSION_BUS_ADDRESS;
      return env;
    }
    const bus = await run("dbus-daemon", [
      "--session",
      "--fork",
      "--print-address=1",
      "--print-pid=1",
    ]);
    const [address, pid] = bus.stdout
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== "");
    if (bus.code !== 0 || address === undefined) {
      log(`[desktop] could not start a D-Bus session bus: ${bus.stderr.trim()}`);
      return env;
    }
    sessionBusAddress = address;
    sessionBusPid = Number.parseInt(pid ?? "", 10);
    return { ...env, DBUS_SESSION_BUS_ADDRESS: address };
  }

  /**
   * Write `x11vnc`'s password file without putting the password in `argv` (#108): `x11vnc
   * -storepasswd pass file` is visible to every process that can read `/proc/<pid>/cmdline`.
   * `-storepasswd <file>` prompts instead, and `script` gives it the pty it insists on, so the
   * password arrives on stdin. If `script` is unavailable it falls back to `argv` and says so.
   */
  async function storeVncPassword(
    password: string,
    env: NodeJS.ProcessEnv,
  ): Promise<{ code: number; stderr: string }> {
    const prompted = await run(
      "script",
      ["-qec", `x11vnc -storepasswd ${shellQuote(passFile)}`, "/dev/null"],
      env,
      // Password, verification, and the "Write password to …? [y]/n" confirmation.
      `${password}\n${password}\ny\n`,
    );
    if (prompted.code === 0 && existsSync(passFile)) return prompted;
    log(
      `[desktop] prompting x11vnc for the password did not work (${prompted.stderr.trim() || `exit ${String(prompted.code)}`}); storing it from argv instead — it is briefly visible in /proc`,
    );
    return run("x11vnc", ["-storepasswd", password, passFile], env);
  }

  async function ensurePasswordFile(config: DesktopConfig): Promise<string | null> {
    if (!config.vnc.enabled) return null;
    mkdirSync(stateDir, { recursive: true });
    const env = { DISPLAY: desktopDisplay(config) };
    // An explicitly configured password always wins and is re-stored, so changing it in
    // phoenix.config.json takes effect on the next start rather than never.
    if (config.vnc.password !== undefined) {
      const stored = await storeVncPassword(config.vnc.password, env);
      if (stored.code !== 0 || !existsSync(passFile)) {
        log(`[desktop] could not store the configured VNC password: ${stored.stderr.trim()}`);
        return null;
      }
    } else if (!existsSync(passFile)) {
      // x11vnc needs its own hashed file. Generate it (awaited) — starting the server against a
      // not-yet-written file is the classic way to end up with an unauthenticated VNC. The clear
      // text goes beside it: `x11vnc -storepasswd` is one-way, and a password nobody can read is a
      // lockout, not a credential.
      const password = randomPassword().slice(0, 8);
      const stored = await storeVncPassword(password, env);
      if (stored.code !== 0 || !existsSync(passFile)) {
        log(`[desktop] could not generate a VNC password file: ${stored.stderr.trim()}`);
        return null;
      }
      writeFileSync(plainPasswordFile, `${password}\n`, { mode: 0o600 });
    }
    try {
      chmodSync(passFile, 0o600);
    } catch {
      // Best effort; the file lives on the runtime volume.
    }
    return passFile;
  }

  async function ensureStarted(): Promise<DesktopStatus> {
    const config = deps.config();
    const base = await baseStatus(config);
    if (!config.enabled) {
      return { ...base, reason: "desktop.enabled is false in phoenix.config.json" };
    }
    if (started && (await displayReady({ DISPLAY: desktopDisplay(config) }))) {
      return { ...base, running: true };
    }

    const env = { DISPLAY: desktopDisplay(config) };
    // `spawnDaemon(…, logFile)` opens `desktop/daemons.log` before any action is recorded, so a
    // clean boot used to throw ENOENT here and the spawn failed silently (#108).
    try {
      mkdirSync(stateDir, { recursive: true });
    } catch (err) {
      return {
        ...base,
        reason: `desktop state directory ${stateDir} is not writable: ${String(err)}`,
      };
    }
    try {
      if (!config.persist) {
        // Disposable mode: no cookies, no logins, nothing to leak between tasks.
        rmSync(config.profileDir, { recursive: true, force: true });
      }
      mkdirSync(config.profileDir, { recursive: true });
    } catch (err) {
      return {
        ...base,
        reason: `browser profile directory ${config.profileDir} is not writable: ${String(err)}`,
      };
    }

    if (!(await displayReady(env))) {
      const x11 = "/tmp/.X11-unix";
      if (!existsSync(x11)) {
        // Xvfb cannot create this as non-root; the image pre-creates it, this is the fallback.
        await run("sudo", ["mkdir", "-p", x11]);
        await run("sudo", ["chmod", "1777", x11]);
      }
      if (!spawnDaemon("Xvfb", buildXvfbArgs(config), env)) {
        return { ...base, reason: "failed to spawn Xvfb" };
      }
      const deadline = Date.now() + START_TIMEOUT_MS;
      while (Date.now() < deadline && !(await displayReady(env))) {
        await sleep(POLL_MS);
      }
      if (!(await displayReady(env))) return { ...base, reason: "Xvfb did not become ready" };
    }

    // A window manager is required for focus and for click-to-raise; without it clicks land on the
    // wrong window and keyboard input has nowhere to go. XFCE (#94) also brings the panel, app menu,
    // file manager and PDF viewer that make a human takeover possible without knowing keybindings.
    //
    // XFCE needs a D-Bus session bus: `xfce4-panel` exits immediately without one ("Failed to execute
    // child process dbus-launch"), taking the dock with it. Start one ourselves — dbus-daemon ships in
    // the base image, so no new package is needed. The bus comes first because `xfconf-query` seeds
    // the panel over it.
    const desktopEnv = await ensureSessionBus(env);
    const logFile = join(stateDir, "daemons.log");
    await run("xsetroot", ["-solid", DESKTOP_BACKGROUND], desktopEnv);
    // Seed before the panel starts: `xfconf-query` starts `xfconfd` on demand, and a panel that finds
    // a finished layout at startup never autosaves its own default over it (#94).
    const seeded = await seedXfceConfiguration({ env: desktopEnv, run, log });
    spawnDaemon("xfwm4", [], desktopEnv, logFile);
    await sleep(300);
    // One panel per display. A panel left over from before an agent restart is still on the *old*
    // session bus, so it cannot be reconfigured from here — if we just laid out a fresh dock, that
    // stale panel is showing the default one and has to go; otherwise leave a human's panel alone.
    const panelUp = await panelWindowPresent(env);
    if (panelUp && !seeded) {
      log("[desktop] an xfce4-panel is already running on this display, leaving it alone");
    } else {
      if (panelUp) await run("pkill", ["-x", "xfce4-panel"]);
      spawnDaemon("xfce4-panel", [], desktopEnv, logFile);
      // A screenshot taken the instant after the spawn catches an unmapped panel and looks like the
      // seeding failed. Wait for the panel window before reporting the desktop as up.
      await waitForPanelWindow(env);
    }

    const pass = await ensurePasswordFile(config);
    if (config.vnc.enabled && pass !== null) {
      spawnDaemon("x11vnc", buildX11VncArgs(config, pass), env);
    }

    if (config.autoStartBrowser && !browserRunning) {
      browserRunning = spawnDaemon(config.browser, buildBrowserArgs(config), env);
    }

    started = true;
    record({ ts: now().toISOString(), action: "start" });
    return { ...(await baseStatus(config)), running: true };
  }

  async function baseStatus(config: DesktopConfig): Promise<DesktopStatus> {
    return {
      enabled: config.enabled,
      running: started,
      display: desktopDisplay(config),
      geometry: config.geometry,
      vnc: {
        enabled: config.vnc.enabled,
        port: config.vnc.port,
        bind: config.vnc.bind,
        passwordFile: config.vnc.enabled && existsSync(passFile) ? passFile : null,
        passwordSource:
          config.vnc.password !== undefined
            ? "config"
            : existsSync(plainPasswordFile)
              ? plainPasswordFile
              : null,
      },
      persist: config.persist,
      profileDir: config.profileDir,
      browserRunning,
    };
  }

  async function screenshot(): Promise<
    { ok: true; data: string; mimeType: string; note: string } | { ok: false; error: string }
  > {
    const config = deps.config();
    const current = await ensureStarted();
    if (!current.running) return { ok: false, error: current.reason ?? "desktop is not running" };

    const env = { DISPLAY: desktopDisplay(config) };
    rmSync(screenshotPath, { force: true });
    const shot = await run("scrot", ["-o", screenshotPath], env);
    if (shot.code !== 0 || !existsSync(screenshotPath)) {
      return {
        ok: false,
        error: `scrot failed (${shot.code}): ${shot.stderr.trim() || shot.stdout.trim()}`,
      };
    }
    const bytes = readFileSync(screenshotPath);
    if (bytes.byteLength > config.screenshotMaxBytes) {
      return {
        ok: false,
        error: `screenshot is ${bytes.byteLength} bytes, over desktop.screenshotMaxBytes (${config.screenshotMaxBytes})`,
      };
    }
    return {
      ok: true,
      data: bytes.toString("base64"),
      mimeType: "image/png",
      note: `${bytes.byteLength} bytes · display ${desktopDisplay(config)} · ${config.geometry}`,
    };
  }

  const input = createDesktopInputHandler({
    config: () => deps.config(),
    run,
    ensureStarted,
    activeWindow,
    record,
    now,
    settle: sleep,
    stop,
    launchBrowser: (config, url) => {
      browserRunning = spawnDaemon(config.browser, buildBrowserArgs(config, url), {
        DISPLAY: desktopDisplay(config),
      });
    },
    isBrowserRunning: () => browserRunning,
  });

  async function stop(): Promise<void> {
    started = false;
    browserRunning = false;
    // The X server and VNC server are detached daemons; `pkill` is the honest way to stop them
    // without tracking pids across restarts.
    // `-x` matches the process name exactly: `pkill -f x11vnc` would also kill any shell whose
    // command line merely mentions x11vnc, including the agent's own bash calls.
    if (sessionBusPid > 0) {
      try {
        process.kill(sessionBusPid);
      } catch {
        // Already gone.
      }
      sessionBusPid = 0;
      sessionBusAddress = undefined;
    }
    // The window manager and panel must go too. Leaving them made every stop/start accumulate a
    // panel — two clocks, and the stale one keeps the compositing selection, so the new WM reports
    // "another compositing manager is running" (#94 follow-up).
    await run("pkill", ["-x", "xfwm4"]);
    await run("pkill", ["-x", "xfce4-panel"]);
    // Session buses we started (there is no system bus in this container, so this is safe).
    await run("pkill", ["-x", "dbus-daemon"]);
    await run("pkill", ["-x", "Xvfb"]);
    await run("pkill", ["-x", "x11vnc"]);
  }

  async function inspect(): Promise<DesktopStatus> {
    const config = deps.config();
    const base = await baseStatus(config);
    const running = config.enabled && (await displayReady({ DISPLAY: desktopDisplay(config) }));
    return {
      ...base,
      running,
      reason: config.enabled ? undefined : "desktop.enabled is false in phoenix.config.json",
    };
  }

  return { status: inspect, ensureStarted, screenshot, input, stop };
}

function randomPassword(): string {
  const alphabet = "abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => alphabet[byte % alphabet.length]).join("");
}
