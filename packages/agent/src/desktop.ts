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
  /** Written to the child's stdin, which lets a secret stay out of `argv` (#108). */
  stdin?: string,
) => Promise<DesktopRunResult>;

/** A hung `xdotool`/`scrot` used to wedge the whole tool call; 30 s is generous for a keystroke. */
export const RUN_TIMEOUT_MS = 30_000;
/** Output beyond this is dropped: a runaway `--repeat` must not fill memory. */
export const RUN_MAX_OUTPUT_BYTES = 1_048_576;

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
  /**
   * Daemon launcher (Xvfb/xfwm4/xfce4-panel/x11vnc/browser). Injected in tests; real `spawn`
   * otherwise. `logFile` receives the daemon's stderr — the directory must already exist (#108).
   */
  spawnDaemon?: (
    command: string,
    args: string[],
    env: NodeJS.ProcessEnv,
    logFile?: string,
  ) => boolean;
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
/**
 * Dock, left to right: the tasks an agent or a human actually performs on this box (#94).
 *
 * Each entry lists candidate desktop ids, because the same application ships under different file
 * names depending on the distro — Debian 13 has `org.xfce.mousepad.desktop`, not
 * `mousepad.desktop`, and `org.pwmt.zathura.desktop`, not `zathura.desktop`. The first candidate that
 * exists wins; an application that is not installed is skipped instead of becoming a dead button.
 */
const DOCK_ITEMS: ReadonlyArray<readonly string[]> = [
  ["chromium.desktop", "chromium-browser.desktop"],
  ["xfce4-terminal.desktop", "xfce4-terminal-emulator.desktop"],
  ["thunar.desktop"],
  ["org.xfce.mousepad.desktop", "mousepad.desktop"],
  ["org.pwmt.zathura.desktop", "zathura.desktop"],
  ["xfce4-screenshooter.desktop"],
  ["xfce4-taskmanager.desktop"],
];
/** The xfconf channel the panel owns; `xfconf-query -c xfce4-panel -l` is its live contents. */
const PANEL_CHANNEL = "xfce4-panel";
const POLL_MS = 150;

/** Keep at most `maxBytes` of collected output; the rest is dropped, not buffered. */
function appendCapped(current: string, chunk: Buffer, maxBytes: number): string {
  const remaining = maxBytes - current.length;
  if (remaining <= 0) return current;
  return current + chunk.subarray(0, remaining).toString("utf8");
}

/**
 * `spawn`-based runner. The limits are parameters so a test can prove them without waiting 30 s.
 */
