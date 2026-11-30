import { extname } from "node:path";
import { pathToFileURL } from "node:url";
import type { Extension, Registry } from "@earendil-works/pi-durable";

const MODULE_EXTENSIONS = new Set([".ts", ".mts", ".js", ".mjs"]);
let importRevision = 0;

export function isExtensionModule(fileName: string): boolean {
  return MODULE_EXTENSIONS.has(extname(fileName));
}

export async function loadExtension(filePath: string): Promise<Extension | undefined> {
  // An explicit reload must bypass Node's ESM cache even when the file's mtime is unchanged.
  const url = pathToFileURL(filePath);
  url.searchParams.set("v", String(++importRevision));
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
    registry.install(previous);
    throw error;
  }
}
