import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { renderDashboardClient } from "../src/dashboard-ui-client.ts";
import { renderDashboardShell } from "../src/dashboard-ui-shell.ts";
import { renderDashboardStyles } from "../src/dashboard-ui-styles.ts";
import { renderDashboardHtml } from "../src/dashboard-ui.ts";

describe("Control UI Shell Contract", () => {
  it("renders hybrid navigation and workspace modes", () => {
    const html = renderDashboardHtml();
    for (const label of ["Overview", "Chat", "Sessions", "Automations", "Runtime", "Settings"]) {
      assert.match(html, new RegExp(`>${label}<`));
    }
    for (const mode of ["expanded", "compact", "focus"]) {
      assert.match(html, new RegExp(`data-workspace-mode="${mode}"`));
    }
  });

  it("renders collapse and theme controls", () => {
    const html = renderDashboardHtml();
    assert.match(html, /aria-controls="primary-rail"/);
    assert.match(html, /aria-controls="context-rail"/);
    assert.match(html, /aria-controls="runtime-inspector"/);
    assert.match(html, /data-restore-region="primary-rail"/);
    assert.match(html, /data-restore-region="context-rail"/);
    assert.match(html, /data-restore-region="runtime-inspector"/);
    assert.match(html, /data-theme="ember"/);
    assert.match(html, /data-theme="bone"/);
    assert.match(html, /data-theme="graphite"/);
  });

  it("renders accessible route targets for every workspace", () => {
    const html = renderDashboardHtml();
    for (const route of ["overview", "chat", "sessions", "automations", "runtime", "settings"]) {
      assert.match(html, new RegExp(`href="#route-${route}"`));
      assert.match(html, new RegExp(`id="route-${route}"`));
      assert.match(html, new RegExp(`data-route-view="${route}"`));
    }
  });

  it("renders resilient shell preference behavior", () => {
    const client = renderDashboardClient();
    assert.match(client, /phoenix_control_ui_preferences_v1/);
    for (const functionName of [
      "setWorkspaceMode",
      "toggleRegion",
      "setTheme",
      "loadPreferences",
    ]) {
      assert.match(client, new RegExp(`function ${functionName}\\(`));
    }
    assert.match(client, /theme: "ember"/);
    assert.match(client, /mode: "expanded"/);
    assert.match(client, /collapsedRegions: \[\]/);
    assert.match(client, /collapsedPanels: \[\]/);
    assert.match(client, /JSON\.parse/);
    assert.match(client, /localStorage\.setItem/);
  });

  it("normalizes malformed and incomplete preferences to presentation defaults", () => {
    const client = renderDashboardClient();
    const start = client.indexOf("function defaultPreferences()");
    const end = client.indexOf("let preferences = loadPreferences();");
    const functions = client.slice(start, end);
    const load = (stored: string | null) => {
      const evaluate = new Function(
        "localStorage",
        `const PREFERENCE_STORAGE_KEY = "phoenix_control_ui_preferences_v1";
         const PREFERENCE_VERSION = 1;
         const WORKSPACE_MODES = ["expanded", "compact", "focus"];
         const THEMES = ["ember", "bone", "graphite"];
         const COLLAPSIBLE_REGIONS = ["primary-rail", "context-rail", "runtime-inspector"];
         ${functions}
         return loadPreferences();`,
      );
      return evaluate({ getItem: () => stored });
    };
    const defaults = {
      version: 1,
      theme: "ember",
      mode: "expanded",
      collapsedRegions: [],
      collapsedPanels: [],
    };

    assert.deepEqual(load("{not json"), defaults);
    assert.deepEqual(load(JSON.stringify({ version: 99, theme: "bone" })), defaults);
    assert.deepEqual(load(JSON.stringify({ version: 1, theme: "bone" })), {
      ...defaults,
      theme: "bone",
    });
  });

  it("defines theme, focus, and reduced-motion styles", () => {
    const styles = renderDashboardStyles();
    assert.match(styles, /data-theme="ember"/);
    assert.match(styles, /data-theme="bone"/);
    assert.match(styles, /data-theme="graphite"/);
    assert.match(styles, /:focus-visible/);
    assert.match(styles, /prefers-reduced-motion:\s*reduce/);
  });

  it("retains every existing dashboard capability", () => {
    const html = renderDashboardHtml();
    for (const id of [
      "btn-swap",
      "btn-restart",
      "btn-rollback",
      "btn-backup-now",
      "opencode-form",
      "config-editor",
      "logs-view",
      "crash-view",
    ]) {
      assert.match(html, new RegExp(`id="${id}"`));
    }
  });

  it("composes the split renderer sections into one document", () => {
    const html = renderDashboardHtml();
    assert.equal(html.match(/<!doctype html>/g)?.length, 1);
    assert.ok(html.includes(renderDashboardShell()));
    assert.ok(html.includes(renderDashboardStyles()));
    assert.ok(html.includes(renderDashboardClient()));
  });
});
