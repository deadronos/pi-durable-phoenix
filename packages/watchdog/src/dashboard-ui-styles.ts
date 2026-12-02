import { indentAsset, readUiAsset } from "./dashboard-ui-assets.ts";

/**
 * Dashboard stylesheet, served inline from the ordered CSS assets in `src/ui/styles/`.
 *
 * Moving it out of a template literal means the CSS is now real files that `oxfmt` formats and
 * `oxlint` lints (a broken declaration can no longer hide inside a string). Keep these contiguous
 * sections in their original order: theme tokens, view rules, then shell and responsive rules. A
 * newline between files restores the blank separator Oxfmt removes at each file's end, preserving
 * the original served bytes, including the final newline.
 */
export function renderDashboardStyles(): string {
  const styles = ["theme.css", "views.css", "shell.css"]
    .map((name) => readUiAsset(`styles/${name}`))
    .join("\n");
  return indentAsset(styles, "      ");
}
