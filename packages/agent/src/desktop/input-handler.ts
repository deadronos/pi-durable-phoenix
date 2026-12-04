import {
  desktopDisplay,
  isSafeBrowserUrl,
  type DesktopAction,
  type DesktopConfig,
} from "@pi-phoenix/core";
import type { DesktopInputAction, DesktopRunner, DesktopStatus } from "./types.ts";
import { isValidKeysym } from "./input.ts";

export { isValidKeysym } from "./input.ts";

export function createDesktopInputHandler(deps: {
  config: () => DesktopConfig;
  run: DesktopRunner;
  ensureStarted: () => Promise<DesktopStatus>;
  activeWindow: (env: NodeJS.ProcessEnv) => Promise<string | undefined>;
  record: (action: DesktopAction) => void;
  now: () => Date;
  settle: (ms: number) => Promise<void>;
  stop: () => Promise<void>;
  launchBrowser: (config: DesktopConfig, url?: string) => void;
  isBrowserRunning: () => boolean;
}): (action: DesktopInputAction) => Promise<{ ok: boolean; message: string }> {
  return async function input(
    action: DesktopInputAction,
  ): Promise<{ ok: boolean; message: string }> {
    const config = deps.config();
    const env = { DISPLAY: desktopDisplay(config) };
    if (action.action === "stop") {
      await deps.stop();
      deps.record({ ts: deps.now().toISOString(), action: "stop" });
      return {
        ok: true,
        message:
          "desktop stopped: Xvfb, x11vnc, xfwm4, xfce4-panel and the session bus were signalled to exit; processes started by other means keep their own lifetime",
      };
    }
    const current = await deps.ensureStarted();
    if (!current.running) return { ok: false, message: current.reason ?? "desktop is not running" };

    const window = await deps.activeWindow(env);
    const stamp = deps.now().toISOString();

    switch (action.action) {
      case "move": {
        if (action.x === undefined || action.y === undefined) {
          return { ok: false, message: "move needs x and y" };
        }
        const result = await deps.run(
          "xdotool",
          ["mousemove", String(action.x), String(action.y)],
          env,
        );
        deps.record({ ts: stamp, action: "move", x: action.x, y: action.y, window });
        await deps.settle(config.inputSettleMs);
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
        await deps.run("xdotool", ["mousemove", String(action.x), String(action.y)], env);
        const result = await deps.run("xdotool", ["click", String(button)], env);
        deps.record({ ts: stamp, action: "click", x: action.x, y: action.y, button, window });
        await deps.settle(config.inputSettleMs);
        return {
          ok: result.code === 0,
          message: result.stderr.trim() || `clicked ${button} at ${action.x},${action.y}`,
        };
      }
      case "type": {
        if (action.text === undefined) return { ok: false, message: "type needs text" };
        // `--` ends xdotool's option parsing: text starting with `-` is typed, not read as a flag.
        const result = await deps.run("xdotool", ["type", "--delay", "12", "--", action.text], env);
        // The action log says how much was typed, never what (#108): a password typed into a
        // browser form must not be replayed from a JSONL file.
        deps.record({ ts: stamp, action: "type", textChars: action.text.length, window });
        await deps.settle(config.inputSettleMs);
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
        const result = await deps.run("xdotool", ["key", "--", action.key], env);
        deps.record({ ts: stamp, action: "key", key: action.key, window });
        await deps.settle(config.inputSettleMs);
        return { ok: result.code === 0, message: result.stderr.trim() || `pressed ${action.key}` };
      }
      case "scroll": {
        const direction = action.direction ?? "down";
        const amount = Math.max(1, Math.min(20, action.amount ?? 3));
        const button = direction === "up" ? 4 : 5;
        const result = await deps.run(
          "xdotool",
          ["click", "--repeat", String(amount), String(button)],
          env,
        );
        deps.record({ ts: stamp, action: "scroll", direction, amount, window });
        await deps.settle(config.inputSettleMs);
        return {
          ok: result.code === 0,
          message: result.stderr.trim() || `scrolled ${direction} ${amount}`,
        };
      }
      case "launch_browser": {
        if (action.url !== undefined && !isSafeBrowserUrl(action.url)) {
          return {
            ok: false,
            message: `browser url must not be empty, contain control characters, or start with "-": got ${JSON.stringify(action.url.slice(0, 40))}`,
          };
        }
        deps.launchBrowser(config, action.url);
        deps.record({ ts: stamp, action: "launch_browser", url: action.url, window });
        await deps.settle(config.inputSettleMs);
        const browserRunning = deps.isBrowserRunning();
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
  };
}
