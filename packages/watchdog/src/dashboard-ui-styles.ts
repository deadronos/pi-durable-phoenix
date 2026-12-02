import { indentAsset, readUiAsset } from "./dashboard-ui-assets.ts";

/**
 * Dashboard stylesheet, served inline from `src/ui/styles.css`.
 *
 * Moving it out of a template literal means the CSS is now a real file that `oxfmt` formats and
 * `oxlint` lints (a broken declaration can no longer hide inside a string). The served bytes are
 * identical: the file is authored at column 0 and re-indented to the six spaces it had inline.
 */
export function renderDashboardStyles(): string {
  return indentAsset(readUiAsset("styles.css"), "      ");
}
