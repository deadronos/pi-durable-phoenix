import { statSync } from "node:fs";
import { extname } from "node:path";
import { pathToFileURL } from "node:url";
import type { Extension, Registry } from "@earendil-works/pi-durable";

const MODULE_EXTENSIONS = new Set([".ts", ".mts", ".js", ".mjs"]);
let importRevision = 0;

export function isExtensionModule(fileName: string): boolean {
  return MODULE_EXTENSIONS.has(extname(fileName));
}

/**
 * Cache key for one version of a module file: `mtimeNs:size` (#117).
 *
 * ESM cannot unload a module, so every distinct import URL keeps its whole module graph alive
 * forever. Keying the URL by "when this file was last written" means an unchanged skill or plugin
 * re-imports to the *cached* module instead of allocating a new one, while a rewritten file still
 * gets fresh code. Nanoseconds rather than milliseconds removes the same-millisecond class
 * outright — ext4/overlayfs/APFS report them, and `bigint: true` keeps the value exact.
 *
 * Size stays in the key because a filesystem with coarse timestamps (1 s FAT/exFAT, some network
 * mounts) reports the same mtime for two writes: there only a size change is visible, and a
 * same-size edit still needs an explicit revision (`loadExtension(path, { revision })`, which
 * `/plugins reload` uses).
 */
export function fileModuleRevision(filePath: string): string | undefined {
  try {
    const stat = statSync(filePath, { bigint: true });
    return `${String(stat.mtimeNs)}:${String(stat.size)}`;
  } catch {
    return undefined;
  }
}

export async function loadExtension(
  filePath: string,
  options: { revision?: string } = {},
): Promise<Extension | undefined> {
  const url = pathToFileURL(filePath);
  // An explicit reload must bypass Node's ESM cache even when the file's mtime is unchanged; a
  // file-derived revision lets unchanged files reuse the module already in the cache.
  url.searchParams.set("v", options.revision ?? String(++importRevision));
  const mod = (await import(url.href)) as {
    default?: unknown;
    extension?: unknown;
    createPlugin?: unknown;
  };

  let candidate: unknown = mod.extension ?? mod.default;
  if (typeof mod.createPlugin === "function") {
    candidate = await mod.createPlugin();
  } else if (typeof candidate === "function") {
    candidate = await candidate();
  }

  if (typeof candidate !== "object" || candidate === null) return undefined;
  const { name } = candidate as { name?: unknown };
  return typeof name === "string" && name.trim() !== "" ? (candidate as Extension) : undefined;
}

export function replaceExtension(
  registry: Registry,
  candidate: Extension,
  previous?: Extension,
): void {
  if (previous === undefined || previous.name === candidate.name) {
    registry.install(candidate);
    return;
  }

  // A rename can keep the same durable task kinds, so remove the old name before installing.
  registry.uninstall(previous);
  try {
    registry.install(candidate);
  } catch (error) {
    // Put the previous version back: a failed swap must not leave the registry missing a name.
    registry.install(previous);
    throw error;
  }
}