export function createDesktopRunner(
  limits: { timeoutMs?: number; maxOutputBytes?: number } = {},
): DesktopRunner {
  const timeoutMs = limits.timeoutMs ?? RUN_TIMEOUT_MS;
  const maxOutputBytes = limits.maxOutputBytes ?? RUN_MAX_OUTPUT_BYTES;
  return (command, args, env, stdin) =>
    new Promise((resolve) => {
      const child = spawn(command, args, {
        env: { ...process.env, ...env },
        stdio: [stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGKILL");
      }, timeoutMs);
      timer.unref();
      child.stdout?.on("data", (chunk: Buffer) => {
        stdout = appendCapped(stdout, chunk, maxOutputBytes);
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        stderr = appendCapped(stderr, chunk, maxOutputBytes);
      });
      if (stdin !== undefined) {
        child.stdin?.on("error", () => {
          // The child may exit before reading stdin; the exit code tells the story.
        });
        child.stdin?.end(stdin);
      }
      const finish = (result: DesktopRunResult) => {
        clearTimeout(timer);
        resolve(result);
      };
      child.on("error", (err) => finish({ code: 127, stdout, stderr: `${stderr}${String(err)}` }));
      child.on("close", (code) =>
        finish(
          timedOut
            ? {
                code: 124,
                stdout,
                stderr:
                  `${stderr}${command} timed out after ${String(timeoutMs)}ms and was killed`.trim(),
              }
            : { code: code ?? 0, stdout, stderr },
        ),
      );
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

/**
 * `xdotool key` arguments are keysym names and chords (`Return`, `ctrl+l`, `alt+Tab`). Anything
 * else is not a keystroke, and a value starting with `-` would be parsed as an xdotool flag (#108).
 *
 * Digits are keysyms in their own right: `xdotool key 1` and `ctrl+1` are how a browser switches
 * tabs, so a letters-only rule silently broke tab switching (review finding on #108).
 */
const KEYSYM_PART = /^(?:[A-Za-z][A-Za-z0-9_]{0,31}|[0-9]|0x[0-9a-fA-F]{1,4})$/;

export function isValidKeysym(key: string): boolean {
  if (key.length === 0 || key.length > 64) return false;
  const parts = key.split("+");
  if (parts.length > 4) return false;
  return parts.every((part) => KEYSYM_PART.test(part));
}

/** Single-quote a value for `sh -c` (used only for the `script` wrapper, never for user input). */
function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

/** Where `.desktop` files live, most specific first (`~/.local/share` overrides the system list). */
export function desktopApplicationDirs(home: string): string[] {
  return [join(home, ".local", "share", "applications"), "/usr/share/applications"];
}

/** Resolve `DOCK_ITEMS` to the desktop files this image actually ships. */
export function resolveDockItems(
  applicationDirs: readonly string[],
  exists: (path: string) => boolean = existsSync,
): Array<{ desktopId: string; path: string }> {
  const resolved: Array<{ desktopId: string; path: string }> = [];
  for (const candidates of DOCK_ITEMS) {
    for (const desktopId of candidates) {
      const path = applicationDirs
        .map((dir) => join(dir, desktopId))
        .find((candidate) => exists(candidate));
      if (path !== undefined) {
        resolved.push({ desktopId, path });
        break;
      }
    }
  }
  return resolved;
}

type XfconfArgv = string[];

function setScalar(property: string, type: string, value: string): XfconfArgv {
  return ["-c", PANEL_CHANNEL, "-p", property, "-n", "-t", type, "-s", value];
}

/** `-a` forces a one-element array; without it xfconf stores a scalar and the panel drops the item. */
function setArray(property: string, type: string, values: readonly string[]): XfconfArgv {
  return [
    "-c",
    PANEL_CHANNEL,
    "-p",
    property,
    "-n",
    "-a",
    ...values.flatMap((value) => ["-t", type, "-s", value]),
  ];
}

/**
 * The `xfconf-query` invocations that build the panel (#94).
 *
 * Split out from the seeding itself so a test can assert the *values the panel will read back* — the
 * thing that actually failed — instead of "some file was written". Verified against a live panel:
 * `xfconf-query -c xfce4-panel -p /panels/panel-2/plugin-ids` then lists the dock launchers.
 */
export function buildPanelSeedCommands(input: {
  launchers: ReadonlyArray<{ pluginId: number; desktopId: string }>;
  tasklistId: number;
  clockId: number;
}): XfconfArgv[] {
  const { launchers, tasklistId, clockId } = input;
  const commands: XfconfArgv[] = [
    // Start from an empty channel: a container upgraded from the broken version still carries the
    // panel's default dock (demo launchers, showdesktop, directorymenu), and merging into that would
    // leave the demo items sitting next to ours.
    ["-c", PANEL_CHANNEL, "-p", "/", "-r", "-R"],
    setScalar("/configver", "int", "2"),
    setArray("/panels", "int", ["1", "2"]),
    setScalar("/panels/dark-mode", "bool", "true"),
    setScalar("/plugins/plugin-1", "string", "applicationsmenu"),
  ];
  for (const launcher of launchers) {
    const plugin = `/plugins/plugin-${String(launcher.pluginId)}`;
    commands.push(setScalar(plugin, "string", "launcher"));
    commands.push(setArray(`${plugin}/items`, "string", [launcher.desktopId]));
  }
  commands.push(setScalar(`/plugins/plugin-${String(tasklistId)}`, "string", "tasklist"));
  commands.push(setScalar(`/plugins/plugin-${String(clockId)}`, "string", "clock"));

  // panel-1: top bar with the application menu, the task list and the clock.
  commands.push(
    setScalar("/panels/panel-1/position", "string", "p=6;x=0;y=0"),
    setScalar("/panels/panel-1/length", "uint", "100"),
    setScalar("/panels/panel-1/size", "uint", "28"),
    setScalar("/panels/panel-1/position-locked", "bool", "true"),
    setArray("/panels/panel-1/plugin-ids", "int", ["1", String(tasklistId), String(clockId)]),
  );
  // panel-2: the dock. `length=1` + `p=10` means "as wide as its contents, bottom centre".
  commands.push(
    setScalar("/panels/panel-2/position", "string", "p=10;x=0;y=0"),
    setScalar("/panels/panel-2/length", "uint", "1"),
    setScalar("/panels/panel-2/size", "uint", "44"),
    setScalar("/panels/panel-2/position-locked", "bool", "true"),
    setArray(
      "/panels/panel-2/plugin-ids",
      "int",
      launchers.map((launcher) => String(launcher.pluginId)),
    ),
  );
  return commands;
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

  /**
   * Seed the panel layout and its launchers once per container (#94).
   *
   * Through `xfconf-query`, never by writing `xfce4-panel.xml`: `xfconfd` owns that file, keeps the
   * channel in memory, and rewrites the file behind any writer it did not see — so a hand-written
   * XML is either never read (XFCE 4.20 reads `~/.config/xfce4/xfconf/xfce-perchannel-xml/`, one
   * directory deeper than the old code wrote) or silently discarded. `xfconf-query` is the same API
   * the panel's own preferences dialog uses, so the values stick.
   *
   * Runs *before* `xfce4-panel` is spawned, so the panel finds a complete layout on startup instead
   * of autosaving its default one. The marker keeps a human's rearranged dock intact.
   */
  async function seedXfceConfiguration(env: NodeJS.ProcessEnv): Promise<boolean> {
    const home = process.env.HOME ?? "/home/phoenix";
    const xfceDir = join(home, ".config", "xfce4");
    const panelDir = join(xfceDir, "panel");
    const marker = join(xfceDir, ".phoenix-panel-seeded");
    if (existsSync(marker)) return false;

    const launchers: Array<{ pluginId: number; desktopId: string }> = [];
    try {
      mkdirSync(panelDir, { recursive: true });
      // A launcher plugin in 4.20 is a *directory* under panel/launcher-<id>/ holding the .desktop
      // files it shows; the plugin's `items` array names them. Hand-written `.rc` files are ignored.
      resolveDockItems(desktopApplicationDirs(home)).forEach((item, index) => {
        const pluginId = index + 2;
        const dir = join(panelDir, `launcher-${String(pluginId)}`);
        mkdirSync(dir, { recursive: true });
        copyFileSync(item.path, join(dir, item.desktopId));
        launchers.push({ pluginId, desktopId: item.desktopId });
      });
    } catch (err) {
      log(`[desktop] could not write the dock launcher directories: ${String(err)}`);
    }

    const tasklistId = launchers.length + 2;
    const commands = buildPanelSeedCommands({
      launchers,
      tasklistId,
      clockId: tasklistId + 1,
    });
    let failures = 0;
    for (const argv of commands) {
      const result = await run("xfconf-query", argv, env);
      if (result.code !== 0) {
        failures += 1;
        log(
          `[desktop] xfconf-query ${argv.join(" ")} failed (${String(result.code)}): ${result.stderr.trim()}`,
        );
      }
    }
    if (failures > 0) {
      // No marker on a partial seed: the next start retries the whole layout instead of keeping a
      // half-built panel forever. Seeding only ever succeeds or is retried, it never half-wins.
      log(`[desktop] XFCE panel seeding incomplete (${String(failures)} failed commands)`);
      return false;
    }
    writeFileSync(marker, `${new Date().toISOString()}\n`, "utf8");
    log(
      `[desktop] seeded the XFCE panel through xfconf: dock=${launchers
        .map((launcher) => launcher.desktopId)
        .join(",")}`,
    );
    return true;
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
    const seeded = await seedXfceConfiguration(desktopEnv);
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

  async function input(action: DesktopInputAction): Promise<{ ok: boolean; message: string }> {
    const config = deps.config();
    const env = { DISPLAY: desktopDisplay(config) };
    if (action.action === "stop") {
      await stop();
      record({ ts: now().toISOString(), action: "stop" });
      return {
        ok: true,
        message:
          "desktop stopped: Xvfb, x11vnc, xfwm4, xfce4-panel and the session bus were signalled to exit; processes started by other means keep their own lifetime",
      };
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
        // `--` ends xdotool's option parsing: text starting with `-` is typed, not read as a flag.
        const result = await run("xdotool", ["type", "--delay", "12", "--", action.text], env);
        // The action log says how much was typed, never what (#108): a password typed into a
        // browser form must not be replayed from a JSONL file.
        record({ ts: stamp, action: "type", textChars: action.text.length, window });
        await settle();
        return {
          ok: result.code === 0,
          message: result.stderr.trim() || `typed ${action.text.length} characters`,
        };
      }
      case "key": {
        if (action.key === undefined)
          return { ok: false, message: "key needs a keysym, e.g. Return or ctrl+l" };
        if (!isValidKeysym(action.key)) {
          return {
            ok: false,
            message: `key must be keysym names or chords (e.g. Return, ctrl+l), got ${JSON.stringify(action.key.slice(0, 40))}`,
          };
        }
        const result = await run("xdotool", ["key", "--", action.key], env);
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
