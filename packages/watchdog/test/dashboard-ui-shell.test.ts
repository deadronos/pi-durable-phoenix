import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as testSupport from "./dashboard-ui-test-support.ts";
import { renderDashboardClient } from "../src/dashboard-ui-client.ts";
import { renderDashboardShell } from "../src/dashboard-ui-shell.ts";
import { renderDashboardStyles } from "../src/dashboard-ui-styles.ts";
import { renderDashboardHtml } from "../src/dashboard-ui.ts";

describe("Control UI shell and navigation", () => {
  it("renders hybrid navigation and workspace modes", () => {
    const html = renderDashboardHtml();
    for (const label of ["Overview", "Chat", "Sessions", "Runtime", "Settings"]) {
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

  it("serves inline client script that parses", () => {
    const html = renderDashboardHtml();
    const start = html.indexOf("<script>") + "<script>".length;
    const end = html.indexOf("</script>", start);
    assert.notEqual(end, -1, "missing inline script terminator");
    assert.doesNotThrow(() => new Function(html.slice(start, end)));
  });

  it("renders accessible route targets for every workspace", () => {
    const html = renderDashboardHtml();
    for (const route of ["overview", "chat", "sessions", "runtime", "settings"]) {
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
    const start = client.indexOf("function defaultChatDefaults()");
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
         const COLLAPSIBLE_PANELS = ["blue-slot", "green-slot", "runtime-pulse", "attention", "usage", "backups", "audit"];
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
      chatDefaults: {
        showToolActivity: true,
        expandToolOutput: false,
        preserveDrafts: true,
        enterSends: true,
        defaultLanding: "overview",
        defaultChatScope: "shared-main",
      },
    };

    assert.deepEqual(load("{not json"), defaults);
    assert.deepEqual(load(JSON.stringify({ version: 99, theme: "bone" })), defaults);
    assert.deepEqual(load(JSON.stringify({ version: 1, theme: "bone" })), {
      ...defaults,
      theme: "bone",
    });
    // #120: a preference that no code reads is no longer part of the stored shape.
    assert.deepEqual(
      load(
        JSON.stringify({
          version: 1,
          chatDefaults: { showReasoning: true, defaultChatScope: "independent" },
        }),
      ),
      {
        ...defaults,
        chatDefaults: { ...defaults.chatDefaults, defaultChatScope: "independent" },
      },
    );
    assert.deepEqual(
      load(
        JSON.stringify({
          version: 1,
          chatDefaults: { showReasoning: true, defaultChatScope: "invalid" },
        }),
      ),
      defaults,
    );
  });

  it("defines theme, focus, and reduced-motion styles", () => {
    const styles = renderDashboardStyles();
    assert.match(styles, /data-theme="ember"/);
    assert.match(styles, /data-theme="bone"/);
    assert.match(styles, /data-theme="graphite"/);
    assert.match(styles, /:focus-visible/);
    assert.match(styles, /prefers-reduced-motion:\s*reduce/);
  });

  it("uses AA-contrast foregrounds for normal-size primary button text", () => {
    const styles = renderDashboardStyles();
    assert.match(styles, /button\.primary\s*\{[\s\S]*?color:\s*var\(--accent-ink\)/);
    assert.match(styles, /button\s*\{[\s\S]*?font-size:\s*0\.88rem/);
    for (const theme of ["ember", "bone", "graphite"]) {
      const background = testSupport.themeToken(styles, theme, "--blue");
      const foreground = testSupport.themeToken(styles, theme, "--accent-ink");
      assert.ok(
        testSupport.contrastRatio(background, foreground) >= 4.5,
        `${theme} primary button contrast is below 4.5:1`,
      );
    }
  });

  it("keeps narrow Context and Inspector surfaces available as sheets", () => {
    const styles = renderDashboardStyles();
    const narrow = styles.slice(styles.indexOf("@media (max-width: 1100px)"));
    assert.match(narrow, /\.secondary-rails\s*\{[\s\S]*position:\s*fixed/);
    assert.doesNotMatch(narrow, /\.secondary-rails\s*\{[^}]*display:\s*none/);
    assert.match(
      styles,
      /@media \(max-width: 760px\)[\s\S]*\.primary-rail\s*\{[\s\S]*position:\s*fixed/,
    );
    for (const region of ["primary-rail", "context-rail", "runtime-inspector"]) {
      assert.match(
        renderDashboardShell(),
        new RegExp(`data-collapse-region="${region}"[^>]*>Close`),
      );
    }
  });

  it("makes narrow rail sheets modal-like and dismissible", () => {
    const shell = renderDashboardShell();
    assert.match(shell, /class="sheet-backdrop"/);
    assert.match(shell, /data-close-mobile-sheets/);

    const client = renderDashboardClient();
    assert.match(client, /matchMedia\("\(max-width: 1100px\)"\)/);
    assert.match(client, /matchMedia\("\(max-width: 760px\)"\)/);
    assert.match(client, /setAttribute\("role", "dialog"\)/);
    assert.match(client, /setAttribute\("aria-modal", "true"\)/);
    assert.match(client, /setBackgroundState\(workspace, isModalOpen\)/);
    assert.match(client, /event\.key === "Escape"/);
    assert.match(client, /function trapMobileSheetFocus\(/);
    assert.match(client, /closeMobileSheet\(\);\s*setRoute/);
  });

  it("makes every modal sheet background surface inert while preserving sheet focus", () => {
    const harness = testSupport.modalBehaviorHarness();

    harness.api.openMobileSheet("context-rail", harness.opener);

    assert.equal(harness.ownerDocument.activeElement, harness.contextClose);
    assert.equal(harness.context.inert, false);
    assert.equal(harness.context.getAttribute("role"), "dialog");
    assert.equal(harness.primary.inert, true);
    assert.equal(harness.workspace.inert, true);
    assert.equal(harness.inspector.inert, true);
    assert.equal(harness.primary.attributes["aria-hidden"], "true");
    assert.equal(harness.workspace.attributes["aria-hidden"], "true");
    assert.equal(harness.inspector.attributes["aria-hidden"], "true");
    assert.equal(harness.secondary.inert, false);
    assert.equal(harness.backdrop.hidden, false);
    assert.equal(harness.document.body.style.overflow, "hidden");

    harness.api.openMobileSheet("primary-rail", harness.opener);

    assert.equal(harness.ownerDocument.activeElement, harness.primaryClose);
    assert.equal(harness.primary.inert, false);
    assert.equal(harness.workspace.inert, true);
    assert.equal(harness.secondary.inert, true);
    assert.equal(harness.secondary.attributes["aria-hidden"], "true");
  });

  it("traps sheet focus and closes sheets on Escape, backdrop, and route activation", () => {
    const harness = testSupport.modalBehaviorHarness();
    const opener = harness.opener;

    harness.api.openMobileSheet("context-rail", opener);
    harness.contextClose.focus();
    let prevented = false;
    harness.api.trapMobileSheetFocus({
      key: "Tab",
      preventDefault: () => {
        prevented = true;
      },
    });
    assert.equal(prevented, true);
    assert.equal(harness.ownerDocument.activeElement, harness.contextClose);

    harness.api.handleMobileSheetKeydown({
      key: "Escape",
      preventDefault: () => {
        prevented = true;
      },
    });
    assert.equal(harness.api.getMobileOpenRegion(), null);
    assert.equal(harness.ownerDocument.activeElement, opener);

    harness.api.openMobileSheet("context-rail", opener);
    harness.api.handleMobileSheetBackdrop();
    assert.equal(harness.api.getMobileOpenRegion(), null);
    assert.equal(harness.ownerDocument.activeElement, opener);

    harness.api.openMobileSheet("context-rail", opener);
    harness.api.handleMobileSheetRoute("runtime");
    assert.equal(harness.api.getMobileOpenRegion(), null);
    assert.equal(harness.route, "runtime");
    assert.equal(harness.ownerDocument.activeElement, opener);
    assert.equal(harness.primary.inert, false);
    assert.equal(harness.workspace.inert, false);
    assert.equal(harness.secondary.inert, false);
    assert.equal(harness.backdrop.hidden, true);
  });

  it("moves focus to a restore control after collapse and back to a region after restore", () => {
    const client = renderDashboardClient();
    assert.match(client, /restoreControl\?\.focus\(\)/);
    assert.match(client, /target\.focus\(\)/);
    assert.match(client, /focusRegion\(region, collapsing\)/);
  });

  it("provides the Chat workspace and no dead Automations stub", () => {
    const html = renderDashboardHtml();
    const chat = testSupport.routeHtml(html, "chat");
    assert.doesNotMatch(chat, /read-only/);
    for (const id of [
      "chat-session-select",
      "chat-new-session",
      "chat-transcript",
      "chat-live",
      "chat-composer",
      "chat-input",
      "chat-send",
      "chat-steer",
      "chat-stop",
      "chat-compact",
      "chat-approve",
      "chat-deny",
      "chat-draft-note",
      "chat-capability-note",
    ]) {
      assert.match(chat, new RegExp(`id="${id}"`));
    }
    assert.match(chat, /Shift\+Enter/);
    assert.match(chat, /aria-live="polite"/);
    // #120: the Automations route was a permanently disabled stub, so it is gone.
    assert.doesNotMatch(html, /id="route-automations"/);
    assert.doesNotMatch(html, />Automations</);
    const sessions = testSupport.routeHtml(html, "sessions");
    assert.match(sessions, /Read-only/);
    for (const id of [
      "sessions-search",
      "sessions-list",
      "session-details",
      "session-transcript",
    ]) {
      assert.match(sessions, new RegExp(`id="${id}"`));
    }
    for (const action of ["Send prompt", "Steer", "Cancel", "Compact", "Resolve approval"]) {
      // #120: these were five permanently disabled buttons. The route explains that browser
      // access is read-only and offers "Open in Chat" instead of rendering dead chrome.
      assert.doesNotMatch(sessions, new RegExp(`>${action}</button>`));
    }
    assert.match(sessions, /id="session-open-chat"/);
    assert.match(sessions, /read-only/i);
  });

  it("renders and persists independently collapsible Overview panels", () => {
    const shell = renderDashboardShell();
    for (const panel of [
      "blue-slot",
      "green-slot",
      "runtime-pulse",
      "attention",
      "usage",
      "backups",
      "audit",
    ]) {
      assert.match(shell, new RegExp(`data-collapse-panel="${panel}"`));
      assert.match(shell, new RegExp(`data-panel-content="${panel}"`));
    }

    const client = renderDashboardClient();
    assert.match(client, /collapsedPanels: normalizedStrings/);
    assert.match(client, /function togglePanel\(/);
    assert.match(client, /control\.setAttribute\(\s*"aria-label"/);
    assert.match(client, /savePreferences\(\)/);
  });

  it("derives the workspace mode from independent region collapses", () => {
    const functions = testSupport.clientFunctions(
      "      function normalizedStrings(",
      "      function renderAsyncState(",
    );
    const evaluate = new Function(
      `const WORKSPACE_MODES = ["expanded", "compact", "focus"];
       const COLLAPSIBLE_REGIONS = ["primary-rail", "context-rail", "runtime-inspector"];
       ${functions};
       return { workspaceModeForRegions, normalizeCollapsedRegions };`,
    )() as {
      workspaceModeForRegions(regions: string[]): string;
      normalizeCollapsedRegions(regions: string[]): string[];
    };
    const { workspaceModeForRegions: mode, normalizeCollapsedRegions: normalize } = evaluate;

    assert.equal(mode([]), "expanded");
    assert.equal(mode(["context-rail", "runtime-inspector"]), "compact");
    assert.equal(mode(["primary-rail", "context-rail", "runtime-inspector"]), "focus");
    // #120: any other combination is a first-class state, not coerced back to a preset.
    assert.equal(mode(["primary-rail"]), "custom");
    assert.equal(mode(["context-rail"]), "custom");

    assert.deepEqual(normalize(["context-rail", "unknown", "context-rail"]), ["context-rail"]);
    assert.deepEqual(normalize([]), []);
  });

  it("makes restore buttons switch Compact and Focus to Expanded persistently", () => {
    // Explicit workspace-mode buttons still write a preset...
    for (const region of ["primary-rail", "context-rail", "runtime-inspector"] as const) {
      const harness = testSupport.regionToggleHarness("focus");
      harness.controls.get(`restore:${region}`)!.click();
      // ...but restoring one region must not reopen the other two (#120).
      assert.deepEqual(
        harness.api.preferences.collapsedRegions,
        ["primary-rail", "context-rail", "runtime-inspector"].filter((value) => value !== region),
      );
      assert.notEqual(harness.api.preferences.mode, "focus");
      assert.equal(harness.targets[region].hidden, false);
      assert.deepEqual(JSON.parse(harness.persisted.at(-1)!), harness.api.preferences);
    }
  });

  it("collapses and restores each region without touching the others", () => {
    const expanded = testSupport.regionToggleHarness("expanded");
    expanded.controls.get("collapse:primary-rail")!.click();
    // #120: this used to snap straight back open because it normalised to the Expanded preset.
    assert.deepEqual(expanded.api.preferences.collapsedRegions, ["primary-rail"]);
    assert.equal(expanded.api.preferences.mode, "custom");
    assert.equal(expanded.targets["primary-rail"].hidden, true);
    assert.equal(expanded.targets["context-rail"].hidden, false);
    assert.equal(expanded.targets["runtime-inspector"].hidden, false);

    expanded.controls.get("restore:primary-rail")!.click();
    assert.deepEqual(expanded.api.preferences.collapsedRegions, []);
    assert.equal(expanded.api.preferences.mode, "expanded");

    const secondary = testSupport.regionToggleHarness("expanded");
    secondary.controls.get("collapse:context-rail")!.click();
    // #120: collapsing the context rail used to take the inspector with it.
    assert.deepEqual(secondary.api.preferences.collapsedRegions, ["context-rail"]);
    assert.equal(secondary.targets["context-rail"].hidden, true);
    assert.equal(secondary.targets["runtime-inspector"].hidden, false);
    assert.equal(secondary.targets["primary-rail"].hidden, false);
  });

  it("repairs restored preferences with inconsistent modes and region visibility", () => {
    const client = renderDashboardClient();
    const start = client.indexOf("function defaultChatDefaults()");
    const end = client.indexOf("let preferences = loadPreferences();");
    const functions = client.slice(start, end);
    const load = (stored: Record<string, unknown>) => {
      const evaluate = new Function(
        "localStorage",
        `const PREFERENCE_STORAGE_KEY = "phoenix_control_ui_preferences_v1";
         const PREFERENCE_VERSION = 1;
         const WORKSPACE_MODES = ["expanded", "compact", "focus"];
         const THEMES = ["ember", "bone", "graphite"];
         const COLLAPSIBLE_REGIONS = ["primary-rail", "context-rail", "runtime-inspector"];
         const COLLAPSIBLE_PANELS = ["blue-slot", "green-slot", "runtime-pulse", "attention", "usage", "backups", "audit"];
         ${functions}
         return loadPreferences();`,
      );
      return evaluate({ getItem: () => JSON.stringify(stored) });
    };

    assert.equal(
      load({
        version: 1,
        mode: "expanded",
        collapsedRegions: ["context-rail", "runtime-inspector"],
      }).mode,
      "compact",
    );
    assert.equal(
      load({
        version: 1,
        mode: "focus",
        collapsedRegions: [],
      }).mode,
      "expanded",
    );
    assert.deepEqual(
      load({
        version: 1,
        collapsedPanels: ["usage", "unknown"],
      }).collapsedPanels,
      ["usage"],
    );
  });

  it("wires the Context and Runtime Inspector rails to the live snapshot", () => {
    const client = testSupport.snapshotRuntimeClient();
    const snapshot = testSupport.validSnapshot();
    snapshot.lastCrashLog = "boom";
    client.renderSnapshot(snapshot);

    assert.match(testSupport.elementText(client.els.contextKv), /Active slot.*blue/);
    assert.match(testSupport.elementText(client.els.contextKv), /Last known good.*green/);
    assert.match(testSupport.elementText(client.els.inspectorKv), /PID.*1234/);
    // The crash-log sentence is a link now, not prose in the Attention summary.
    assert.match(testSupport.elementText(client.els.attentionSummary), /crash log is available/);
    assert.ok(
      client.els.attentionSummary.children.some(
        (child) => child.attributes.href === "#route-runtime",
      ),
      "crash log mention is not a link",
    );
    assert.equal(client.els.inspectorCrash.hidden, false);
  });

  it("uses a single-column mobile nav and a decluttered sticky toolbar", () => {
    const styles = renderDashboardStyles();
    const narrow = styles.slice(styles.indexOf("@media (max-width: 760px)"));
    assert.match(
      narrow,
      /#primary-navigation\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)/,
    );
    assert.doesNotMatch(narrow, /repeat\(3, minmax\(0, 1fr\)\)/);
    assert.match(
      narrow,
      /\.workspace-toolbar\s*>\s*#workspace-mode-controls[\s\S]{0,200}display:\s*none/,
    );
    assert.match(narrow, /\.workspace-toolbar\s*>\s*#theme-controls[\s\S]{0,200}display:\s*none/);
  });

  it("uses an h2 in dialogs and moves focus when the route changes", () => {
    const shell = renderDashboardShell();
    assert.match(shell, /<dialog id="confirm-dialog"[\s\S]*?<h2 id="confirm-title">/);
    assert.doesNotMatch(shell, /<h1 id="confirm-title">/);
    assert.match(shell, /<dialog id="new-chat-dialog"[\s\S]*?<h2 id="new-chat-title">/);
    assert.match(renderDashboardStyles(), /dialog h2\s*\{/);

    const client = renderDashboardClient();
    assert.match(client, /heading\.tabIndex = -1;/);
    assert.match(client, /heading\.focus\(\);/);
  });

  it("composes the split renderer sections into one document", () => {
    const html = renderDashboardHtml();
    assert.equal(html.match(/<!doctype html>/g)?.length, 1);
    assert.ok(html.includes(renderDashboardShell()));
    assert.ok(html.includes(renderDashboardStyles()));
    assert.ok(html.includes(renderDashboardClient()));
  });
});
