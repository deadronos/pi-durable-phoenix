import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CONTROL_UI_TRANSCRIPT_LIMIT } from "../../core/src/control-ui.ts";
import { readUiAsset } from "../src/dashboard-ui-assets.ts";
import { CONTROL_UI_CLIENT_PARTS, renderDashboardClient } from "../src/dashboard-ui-client.ts";
import { renderDashboardStyles } from "../src/dashboard-ui-styles.ts";

/**
 * #122 moved the Control UI out of template strings into files under `packages/watchdog/src/ui/`.
 *
 * Those files are read at runtime, so two things can silently rot: the manifest can drift from the
 * directory (a part renamed or dropped), and a constant that used to be interpolated from core can
 * drift from its source. Both are invisible in the browser — they produce a script that parses but
 * misbehaves — so they are pinned here. The "missing asset" path is exercised too: the watchdog must
 * fail loudly rather than serve an empty page.
 */
describe("Control UI assets (#122)", () => {
  it("ships every client part named by the manifest", () => {
    for (const part of CONTROL_UI_CLIENT_PARTS) {
      const text = readUiAsset(part);
      assert.ok(text.trim().length > 0, `${part} is empty`);
      assert.ok(!text.includes("</script>"), `${part} would close the inline script tag`);
    }
  });

  it("assembles the parts in dependency order", () => {
    const client = renderDashboardClient();
    const order = [
      "const PREFERENCE_STORAGE_KEY",
      "function applyPreferences()",
      "async function apiFetch(",
      "function renderSnapshot(",
      "function createChatView(",
      "function createSessionsView(",
      "function createSessionsRenderer(",
      "const sessionsView = createSessionsView(",
    ];
    const positions = order.map((marker) => {
      const index = client.indexOf(marker);
      assert.notEqual(index, -1, `missing ${marker}`);
      return index;
    });
    assert.deepEqual(
      positions,
      positions.toSorted((a, b) => a - b),
      "client parts are out of order",
    );
  });

  it("keeps the sessions page size in step with the core contract", () => {
    // The client used to interpolate this constant into a template literal; now it is a literal in
    // the served script, so the link has to be asserted rather than implied by an import.
    assert.match(
      renderDashboardClient(),
      new RegExp(`const pageSize = ${CONTROL_UI_TRANSCRIPT_LIMIT};`),
    );
  });

  it("fails loudly, naming the file and directory, when an asset is missing", () => {
    assert.throws(
      () => readUiAsset("__missing__.js"),
      (error: unknown) =>
        error instanceof Error &&
        error.message.includes("__missing__.js") &&
        error.message.includes("src/ui"),
    );
  });

  it("serves styles and script from files, not template literals", () => {
    const styles = renderDashboardStyles();
    assert.match(styles, /^ {6}:root \{/);
    assert.doesNotMatch(styles, /\$\{/);
    assert.ok(styles.indexOf(":root {") < styles.indexOf("body {"));
    assert.ok(styles.indexOf("body {") < styles.indexOf(".sessions-layout {"));
    assert.ok(styles.indexOf(".sessions-layout {") < styles.indexOf(".control-ui-shell {"));
    assert.ok(styles.indexOf(".control-ui-shell {") < styles.indexOf("@media (max-width: 760px)"));
    assert.ok(
      styles.indexOf("@media (max-width: 760px)") <
        styles.indexOf("@media (prefers-reduced-motion: reduce)"),
    );
    assert.match(styles, /@media \(prefers-reduced-motion: reduce\)/);
  });
});
