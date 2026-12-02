import type { DesktopConfig } from "@pi-phoenix/core";

export type DesktopRunResult = { code: number; stdout: string; stderr: string };
export type DesktopRunner = (
  command: string,
  args: string[],
  env?: NodeJS.ProcessEnv,
  /** Written to the child's stdin, which lets a secret stay out of `argv` (#108). */
  stdin?: string,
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
