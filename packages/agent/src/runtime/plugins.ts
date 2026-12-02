import type { PluginManager } from "../plugins.ts";
import type { PhoenixRuntime } from "../runtime.ts";

/** The plugin surface: reload and last load result (#122 criterion 3). */
export function createPluginsApi(
  pluginManager: PluginManager,
): Pick<PhoenixRuntime, "reloadPlugins" | "listPlugins"> {
  return {
    reloadPlugins() {
      return pluginManager.reload();
    },

    listPlugins() {
      return pluginManager.status();
    },
  };
}
