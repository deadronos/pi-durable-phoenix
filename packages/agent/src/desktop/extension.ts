import { defineExtension, defineTool, type Extension } from "@earendil-works/pi-durable";
import { int, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { resolveDesktopConfig, type PhoenixConfigStore } from "@pi-phoenix/core";
import { createDesktop } from "./controller.ts";
import type { Desktop } from "./types.ts";

/**
 * `desktop_*` tools (#78), grouped with the desktop feature as one bundled capability (#210).
 *
 * Owner-only (see `roles.ts`): a guest who can screenshot the owner's persisted browser session can
 * read their mail. Deferred via `tools.defer` because a text-only turn never needs them.
 */
export interface DesktopExtensionOptions {
  configStore: PhoenixConfigStore;
  dataDir: string;
  /** Injected in tests. */
  desktop?: Desktop;
}

export function createDesktopExtension(options: DesktopExtensionOptions): Extension {
  const desktop: Desktop =
    options.desktop ??
    createDesktop({
      config: () => resolveDesktopConfig(options.configStore.get().desktop),
      dataDir: options.dataDir,
    });

  // #270: the VNC stack is lazy, so a restart leaves nothing listening on the VNC port and the
  // noVNC page reports a bare "failed to connect". With `startOnBoot` the stack comes up with the
  // agent instead — and a failure is logged rather than thrown, because a desktop that cannot start
  // (no X, no x11vnc) must not stop the agent from booting.
  const startupConfig = resolveDesktopConfig(options.configStore.get().desktop);
  if (startupConfig.startOnBoot && startupConfig.enabled && startupConfig.vnc.enabled) {
    void desktop.ensureStarted().catch((error: unknown) => {
      console.warn(
        `[pi-phoenix] desktop start-on-boot failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    });
  }

  const statusTool = defineTool({
    name: "desktop_status",
    description:
      "Report the shared headless desktop: whether it is running, display/geometry, VNC port and password file, browser profile directory and persistence mode. Does not start anything.",
    parameters: obj({}),
    replay: "safe",
    execute: async () => {
      const status = await desktop.status();
      return {
        output: [
          {
            type: "text",
            text: JSON.stringify(
              {
                ...status,
                actionLog: "runtime/data/desktop/desktop-actions.jsonl",
                hint: status.enabled
                  ? 'desktop_input { action: "start" } boots it; screenshots need no VNC.'
                  : "Set desktop.enabled=true in phoenix.config.json (no rebuild needed).",
              },
              null,
              2,
            ),
          },
        ],
      };
    },
  });

  const screenshotTool = defineTool({
    name: "desktop_screenshot",
    description:
      "Capture the shared desktop as a PNG image (~1.4k tokens at 1280x800). Use after an input action to confirm the UI reacted; the expense is iteration count, not pixels.",
    parameters: obj({}),
    replay: "safe",
    execute: async () => {
      const shot = await desktop.screenshot();
      if (!shot.ok) {
        return {
          output: [{ type: "text", text: `screenshot failed: ${shot.error}` }],
          isError: true,
        };
      }
      return {
        output: [
          { type: "image", data: shot.data, mimeType: shot.mimeType },
          { type: "text", text: `screenshot (${shot.note})` },
        ],
      };
    },
  });

  const inputTool = defineTool({
    name: "desktop_input",
    description:
      "Drive the shared desktop with synthetic input. Actions: start, move, click, type, key, scroll, launch_browser, stop. Drag-and-drop is NOT reliable (use xdotool windowmove via bash); every action is appended to runtime/data/desktop/desktop-actions.jsonl, but typed text is recorded only as a character count. key takes one keysym or chord (Return, ctrl+l, alt+Tab, ctrl+1). One type action is capped at about 2400 characters by the 30 s command timeout (12 ms per keystroke) — paste longer text in chunks.",
    parameters: obj({
      action: oneOf(["start", "move", "click", "type", "key", "scroll", "launch_browser", "stop"]),
      x: opt(int({ minimum: 0, maximum: 8192 })),
      y: opt(int({ minimum: 0, maximum: 8192 })),
      button: opt(int({ minimum: 1, maximum: 5 })),
      text: opt(str()),
      key: opt(str({ description: "X keysym or chord, e.g. Return, Tab, ctrl+l." })),
      direction: opt(oneOf(["up", "down"])),
      amount: opt(int({ minimum: 1, maximum: 20 })),
      url: opt(str()),
    }),
    replay: "unsafe",
    execute: async (args) => {
      const result = await desktop.input(args);
      return {
        output: [{ type: "text", text: result.message }],
        isError: !result.ok,
      };
    },
  });

  return defineExtension({
    name: "phoenix-desktop",
    tools: [statusTool, screenshotTool, inputTool],
  });
}
