import { copyFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { DesktopRunner } from "./types.ts";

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
export async function seedXfceConfiguration(options: {
  env: NodeJS.ProcessEnv;
  run: DesktopRunner;
  log: (line: string) => void;
}): Promise<boolean> {
  const { env, run, log } = options;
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
