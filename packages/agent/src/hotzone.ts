import { existsSync, readdirSync, statSync, unlinkSync } from "node:fs";
import { extname, join } from "node:path";
import { pathToFileURL } from "node:url";
import type { Extension, Registry } from "@earendil-works/pi-durable";

export interface HotZoneStatus {
  dir: string;
  installed: string[];
  reloaded: string[];
  skipped: string[];
  errors: string[];
}

export interface HotZoneOptions {
  registry: Registry;
  hotDir: string;
}

interface InstalledHotModule {
  id: string;
  name: string;
  mtimeMs: number;
  extension: Extension;
}

const HOT_EXTS = new Set([".ts", ".mts", ".js", ".mjs"]);

function isHotModuleFile(fileName: string): boolean {
  if (fileName.startsWith("_") || fileName.startsWith(".")) return false;
  if (fileName.endsWith(".d.ts") || fileName.endsWith(".test.ts")) return false;
  return HOT_EXTS.has(extname(fileName));
}

function isValidExtension(value: unknown): value is Extension {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { name?: unknown }).name === "string" &&
    (value as { name: string }).name.trim().length > 0
  );
}

/**
 * Slot-local hot zone: agent-authored tool modules that are re-imported in place,
 * so a tool edit takes effect on the next turn instead of costing a blue/green swap.
 *
 * Safety properties: unchanged files (same mtime) are never re-imported; a module
 * that fails to import or does not export an Extension leaves the previously
 * installed version serving, and the error is reported instead of thrown.
 *
 * ESM cannot unload modules, so every successful reload allocates a new module
 * instance — hot modules must be stateless factories.
 */
export class HotZone {
  private readonly registry: Registry;
  private readonly hotDir: string;
  private installed = new Map<string, InstalledHotModule>();
  private lastStatus: HotZoneStatus;

  constructor(options: HotZoneOptions) {
    this.registry = options.registry;
    this.hotDir = options.hotDir;
    this.lastStatus = { dir: this.hotDir, installed: [], reloaded: [], skipped: [], errors: [] };
  }

  get dir(): string {
    return this.hotDir;
  }

  status(): HotZoneStatus {
    return {
      ...this.lastStatus,
      installed: [...this.installed.values()].map((entry) => entry.name).toSorted(),
    };
  }

  /**
   * Re-import files whose mtime changed (or all of them when `force`).
   * Errors are collected, never thrown: a broken hot module must not break the agent.
   */
  async reload(force = false): Promise<HotZoneStatus> {
    const reloaded: string[] = [];
    const skipped: string[] = [];
    const errors: string[] = [];

    if (!existsSync(this.hotDir)) {
      this.lastStatus = { dir: this.hotDir, installed: [], reloaded, skipped, errors };
      return this.status();
    }

    let fileNames: string[] = [];
    try {
      fileNames = readdirSync(this.hotDir).filter(isHotModuleFile).toSorted();
    } catch (error) {
      errors.push(
        `Cannot read hot zone: ${error instanceof Error ? error.message : String(error)}`,
      );
      this.lastStatus = { dir: this.hotDir, installed: [], reloaded, skipped, errors };
      return this.status();
    }

    // Drop modules whose file disappeared.
    const gone = [...this.installed.keys()].filter((id) => !fileNames.includes(id));
    for (const id of gone) {
      const entry = this.installed.get(id);
      if (entry === undefined) continue;
      this.registry.uninstall(entry.extension);
      this.installed.delete(id);
    }

    for (const fileName of fileNames) {
      const filePath = join(this.hotDir, fileName);
      const id = fileName;

      let mtimeMs = 0;
      try {
        mtimeMs = statSync(filePath).mtimeMs;
      } catch {
        errors.push(`Cannot stat ${fileName}`);
        continue;
      }

      const current = this.installed.get(id);
      if (!force && current !== undefined && current.mtimeMs === mtimeMs) {
        skipped.push(fileName);
        continue;
      }

      try {
        const url = `${pathToFileURL(filePath).href}?v=${String(Math.round(mtimeMs))}`;
        const mod = (await import(url)) as {
          default?: unknown;
          extension?: unknown;
          createPlugin?: () => unknown | Promise<unknown>;
        };

        let candidate: unknown = mod.extension ?? mod.default;
        if (typeof mod.createPlugin === "function") {
          candidate = await mod.createPlugin();
        } else if (typeof candidate === "function") {
          candidate = await (candidate as () => unknown | Promise<unknown>)();
        }

        if (!isValidExtension(candidate)) {
          errors.push(
            `Hot module "${fileName}" did not export a Pi Durable Extension (missing .name).`,
          );
          continue;
        }

        // install() replaces an extension with the same name in place.
        this.registry.install(candidate);
        this.installed.set(id, { id, name: candidate.name, mtimeMs, extension: candidate });
        reloaded.push(fileName);
      } catch (error) {
        // Keep the previous version serving.
        errors.push(
          `Hot module "${fileName}" failed to load: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }

    this.lastStatus = { dir: this.hotDir, installed: [], reloaded, skipped, errors };
    return this.status();
  }

  /** Remove every installed hot module (used when the zone is disabled). */
  uninstallAll(): void {
    for (const entry of this.installed.values()) {
      this.registry.uninstall(entry.extension);
    }
    this.installed.clear();
  }
}

/** Remove a hot module file (exposed for tests/tooling that manage the zone). */
export function removeHotModule(filePath: string): void {
  if (existsSync(filePath)) unlinkSync(filePath);
}
