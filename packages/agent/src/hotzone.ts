import { existsSync, readdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import type { Extension, Registry } from "@earendil-works/pi-durable";
import {
  fileModuleRevision,
  isExtensionModule,
  loadExtension,
  replaceExtension,
} from "./extension-loader.ts";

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
  /** `mtimeNs:size` of the file this version was imported from (#117). */
  revision: string;
  extension: Extension;
}

function isHotModuleFile(fileName: string): boolean {
  if (fileName.startsWith("_") || fileName.startsWith(".")) return false;
  if (fileName.endsWith(".d.ts") || fileName.endsWith(".test.ts")) return false;
  return isExtensionModule(fileName);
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
  /**
   * Serialises overlapping `reload()` calls (#117). Two concurrent reloads would stat the same file,
   * both import it, and `replaceExtension()` the second result over the first — leaking a module
   * graph and reporting a load that never served a turn.
   */
  private queue: Promise<unknown> = Promise.resolve();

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
  reload(force = false): Promise<HotZoneStatus> {
    const run = this.queue.then(
      () => this.reloadNow(force),
      () => this.reloadNow(force),
    );
    // Keep the chain alive after a failure: one bad reload must not stop the next one.
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async reloadNow(force: boolean): Promise<HotZoneStatus> {
    const reloaded: string[] = [];
    const skipped: string[] = [];
    const errors: string[] = [];

    if (!existsSync(this.hotDir)) {
      // #117: the zone disappearing is a change like any other. Returning early used to leave every
      // loaded module installed (and keep `status()` reporting the zone as empty, which is why the
      // gap was invisible), so its tools kept serving from files that no longer exist.
      this.uninstallAll();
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

      const revision = fileModuleRevision(filePath);
      if (revision === undefined) {
        errors.push(`Cannot stat ${fileName}`);
        continue;
      }

      const current = this.installed.get(id);
      if (!force && current !== undefined && current.revision === revision) {
        skipped.push(fileName);
        continue;
      }

      try {
        // A file-derived revision means an unchanged file resolves to the module already in the ESM
        // cache; `force` still imports under a fresh URL.
        const candidate = await loadExtension(filePath, force ? {} : { revision });
        if (candidate === undefined) {
          errors.push(
            `Hot module "${fileName}" did not export a Pi Durable Extension (missing .name).`,
          );
          continue;
        }

        replaceExtension(this.registry, candidate, current?.extension);
        this.installed.set(id, { id, name: candidate.name, revision, extension: candidate });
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
