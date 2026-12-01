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
    assert.match(html, /data-theme="ember"/);
    assert.match(html, /data-theme="bone"/);
    assert.match(html, /data-theme="graphite"/);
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
