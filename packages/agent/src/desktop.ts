import { spawn } from "node:child_process";
import {
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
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
 * Headless desktop process manager (#78).
 *
 * Starts Xvfb → fluxbox → x11vnc → (optionally) the browser on first use, keeps them alive for the
 * life of the process, and records every synthetic input action as one JSONL line. Commands are
 * injected (`run`) so the whole sequence is testable without X.
 */

export type DesktopRunResult = { code: number; stdout: string; stderr: string };
export type DesktopRunner = (
  command: string,
  args: string[],
  env?: NodeJS.ProcessEnv,
) => Promise<DesktopRunResult>;

export type DesktopStatus = {
  enabled: boolean;
  running: boolean;
  display: string;
  geometry: string;
  vnc: {
    enabled: boolean;
    port: number;
    bind: string;
    passwordFile: string | null;
    /** Where the clear-text password lives: the config, or the generated `vnc-password.txt`. */
    passwordSource?: string | null;
  };
  persist: boolean;
  profileDir: string;
  browserRunning: boolean;
  /** Why the desktop is not running, when that is a decision rather than a failure. */
  reason?: string;
};

export type DesktopInputAction = {
  action: "move" | "click" | "type" | "key" | "scroll" | "launch_browser" | "start" | "stop";
  x?: number;
  y?: number;
  button?: number;
  text?: string;
  key?: string;
  direction?: "up" | "down";
  amount?: number;
  url?: string;
};

export interface DesktopDeps {
  config: () => DesktopConfig;
  /** Runtime data dir — holds the action log and the generated VNC password file. */
  dataDir: string;
  run?: DesktopRunner;
  /** Daemon launcher (Xvfb/fluxbox/x11vnc/browser). Injected in tests; real `spawn` otherwise. */
  spawnDaemon?: (command: string, args: string[], env: NodeJS.ProcessEnv) => boolean;
  now?: () => Date;
  log?: (line: string) => void;
}

export interface Desktop {
  status(): Promise<DesktopStatus>;
  ensureStarted(): Promise<DesktopStatus>;
  screenshot(): Promise<
    { ok: true; data: string; mimeType: string; note: string } | { ok: false; error: string }
  >;
  input(action: DesktopInputAction): Promise<{ ok: boolean; message: string }>;
  stop(): Promise<void>;
}

const START_TIMEOUT_MS = 10_000;
/** Flat background: a photo wallpaper roughly triples screenshot size, and screenshots cost tokens. */
const DESKTOP_BACKGROUND = "#101820";
/** Dock, left to right: the tasks an agent or a human actually performs on this box (#94). */
const DOCK_ITEMS = [
  "chromium.desktop",
  "xfce4-terminal.desktop",
  "thunar.desktop",
  "mousepad.desktop",
  "zathura.desktop",
  "xfce4-screenshooter.desktop",
  "xfce4-taskmanager.desktop",
] as const;
const POLL_MS = 150;

function defaultRunner(): DesktopRunner {
  return (command, args, env) =>
    new Promise((resolve) => {
      const child = spawn(command, args, {
        env: { ...process.env, ...env },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout?.on("data", (chunk: Buffer) => {
        stdout += chunk.toString("utf8");
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
      });
      child.on("error", (err) => resolve({ code: 127, stdout, stderr: `${stderr}${String(err)}` }));
      child.on("close", (code) => resolve({ code: code ?? 0, stdout, stderr }));
    });
}

/**
 * Fire-and-forget daemon start: `setsid … < /dev/null` in shell terms.
 *
 * stderr is redirected to a file rather than discarded: the first XFCE attempt died instantly because
 * `xfce4-panel` needs a D-Bus session, and `stdio: "ignore"` meant the reason went nowhere. A daemon
 * that fails to start must leave a trace.
 */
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

export function createDesktop(deps: DesktopDeps): Desktop {
  const run = deps.run ?? defaultRunner();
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

  /**
   * Write the panel layout and its launchers once per container (#94).
   *
   * XFCE stores the panel in `xfce4-panel.xml` and each launcher in its own `.rc`; writing both is
   * deterministic and cheap, and it means the dock is identical after every rebuild instead of
   * depending on whatever the last interactive session left behind. Existing files are never
   * overwritten, so a human who rearranges the dock keeps their layout.
   */
  function seedXfceConfiguration(): void {
    const home = process.env.HOME ?? "/home/phoenix";
    const configDir = join(home, ".config");
    const panelDir = join(configDir, "xfce4", "panel");
    const panelXml = join(configDir, "xfce4", "xfce-perchannel-xml", "xfce4-panel.xml");
    const marker = join(configDir, "xfce4", ".phoenix-panel-seeded");
    // Marker, not the panel file: xfce4-panel *autosaves* on exit, so "seed only if missing" kept a
    // layout it had already rewritten and could never correct it. Seeded once, then hands off.
    if (existsSync(marker)) return;
    try {
      mkdirSync(join(configDir, "xfce4", "xfce-perchannel-xml"), { recursive: true });
      mkdirSync(panelDir, { recursive: true });

      // A launcher plugin in 4.20 is a *directory* under panel/launcher-<id>/ holding the .desktop
      // files it shows, referenced from the plugin's `items` array. Hand-written `.rc` files are
      // silently ignored, which is why the first attempt produced a default dock (#94).
      const launcherPlugins: Array<{ id: number; desktopId: string }> = [];
      DOCK_ITEMS.forEach((desktopId, index) => {
        const id = index + 2;
        const dir = join(panelDir, `launcher-${String(id)}`);
        mkdirSync(dir, { recursive: true });
        const source = join("/usr/share/applications", desktopId);
        if (existsSync(source)) {
          copyFileSync(source, join(dir, desktopId));
          launcherPlugins.push({ id, desktopId });
        }
      });

      const tasklistId = launcherPlugins.length + 2;
      const clockId = tasklistId + 1;
      const topPlugins = [1, tasklistId, clockId];
      const dockPlugins = launcherPlugins.map((launcher) => launcher.id);
      writeFileSync(
        panelXml,
        `<?xml version="1.1" encoding="UTF-8"?>

<channel name="xfce4-panel" version="1.0">
  <property name="configver" type="int" value="2"/>
  <property name="panels" type="array">
    <value type="int" value="1"/>
    <value type="int" value="2"/>
    <property name="dark-mode" type="bool" value="true"/>
    <property name="panel-1" type="empty">
      <property name="position" type="string" value="p=6;x=0;y=0"/>
      <property name="length" type="uint" value="100"/>
      <property name="position-locked" type="bool" value="true"/>
      <property name="size" type="uint" value="26"/>
      <property name="plugin-ids" type="array">
${topPlugins.map((id) => `        <value type="int" value="${String(id)}"/>`).join("\n")}
      </property>
    </property>
    <property name="panel-2" type="empty">
      <property name="position" type="string" value="p=10;x=0;y=0"/>
      <property name="length" type="uint" value="1"/>
      <property name="position-locked" type="bool" value="true"/>
      <property name="size" type="uint" value="44"/>
      <property name="plugin-ids" type="array">
${dockPlugins.map((id) => `        <value type="int" value="${String(id)}"/>`).join("\n")}
      </property>
    </property>
  </property>
  <property name="plugins" type="empty">
    <property name="plugin-1" type="string" value="applicationsmenu"/>
${launcherPlugins
  .map(
    (
      launcher,
    ) => `    <property name="plugin-${String(launcher.id)}" type="string" value="launcher">
      <property name="items" type="array">
        <value type="string" value="${launcher.desktopId}"/>
      </property>
    </property>`,
  )
  .join("\n")}
    <property name="plugin-${String(tasklistId)}" type="string" value="tasklist"/>
    <property name="plugin-${String(clockId)}" type="string" value="clock"/>
  </property>
</channel>
`,
        "utf8",
      );
      writeFileSync(marker, `${new Date().toISOString()}\n`, "utf8");
      log("[desktop] seeded XFCE top bar and dock launchers");
    } catch (err) {
      log(`[desktop] could not seed the XFCE panel (defaults will be used): ${String(err)}`);
    }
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

  async function ensurePasswordFile(config: DesktopConfig): Promise<string | null> {
    if (!config.vnc.enabled) return null;
    mkdirSync(stateDir, { recursive: true });
    // An explicitly configured password always wins and is re-stored, so changing it in
    // phoenix.config.json takes effect on the next start rather than never.
    if (config.vnc.password !== undefined) {
      const stored = await run("x11vnc", ["-storepasswd", config.vnc.password, passFile]);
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
      const stored = await run("x11vnc", ["-storepasswd", password, passFile]);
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
    seedXfceConfiguration();
    // XFCE needs a D-Bus session bus: `xfce4-panel` exits immediately without one ("Failed to execute
    // child process dbus-launch"), taking the dock with it. Start one ourselves — dbus-daemon ships in
    // the base image, so no new package is needed.
    const desktopEnv = await ensureSessionBus(env);
    const logFile = join(stateDir, "daemons.log");
    await run("xsetroot", ["-solid", DESKTOP_BACKGROUND], desktopEnv);
    spawnDaemon("xfwm4", [], desktopEnv, logFile);
    await sleep(300);
    spawnDaemon("xfce4-panel", [], desktopEnv, logFile);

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

  async function input(action: DesktopInputAction): Promise<{ ok: boolean; message: string }> {
    const config = deps.config();
    const env = { DISPLAY: desktopDisplay(config) };
    if (action.action === "stop") {
      await stop();
      record({ ts: now().toISOString(), action: "stop" });
      return { ok: true, message: "desktop stopped (processes keep their own lifetime)" };
    }
    const current = await ensureStarted();
    if (!current.running) return { ok: false, message: current.reason ?? "desktop is not running" };

    const window = await activeWindow(env);
    const stamp = now().toISOString();
    const settle = () => sleep(config.inputSettleMs);

    switch (action.action) {
      case "move": {
        if (action.x === undefined || action.y === undefined) {
          return { ok: false, message: "move needs x and y" };
        }
        const result = await run("xdotool", ["mousemove", String(action.x), String(action.y)], env);
        record({ ts: stamp, action: "move", x: action.x, y: action.y, window });
        await settle();
        return {
          ok: result.code === 0,
          message: result.stderr.trim() || `moved to ${action.x},${action.y}`,
        };
      }
      case "click": {
        if (action.x === undefined || action.y === undefined) {
          return { ok: false, message: "click needs x and y" };
        }
        const button = action.button ?? 1;
        await run("xdotool", ["mousemove", String(action.x), String(action.y)], env);
        const result = await run("xdotool", ["click", String(button)], env);
        record({ ts: stamp, action: "click", x: action.x, y: action.y, button, window });
        await settle();
        return {
          ok: result.code === 0,
          message: result.stderr.trim() || `clicked ${button} at ${action.x},${action.y}`,
        };
      }
      case "type": {
        if (action.text === undefined) return { ok: false, message: "type needs text" };
        const result = await run("xdotool", ["type", "--delay", "12", action.text], env);
        record({ ts: stamp, action: "type", text: action.text, window });
        await settle();
        return {
          ok: result.code === 0,
          message: result.stderr.trim() || `typed ${action.text.length} characters`,
        };
      }
      case "key": {
        if (action.key === undefined)
          return { ok: false, message: "key needs a keysym, e.g. Return or ctrl+l" };
        const result = await run("xdotool", ["key", action.key], env);
        record({ ts: stamp, action: "key", key: action.key, window });
        await settle();
        return { ok: result.code === 0, message: result.stderr.trim() || `pressed ${action.key}` };
      }
      case "scroll": {
        const direction = action.direction ?? "down";
        const amount = Math.max(1, Math.min(20, action.amount ?? 3));
        const button = direction === "up" ? 4 : 5;
        const result = await run(
          "xdotool",
          ["click", "--repeat", String(amount), String(button)],
          env,
        );
        record({ ts: stamp, action: "scroll", direction, amount, window });
        await settle();
        return {
          ok: result.code === 0,
          message: result.stderr.trim() || `scrolled ${direction} ${amount}`,
        };
      }
      case "launch_browser": {
        browserRunning = spawnDaemon(config.browser, buildBrowserArgs(config, action.url), env);
        record({ ts: stamp, action: "launch_browser", url: action.url, window });
        await settle();
        return {
          ok: browserRunning,
          message: browserRunning
            ? `launched ${config.browser}${action.url === undefined ? "" : ` at ${action.url}`} (profile: ${config.profileDir})`
            : `failed to launch ${config.browser}`,
        };
      }
      case "start": {
        // ensureStarted() already logged this action; logging again would double every start.
        return { ok: true, message: `desktop started on ${desktopDisplay(config)}` };
      }
      default:
        return { ok: false, message: `unknown action ${String(action.action)}` };
    }
  }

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
