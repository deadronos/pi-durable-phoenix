import { sanitizeUntrustedText } from "./untrusted.ts";

/**
 * Shared headless desktop (#78).
 *
 * Policy and command shapes only — no processes, no filesystem. `packages/agent/src/desktop.ts`
 * owns the process lifecycle so this stays unit-testable, and so the config can be hot-read on
 * every call without importing node APIs into core.
 */

export type DesktopVncConfig = {
  /** Serve the display over VNC. Off means the desktop exists but is only visible via screenshots. */
  enabled: boolean;
  /**
   * Password to use. Unset (default) generates a random one and writes it in clear to
   * `vnc-password.txt` beside the hash file, so it is recoverable — a secret nobody can read is not
   * a credential, it is a lockout. RFB truncates to 8 characters; longer values are accepted here
   * and truncated by the protocol, so keep it ≤ 8.
   */
  password?: string;
  /** TCP port inside the container; the host publishes it (see docker-compose.yml). */
  port: number;
  /** Address x11vnc binds to *inside* the container. Docker port mapping needs 0.0.0.0. */
  bind: string;
};

export type DesktopConfig = {
  /** Master switch. Off: the tools report why and do nothing. */
  enabled: boolean;
  /** X display number; the socket is /tmp/.X11-unix/X<display>. */
  display: number;
  /** Xvfb screen geometry, `WxHxD`. */
  geometry: string;
  /**
   * Keep the browser profile (cookies, logins) across boots. Default **true**: the owner logs into
   * sites once, by hand, over VNC. Set false for a disposable desktop per boot.
   */
  persist: boolean;
  /** Browser profile directory. Lives under the persisted home volume. */
  profileDir: string;
  vnc: DesktopVncConfig;
  /** Browser binary to launch. */
  browser: string;
  /** Start the browser with the display. */
  autoStartBrowser: boolean;
  /**
   * Start the desktop stack (Xvfb → window manager → x11vnc) when the agent boots (#270).
   *
   * Without it the stack is lazy — it starts on the first `desktop_*` call — so after a restart
   * nothing listens on the VNC port and the noVNC page reports a bare "failed to connect" until
   * someone asks the agent for a screenshot. Default false: X, a window manager, x11vnc and a
   * browser profile cost memory for a feature many turns never touch.
   */
  startOnBoot: boolean;
  /** Reject screenshots larger than this (base64 payload, so ~4 MB raw → ~5.4 MB encoded). */
  screenshotMaxBytes: number;
  /** Settle delay after synthetic input before a screenshot is taken, so the UI can repaint. */
  inputSettleMs: number;
};

export const DESKTOP_DEFAULT_PROFILE_DIR = "/home/phoenix/desktop/chromium";

export const DEFAULT_DESKTOP_CONFIG: DesktopConfig = {
  enabled: false,
  display: 99,
  geometry: "1280x800x24",
  persist: true,
  profileDir: DESKTOP_DEFAULT_PROFILE_DIR,
  vnc: { enabled: true, port: 5900, bind: "0.0.0.0" },
  browser: "chromium",
  autoStartBrowser: false,
  startOnBoot: false,
  screenshotMaxBytes: 4 * 1024 * 1024,
  inputSettleMs: 120,
};

const GEOMETRY_RE = /^\d{2,5}x\d{2,5}x(16|24|32)$/;

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  const rounded = Math.trunc(value);
  return rounded < min || rounded > max ? fallback : rounded;
}

/**
 * Defensive resolution. `phoenix.config.json` *is* merged with the documented section defaults at
 * load (#57, `mergeSectionDefaults`), but this helper is also called with a raw, hand-built
 * `desktop` block (tests, older configs), so every field stays optional and invalid values fall back
 * instead of throwing at boot.
 */
export function resolveDesktopConfig(value?: unknown): DesktopConfig {
  const raw = asRecord(value);
  const vnc = asRecord(raw.vnc);
  const geometry =
    typeof raw.geometry === "string" && GEOMETRY_RE.test(raw.geometry)
      ? raw.geometry
      : DEFAULT_DESKTOP_CONFIG.geometry;
  const profileDir =
    typeof raw.profileDir === "string" && raw.profileDir.startsWith("/")
      ? raw.profileDir
      : DEFAULT_DESKTOP_CONFIG.profileDir;
  const browser =
    typeof raw.browser === "string" && /^[\w./-]+$/.test(raw.browser)
      ? raw.browser
      : DEFAULT_DESKTOP_CONFIG.browser;
  return {
    enabled: raw.enabled === true,
    display: clampInt(raw.display, 1, 99, DEFAULT_DESKTOP_CONFIG.display),
    geometry,
    persist: raw.persist !== false,
    profileDir,
    vnc: {
      enabled: vnc.enabled !== false,
      password:
        typeof vnc.password === "string" && vnc.password !== "" && vnc.password.length <= 64
          ? vnc.password
          : undefined,
      port: clampInt(vnc.port, 1024, 65_535, DEFAULT_DESKTOP_CONFIG.vnc.port),
      bind:
        typeof vnc.bind === "string" && /^[\d.:a-f]+$/i.test(vnc.bind)
          ? vnc.bind
          : DEFAULT_DESKTOP_CONFIG.vnc.bind,
    },
    browser,
    autoStartBrowser: raw.autoStartBrowser === true,
    startOnBoot: raw.startOnBoot === true,
    screenshotMaxBytes: clampInt(
      raw.screenshotMaxBytes,
      64 * 1024,
      32 * 1024 * 1024,
      DEFAULT_DESKTOP_CONFIG.screenshotMaxBytes,
    ),
    inputSettleMs: clampInt(raw.inputSettleMs, 0, 5_000, DEFAULT_DESKTOP_CONFIG.inputSettleMs),
  };
}

