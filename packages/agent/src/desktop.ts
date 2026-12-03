/** Stable desktop feature entry point. */
export { createDesktop } from "./desktop/controller.ts";
export { createDesktopExtension, type DesktopExtensionOptions } from "./desktop/extension.ts";
export { createDesktopRunner, RUN_MAX_OUTPUT_BYTES, RUN_TIMEOUT_MS } from "./desktop/runner.ts";
export { isValidKeysym } from "./desktop/input.ts";
export {
  buildPanelSeedCommands,
  desktopApplicationDirs,
  resolveDockItems,
} from "./desktop/panel.ts";
export type {
  Desktop,
  DesktopDeps,
  DesktopInputAction,
  DesktopRunResult,
  DesktopRunner,
  DesktopStatus,
} from "./desktop/types.ts";
