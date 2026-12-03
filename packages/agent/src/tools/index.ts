import { createRegistry, type Extension, type Registry } from "@earendil-works/pi-durable";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import {
  matchesAnyToolPattern,
  type ToolExposure,
  type ToolExposurePolicy,
} from "@pi-phoenix/core";
import { createDesktopExtension } from "../desktop.ts";
import { customExtensions } from "./custom/index.ts";
import { createPhoenixExtension, type PhoenixExtensionOptions } from "./lifecycle.ts";

/**
 * Compile a tool policy into upstream's flags: `without` drops registrations, `defer` marks them
 * `deferred: true` so `tool_search` can load them on demand (#64). Pure — originals are untouched.
 */
export function applyToolPolicy(
  extensions: readonly Extension[],
  policy: ToolExposurePolicy = {},
): Extension[] {
  const without = policy.without ?? [];
  const defer = policy.defer ?? [];
  return extensions.map((extension) => {
    if (extension.tools === undefined) return extension;
    const kept = extension.tools.filter((tool) => !matchesAnyToolPattern(tool.name, without));
    const tools = kept.map((tool) =>
      matchesAnyToolPattern(tool.name, defer) ? { ...tool, deferred: true as const } : tool,
    );
    return { ...extension, tools };
  });
}

/** Names per exposure class, for logging and `/status` (uses the same matcher as {@link applyToolPolicy}). */
export function describeToolPolicy(
  extensions: readonly Extension[],
  policy: ToolExposurePolicy = {},
): ToolExposure {
  const without = policy.without ?? [];
  const defer = policy.defer ?? [];
  const exposure: ToolExposure = { offered: [], deferred: [], removed: [] };
  for (const extension of extensions) {
    for (const tool of extension.tools ?? []) {
      if (matchesAnyToolPattern(tool.name, without)) exposure.removed.push(tool.name);
      else if (matchesAnyToolPattern(tool.name, defer)) exposure.deferred.push(tool.name);
      else exposure.offered.push(tool.name);
    }
  }
  return exposure;
}

export function buildPhoenixRegistry(
  options: PhoenixExtensionOptions,
  extraExtensions: readonly Extension[] = [],
  toolPolicy: ToolExposurePolicy = {},
): Registry {
  const registry = createRegistry();
  const extensions = [
    CodingTools,
    createPhoenixExtension(options),
    createDesktopExtension({ configStore: options.configStore, dataDir: options.dataDir }),
    ...extraExtensions,
    ...customExtensions,
  ];
  for (const ext of applyToolPolicy(extensions, toolPolicy)) {
    registry.install(ext);
  }
  return registry;
}
