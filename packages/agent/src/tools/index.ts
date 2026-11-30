import { createRegistry, type Extension, type Registry } from "@earendil-works/pi-durable";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { customExtensions } from "./custom/index.ts";
import { createPhoenixExtension, type PhoenixExtensionOptions } from "./lifecycle.ts";

export function buildPhoenixRegistry(
  options: PhoenixExtensionOptions,
  extraExtensions: readonly Extension[] = [],
): Registry {
  const registry = createRegistry();
  registry.install(CodingTools);
  registry.install(createPhoenixExtension(options));
  for (const ext of extraExtensions) {
    registry.install(ext);
  }
  for (const ext of customExtensions) {
    registry.install(ext);
  }
  return registry;
}
