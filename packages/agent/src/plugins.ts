import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { basename, extname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { Extension, Registry } from "@earendil-works/pi-durable";
import type { PhoenixConfigStore } from "@pi-phoenix/core";

export interface PluginLoadResult {
  loaded: string[];
  errors: string[];
}

export interface PluginManagerOptions {
  registry: Registry;
  configStore: PhoenixConfigStore;
  defaultPluginsDir: string;
}

interface PluginEntry {
  id: string;
  entryPath: string;
}

const VALID_EXTS = new Set([".ts", ".mts", ".js", ".mjs"]);

function isValidExtension(value: unknown): value is Extension {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { name?: unknown }).name === "string" &&
    (value as { name: string }).name.trim().length > 0
  );
}

function discoverPlugins(pluginsDir: string): PluginEntry[] {
  if (!existsSync(pluginsDir)) return [];
  const entries: PluginEntry[] = [];

  for (const dirent of readdirSync(pluginsDir, { withFileTypes: true })) {
    if (dirent.name.startsWith(".") || dirent.name === "node_modules") continue;
    const full = join(pluginsDir, dirent.name);

    if (dirent.isFile() && VALID_EXTS.has(extname(dirent.name))) {
      const id = basename(dirent.name, extname(dirent.name));
      entries.push({ id, entryPath: full });
      continue;
    }

    if (dirent.isDirectory()) {
      for (const candidate of ["index.ts", "index.mts", "index.mjs", "index.js"]) {
        const candidatePath = join(full, candidate);
        if (existsSync(candidatePath)) {
          entries.push({ id: dirent.name, entryPath: candidatePath });
          break;
        }
      }
    }
  }

  return entries.toSorted((a, b) => a.id.localeCompare(b.id));
}

export class PluginManager {
  private readonly registry: Registry;
  private readonly configStore: PhoenixConfigStore;
  private readonly defaultPluginsDir: string;
  private readonly installed = new Map<string, Extension>();
  private lastErrors: string[] = [];

  constructor(options: PluginManagerOptions) {
    this.registry = options.registry;
    this.configStore = options.configStore;
    this.defaultPluginsDir = resolve(options.defaultPluginsDir);
    mkdirSync(this.defaultPluginsDir, { recursive: true });
  }

  getPluginsDir(): string {
    const configured = this.configStore.get().plugins?.dir?.trim();
    return configured ? resolve(configured) : this.defaultPluginsDir;
  }

  status(): PluginLoadResult {
    return {
      loaded: [...this.installed.keys()].toSorted(),
      errors: [...this.lastErrors],
    };
  }

  async reload(): Promise<PluginLoadResult> {
    const dir = this.getPluginsDir();
    mkdirSync(dir, { recursive: true });

    const disabled = new Set(this.configStore.get().plugins?.disabled ?? []);
    const discovered = discoverPlugins(dir).filter((entry) => !disabled.has(entry.id));
    const discoveredIds = new Set(discovered.map((d) => d.id));
    const errors: string[] = [];

    // Uninstall plugins that were removed or disabled
    for (const [id, ext] of this.installed.entries()) {
      if (!discoveredIds.has(id)) {
        this.registry.uninstall(ext);
        this.installed.delete(id);
      }
    }

    // Load or hot-reload discovered plugins
    const cacheBust = Date.now();
    for (const entry of discovered) {
      try {
        const url = `${pathToFileURL(entry.entryPath).href}?v=${cacheBust}`;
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
            `Plugin "${entry.id}" did not export a valid Pi Durable Extension (missing .name).`,
          );
          continue;
        }

        const prev = this.installed.get(entry.id);
        if (prev !== undefined && prev.name !== candidate.name) {
          this.registry.uninstall(prev);
        }
        this.registry.install(candidate);
        this.installed.set(entry.id, candidate);
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        errors.push(`Plugin "${entry.id}" failed to load: ${msg}`);
      }
    }

    this.lastErrors = errors;
    return this.status();
  }
}