/** X display name, e.g. `:99`. */
export function desktopDisplay(config: DesktopConfig): string {
  return `:${config.display}`;
}

export function buildXvfbArgs(config: DesktopConfig): string[] {
  // `-nolisten tcp` keeps X off the network; VNC is the only remote path, and it is authenticated.
  return [desktopDisplay(config), "-screen", "0", config.geometry, "-nolisten", "tcp", "-ac"];
}

export function buildX11VncArgs(config: DesktopConfig, passFile: string): string[] {
  return [
    "-display",
    desktopDisplay(config),
    "-rfbport",
    String(config.vnc.port),
    "-listen",
    config.vnc.bind,
    "-rfbauth",
    passFile,
    "-forever",
    "-shared",
    "-noxdamage",
    "-repeat",
  ];
}

/**
 * Reject flag-shaped, empty, or control-character browser URLs (#240).
 * Combined with `--` in `buildBrowserArgs`, a URL cannot be parsed as a Chromium CLI option.
 */
export function isSafeBrowserUrl(url: string): boolean {
  const trimmed = url.trim();
  if (trimmed === "" || trimmed.startsWith("-")) return false;
  for (let i = 0; i < url.length; i++) {
    const code = url.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return false;
  }
  return true;
}

export function buildBrowserArgs(config: DesktopConfig, url?: string): string[] {
  if (url !== undefined && !isSafeBrowserUrl(url)) {
    throw new Error(`Unsafe browser URL: ${JSON.stringify(url.slice(0, 40))}`);
  }
  const [, width, height] = /^(\d+)x(\d+)x\d+$/.exec(config.geometry) ?? [];
  const args = [
    // Inside a container without CAP_SYS_ADMIN the user-namespace sandbox cannot initialise; the
    // process boundary (agent runs as `phoenix`, not root) is what isolates the browser here.
    "--no-sandbox",
    // Without --test-type Chromium shows a permanent "unsupported command-line flag" infobar,
    // which then appears in every screenshot the model pays for.
    "--test-type",
    "--disable-dev-shm-usage",
    `--user-data-dir=${config.profileDir}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-features=Translate,MediaRouter",
  ];
  if (width !== undefined && height !== undefined) {
    args.push(`--window-size=${width},${height}`);
  }
  args.push("--", url === undefined ? "about:blank" : url.trim());
  return args;
}

export type DesktopActionKind =
  | "start"
  | "stop"
  | "move"
  | "click"
  | "type"
  | "key"
  | "scroll"
  | "launch_browser";

export type DesktopAction = {
  ts: string;
  action: DesktopActionKind;
  x?: number;
  y?: number;
  button?: number;
  key?: string;
  /**
   * Typed text. The agent never writes it (#108): a password typed into a browser form would be
   * replayed from the log. Only `textChars` is recorded; the field stays for older log readers.
   */
  text?: string;
  /** Character count of a `type` action — the log keeps the shape, not the secret. */
  textChars?: number;
  direction?: "up" | "down";
  amount?: number;
  url?: string;
  /** Frontmost window title at the time of the action, so a log answers "what did it click?". */
  window?: string;
};

/** One JSONL line per input action (#78 acceptance). Text is sanitised and capped. */
export function formatDesktopAction(action: DesktopAction): string {
  const clean: DesktopAction = { ...action };
  if (clean.text !== undefined) {
    clean.text = sanitizeUntrustedText(clean.text).slice(0, 200);
  }
  if (clean.window !== undefined) {
    clean.window = sanitizeUntrustedText(clean.window).slice(0, 120);
  }
  if (clean.url !== undefined) {
    clean.url = sanitizeUntrustedText(clean.url).slice(0, 500);
  }
  return `${JSON.stringify(clean)}\n`;
}

export const DESKTOP_TOOL_NAMES = [
  "desktop_screenshot",
  "desktop_input",
  "desktop_status",
] as const;

export function isDesktopToolName(name: string): boolean {
  return (DESKTOP_TOOL_NAMES as readonly string[]).includes(name);
}
