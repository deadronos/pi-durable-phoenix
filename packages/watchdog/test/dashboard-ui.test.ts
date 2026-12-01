import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { renderDashboardClient } from "../src/dashboard-ui-client.ts";
import { renderDashboardShell } from "../src/dashboard-ui-shell.ts";
import { renderDashboardStyles } from "../src/dashboard-ui-styles.ts";
import { renderDashboardHtml } from "../src/dashboard-ui.ts";

function routeHtml(html: string, route: string): string {
  const start = html.indexOf(`id="route-${route}"`);
  assert.notEqual(start, -1, `missing ${route} route`);
  const next = html.indexOf('<section class="route-view container" id="route-', start);
  const end = next === -1 ? html.length : next;
  return html.slice(start, end);
}

class FakeElement {
  private content = "";
  className = "";
  hidden = false;
  checked = false;
  title = "";
  scrollTop = 0;
  scrollHeight = 0;
  dataset: Record<string, string> = {};
  children: FakeElement[] = [];
  attributes: Record<string, string> = {};

  get textContent(): string {
    return this.content;
  }

  set textContent(value: string) {
    this.content = value;
    this.children = [];
  }

  append(...children: FakeElement[]): void {
    this.children.push(...children);
  }

  setAttribute(name: string, value: string): void {
    this.attributes[name] = value;
  }

  removeAttribute(name: string): void {
    delete this.attributes[name];
    if (name === "title") this.title = "";
  }
}

const runtimeElementNames = [
  "genPill",
  "healthDot",
  "healthText",
  "sseDot",
  "sseText",
  "cardBlue",
  "cardGreen",
  "badgeBlue",
  "badgeGreen",
  "badgeLkg",
  "kvBlue",
  "kvGreen",
  "kvRuntime",
  "attentionSummary",
  "logsView",
  "autoscroll",
  "crashSection",
  "crashView",
] as const;

type RuntimeElementName = (typeof runtimeElementNames)[number];

function snapshotRuntimeClient(): {
  renderSnapshot: (snapshot: unknown) => void;
  renderLiveSnapshot: (snapshot: unknown) => void;
  els: Record<RuntimeElementName, FakeElement>;
} {
  const client = renderDashboardClient();
  const start = client.indexOf("      function setKv(");
  const end = client.indexOf("      function openConfirm(", start);
  assert.notEqual(start, -1);
  assert.notEqual(end, -1);
  const functions = client.slice(start, end);
  const els = Object.fromEntries(
    runtimeElementNames.map((name) => [name, new FakeElement()]),
  ) as Record<RuntimeElementName, FakeElement>;
  const renderAsyncState = (target: FakeElement, state: string, safeMessage: string) => {
    target.dataset.asyncState = state;
    target.textContent = safeMessage;
  };
  const evaluate = new Function(
    "els",
    "document",
    "renderAsyncState",
    `let logLines = [];
     let lastValidSnapshot = null;
     ${functions}
     return { renderSnapshot, renderLiveSnapshot };`,
  );
  return {
    ...evaluate(els, { createElement: () => new FakeElement() }, renderAsyncState),
    els,
  };
}

