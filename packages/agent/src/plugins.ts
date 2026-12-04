import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { basename, extname, join, resolve } from "node:path";
import type { Extension, Registry } from "@earendil-works/pi-durable";
import { type DecisionProvider, type PhoenixConfigStore, serialised } from "@pi-phoenix/core";
import {
  fileModuleRevision,
  isExtensionModule,
  loadExtension,
  replaceExtension,
} from "./extension-loader.ts";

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

function discoverPlugins(pluginsDir: string): PluginEntry[] {
  if (!existsSync(pluginsDir)) return [];
  const entries: PluginEntry[] = [];

  for (const dirent of readdirSync(pluginsDir, { withFileTypes: true })) {
    if (dirent.name.startsWith(".") || dirent.name === "node_modules") continue;
    const full = join(pluginsDir, dirent.name);

    if (dirent.isFile() && isExtensionModule(dirent.name)) {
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
  /** Installed plugins with the module revision they were imported at (#117). */
  private readonly installed = new Map<string, { extension: Extension; revision: string }>();
  private lastErrors: string[] = [];
  /** Serialises overlapping `reload()` calls so two passes cannot race on `installed` or leak ESM graphs. */
  private readonly reloadSerialised: () => Promise<PluginLoadResult>;

  constructor(options: PluginManagerOptions) {
    this.registry = options.registry;
    this.configStore = options.configStore;
    this.defaultPluginsDir = resolve(options.defaultPluginsDir);
    mkdirSync(this.defaultPluginsDir, { recursive: true });
    this.reloadSerialised = serialised(() => this.reloadNow());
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

  decisionProvider(id: string): DecisionProvider | undefined {
    for (const { extension } of this.installed.values()) {
      const provider: unknown = (extension as Extension & { decisionProvider?: unknown })
        .decisionProvider;
      if (
        typeof provider === "object" &&
        provider !== null &&
        "id" in provider &&
        provider.id === id &&
        "classify" in provider &&
        typeof provider.classify === "function" &&
        "probe" in provider &&
        typeof provider.probe === "function"
      ) {
        return provider as DecisionProvider;
      }
    }
    return undefined;
  }

  reload(): Promise<PluginLoadResult> {
    return this.reloadSerialised();
  }

  private async reloadNow(): Promise<PluginLoadResult> {
    const dir = this.getPluginsDir();
    mkdirSync(dir, { recursive: true });

    const disabled = new Set(this.configStore.get().plugins?.disabled ?? []);
    const discovered = discoverPlugins(dir).filter((entry) => !disabled.has(entry.id));
    const discoveredIds = new Set(discovered.map((d) => d.id));
    const errors: string[] = [];

    // Uninstall plugins that were removed or disabled
    for (const [id, installed] of this.installed.entries()) {
      if (!discoveredIds.has(id)) {
        this.registry.uninstall(installed.extension);
        this.installed.delete(id);
      }
    }

    // Load or hot-reload discovered plugins. An unchanged file is not re-imported at all: before
    // #117 every `reload()` re-imported every plugin under a fresh URL, so each pass leaked one
    // module graph per plugin, and `reload()` runs on every config change.
    for (const entry of discovered) {
      const revision = fileModuleRevision(entry.entryPath);
      const current = this.installed.get(entry.id);
      if (revision !== undefined && current?.revision === revision) continue;

      try {
        const candidate = await loadExtension(
          entry.entryPath,
          revision === undefined ? {} : { revision },
        );
        if (candidate === undefined) {
          errors.push(
            `Plugin "${entry.id}" did not export a valid Pi Durable Extension (missing .name).`,
          );
          continue;
        }

        replaceExtension(this.registry, candidate, current?.extension);
        this.installed.set(entry.id, { extension: candidate, revision: revision ?? "unknown" });
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        errors.push(`Plugin "${entry.id}" failed to load: ${msg}`);
      }
    }

    this.lastErrors = errors;
    return this.status();
  }
}