function validSnapshot() {
  return {
    deployState: {
      generation: 4,
      activeSlot: "blue",
      lastKnownGoodSlot: "green",
      lastSwapReason: "validation",
    },
    process: {
      healthy: true,
      pid: 1234,
      uptimeMs: 2500,
      consecutiveCrashes: 0,
    },
    heartbeat: { ageMs: 50 },
    slots: {
      blue: { exists: true },
      green: { exists: true },
    },
    lastCrashLog: null,
    recentLogs: ["started"],
  };
}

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
        streamReplies: true,
        showToolActivity: true,
        expandToolOutput: false,
        preserveDrafts: true,
        enterSends: true,
        showReasoning: false,
        defaultLanding: "overview",
        defaultChatScope: "shared-main",
        autoExpandInspectorOnFailure: true,
        autoTitleSessions: true,
      },
    };

    assert.deepEqual(load("{not json"), defaults);
    assert.deepEqual(load(JSON.stringify({ version: 99, theme: "bone" })), defaults);
    assert.deepEqual(load(JSON.stringify({ version: 1, theme: "bone" })), {
      ...defaults,
      theme: "bone",
    });
    assert.deepEqual(
      load(
        JSON.stringify({
          version: 1,
          chatDefaults: { showReasoning: true, defaultChatScope: "invalid" },
        }),
      ),
      {
        ...defaults,
        chatDefaults: { ...defaults.chatDefaults, showReasoning: true },
      },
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

  it("keeps narrow Context and Inspector surfaces available as sheets", () => {
    const styles = renderDashboardStyles();
    const narrow = styles.slice(styles.indexOf("@media (max-width: 1100px)"));
    assert.match(narrow, /\.secondary-rails\s*\{[\s\S]*position:\s*fixed/);
    assert.doesNotMatch(narrow, /\.secondary-rails\s*\{[\s\S]*display:\s*none/);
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

  it("provides one shared accessible async-state renderer", () => {
    const client = renderDashboardClient();
    assert.match(client, /function renderAsyncState\(target, state, safeMessage\)/);
    assert.match(client, /target\.dataset\.asyncState = state/);
    assert.match(client, /target\.textContent = safeMessage/);
    assert.match(client, /setAttribute\(\s*"role",\s*state === "error"/);
    assert.match(client, /aria-live/);
  });

  it("renders loading, empty, error, unauthorized, and reconnect states", () => {
    const client = renderDashboardClient();
    for (const state of ["loading", "empty", "error", "unauthorized"]) {
      assert.match(client, new RegExp(`renderAsyncState\\([^\\n]+, "${state}"`));
    }
    for (const endpoint of [
      "/api/usage",
      "/api/audit?limit=15",
      "/api/backups",
      "/api/config",
      "/api/auth/opencode",
    ]) {
      assert.match(client, new RegExp(endpoint.replaceAll("/", "\\/").replace("?", "\\?")));
      assert.match(client, /renderAsyncState/);
    }
    assert.match(client, /Live stream reconnecting/);
    assert.match(client, /lastValidSnapshot/);
    assert.match(client, /function renderBootstrapFailure\(res\)/);
    for (const target of [
      "els.usage",
      "els.backups",
      "els.audit",
      "els.cfgFeedback",
      "els.ocStatus",
    ]) {
      assert.match(client, new RegExp(`\\[${target.replaceAll(".", "\\.")},`));
    }
  });

  it("rejects an invalid snapshot before mutating the last valid runtime view", () => {
    const client = snapshotRuntimeClient();
    client.renderSnapshot(validSnapshot());
    const before = {
      generation: client.els.genPill.textContent,
      health: client.els.healthText.textContent,
      blueClass: client.els.cardBlue.className,
      badge: client.els.badgeLkg.textContent,
      runtimeChildren: client.els.kvRuntime.children.map((child) => child.textContent),
      attention: client.els.attentionSummary.textContent,
    };

    assert.throws(() =>
      client.renderSnapshot({
        ...validSnapshot(),
        deployState: {
          ...validSnapshot().deployState,
          generation: 99,
          lastKnownGoodSlot: "invalid",
        },
      }),
    );
    assert.deepEqual(
      {
        generation: client.els.genPill.textContent,
        health: client.els.healthText.textContent,
        blueClass: client.els.cardBlue.className,
        badge: client.els.badgeLkg.textContent,
        runtimeChildren: client.els.kvRuntime.children.map((child) => child.textContent),
        attention: client.els.attentionSummary.textContent,
      },
      before,
    );
  });

  it("clears stale SSE warning presentation after a later valid status", () => {
    const client = snapshotRuntimeClient();
    client.els.sseDot.className = "dot warn";
    client.els.sseText.textContent = "Ignored invalid live status update.";
    client.els.sseText.dataset.asyncState = "error";
    client.els.sseText.title = "Showing the last valid runtime snapshot";

    client.renderLiveSnapshot(validSnapshot());

    assert.equal(client.els.sseDot.className, "dot ok");
    assert.equal(client.els.sseText.textContent, "SSE live");
    assert.equal(client.els.sseText.dataset.asyncState, "ready");
    assert.equal(client.els.sseText.title, "");
  });

  it("moves focus to a restore control after collapse and back to a region after restore", () => {
    const client = renderDashboardClient();
    assert.match(client, /restoreControl\?\.focus\(\)/);
    assert.match(client, /target\.focus\(\)/);
    assert.match(client, /focusRegion\(region, collapsing\)/);
  });

  it("only confirms destructive actions through an explicit modal confirm", () => {
    const client = renderDashboardClient();
    assert.match(client, /confirmationRequested = false/);
    assert.match(client, /els\.dialog\.addEventListener\("cancel"/);
    assert.match(client, /result !== "confirm" \|\| !confirmationRequested \|\| !endpoint/);
    assert.match(
      client,
      /els\.dialogOk\.addEventListener\("click", \(\) => \{\s+confirmationRequested = true/,
    );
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

  it("maps operational capabilities into Overview and Runtime", () => {
    const html = renderDashboardHtml();
    const overview = routeHtml(html, "overview");
    for (const id of [
      "health-text",
      "card-blue",
      "card-green",
      "kv-runtime",
      "kv-usage",
      "attention-summary",
      "audit-list",
      "backups-list",
    ]) {
      assert.match(overview, new RegExp(`id="${id}"`));
    }

    const runtime = routeHtml(html, "runtime");
    for (const id of [
      "btn-swap",
      "btn-restart",
      "btn-rollback",
      "opencode-form",
      "config-editor",
      "logs-view",
      "crash-view",
    ]) {
      assert.match(runtime, new RegExp(`id="${id}"`));
    }
  });

  it("provides appearance, workspace, and chat defaults in Settings", () => {
    const settings = routeHtml(renderDashboardHtml(), "settings");
    assert.match(settings, /data-theme="ember"/);
    assert.match(settings, /data-theme="bone"/);
    assert.match(settings, /data-theme="graphite"/);
    assert.match(settings, /data-workspace-mode="expanded"/);
    assert.match(settings, /data-workspace-mode="compact"/);
    assert.match(settings, /data-workspace-mode="focus"/);
    for (const name of [
      "streamReplies",
      "showToolActivity",
      "expandToolOutput",
      "preserveDrafts",
      "enterSends",
      "showReasoning",
    ]) {
      assert.match(settings, new RegExp(`data-chat-default="${name}"`));
    }
  });

  it("marks agent-backed routes as unavailable instead of simulating data", () => {
    const html = renderDashboardHtml();
    for (const route of ["chat", "sessions", "automations"]) {
      const view = routeHtml(html, route);
      assert.match(view, /disabled/);
      assert.match(view, /agent control adapter unavailable/);
    }
  });

  it("persists normalized chat presentation defaults", () => {
    const client = renderDashboardClient();
    assert.match(client, /chatDefaults/);
    assert.match(client, /streamReplies: true/);
    assert.match(client, /showToolActivity: true/);
    assert.match(client, /showReasoning: false/);
    assert.match(client, /function applyChatDefaults\(/);
  });

  it("composes the split renderer sections into one document", () => {
    const html = renderDashboardHtml();
    assert.equal(html.match(/<!doctype html>/g)?.length, 1);
    assert.ok(html.includes(renderDashboardShell()));
    assert.ok(html.includes(renderDashboardStyles()));
    assert.ok(html.includes(renderDashboardClient()));
  });
});
