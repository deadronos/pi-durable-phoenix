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
  inert = false;
  checked = false;
  disabled = false;
  value = "";
  isConnected = true;
  tabIndex = -1;
  focusable = false;
  title = "";
  scrollTop = 0;
  scrollHeight = 0;
  dataset: Record<string, string> = {};
  children: FakeElement[] = [];
  attributes: Record<string, string> = {};
  ownerDocument: { activeElement: FakeElement | null } | null = null;
  focusCount = 0;
  private listeners = new Map<string, Array<() => void>>();

  get textContent(): string {
    return this.content;
  }

  set textContent(value: string) {
    this.content = value;
    this.children = [];
  }

  append(...children: FakeElement[]): void {
    this.children.push(...children);
    for (const child of children) {
      child.ownerDocument = this.ownerDocument;
    }
  }

  contains(element: FakeElement): boolean {
    return element === this || this.children.some((child) => child.contains(element));
  }

  focus(): void {
    if (this.ownerDocument) this.ownerDocument.activeElement = this;
    this.focusCount += 1;
  }

  querySelector(_selector?: string): FakeElement | null {
    for (const child of this.children) {
      if (child.focusable) return child;
      const nested = child.querySelector();
      if (nested) return nested;
    }
    return null;
  }

  querySelectorAll(_selector?: string): FakeElement[] {
    return this.children.flatMap((child) => [
      ...(child.focusable ? [child] : []),
      ...child.querySelectorAll(),
    ]);
  }

  setAttribute(name: string, value: string): void {
    this.attributes[name] = value;
  }

  getAttribute(name: string): string | null {
    return this.attributes[name] ?? null;
  }

  removeAttribute(name: string): void {
    delete this.attributes[name];
    if (name === "title") this.title = "";
  }

  addEventListener(type: string, listener: () => void): void {
    const listeners = this.listeners.get(type) ?? [];
    listeners.push(listener);
    this.listeners.set(type, listeners);
  }

  click(): void {
    if (!this.disabled) this.dispatch("click");
  }

  dispatch(type: string): void {
    for (const listener of this.listeners.get(type) ?? []) listener();
  }
}

function attachFakeTree(
  root: FakeElement,
  ownerDocument: { activeElement: FakeElement | null },
): void {
  root.ownerDocument = ownerDocument;
  for (const child of root.children) attachFakeTree(child, ownerDocument);
}

function modalBehaviorHarness() {
  const functions = clientFunctions(
    "      function syncModalShellState(",
    "      function focusRegion(",
  );
  const activeElement = { value: null as FakeElement | null };
  const ownerDocument = {
    get activeElement() {
      return activeElement.value;
    },
    set activeElement(value: FakeElement | null) {
      activeElement.value = value;
    },
  };
  const primary = new FakeElement();
  const context = new FakeElement();
  const inspector = new FakeElement();
  const primaryClose = new FakeElement();
  const contextClose = new FakeElement();
  const inspectorClose = new FakeElement();
  primaryClose.focusable = true;
  contextClose.focusable = true;
  inspectorClose.focusable = true;
  primary.append(primaryClose);
  context.append(contextClose);
  inspector.append(inspectorClose);
  const workspace = new FakeElement();
  const secondary = new FakeElement();
  secondary.append(context, inspector);
  const backdrop = new FakeElement();
  const opener = new FakeElement();
  opener.focusable = true;
  for (const element of [primary, context, inspector, workspace, secondary, backdrop, opener]) {
    attachFakeTree(element, ownerDocument);
  }
  opener.isConnected = true;
  const ids = new Map([
    ["primary-rail", primary],
    ["context-rail", context],
    ["runtime-inspector", inspector],
  ]);
  const document = {
    activeElement: ownerDocument.activeElement,
    getElementById(id: string) {
      return ids.get(id) ?? null;
    },
    querySelector(selector: string) {
      if (selector === ".control-ui-workspace") return workspace;
      if (selector === ".secondary-rails") return secondary;
      if (selector === "[data-close-mobile-sheets]") return backdrop;
      return null;
    },
    body: {
      style: {
        overflow: "",
        removeProperty(name: string) {
          if (name === "overflow") this.overflow = "";
        },
      },
    },
  };
  Object.defineProperty(document, "activeElement", {
    configurable: true,
    get: () => ownerDocument.activeElement,
  });
  let route = "";
  const evaluate = new Function(
    "document",
    "COLLAPSIBLE_REGIONS",
    "primarySheetQuery",
    "secondarySheetQuery",
    `let mobileOpenRegion = null;
     let mobileReturnFocus = null;
     function regionUsesMobileSheet(region) {
       return region === "primary-rail" ? primarySheetQuery.matches : secondarySheetQuery.matches;
     }
     function applyPreferences() { syncModalShellState(); }
     function setRoute(value) { routeChanged = value; }
     let routeChanged = "";
     ${functions}
     return {
       openMobileSheet,
       closeMobileSheet,
       trapMobileSheetFocus,
       syncModalShellState,
       handleMobileSheetBackdrop,
       handleMobileSheetKeydown,
       handleMobileSheetRoute,
       getMobileOpenRegion: () => mobileOpenRegion,
       getRoute: () => routeChanged,
     };`,
  );
  const api = evaluate(
    document,
    ["primary-rail", "context-rail", "runtime-inspector"],
    { matches: true },
    { matches: true },
  ) as {
    openMobileSheet(region: string, returnFocus: FakeElement): void;
    closeMobileSheet(restoreFocus?: boolean): void;
    trapMobileSheetFocus(event: { key: string; shiftKey?: boolean; preventDefault(): void }): void;
    syncModalShellState(): void;
    handleMobileSheetBackdrop(): void;
    handleMobileSheetKeydown(event: {
      key: string;
      shiftKey?: boolean;
      preventDefault(): void;
    }): void;
    handleMobileSheetRoute(value: string): void;
    getMobileOpenRegion(): string | null;
    getRoute(): string;
  };
  api.syncModalShellState();
  return {
    api,
    ownerDocument,
    document,
    primary,
    context,
    inspector,
    workspace,
    secondary,
    backdrop,
    opener,
    primaryClose,
    contextClose,
    inspectorClose,
    get route() {
      return route || api.getRoute();
    },
  };
}

function regionToggleHarness(mode: "expanded" | "compact" | "focus") {
  const normalization = clientFunctions(
    "      function normalizeWorkspacePresentation(",
    "      function renderAsyncState(",
  );
  const toggles = clientFunctions(
    "      function regionUsesMobileSheet(",
    "      function openMobileSheet(",
  );
  const bindings = clientFunctions(
    '      for (const control of document.querySelectorAll("[data-collapse-region]"))',
    '      for (const control of document.querySelectorAll("[data-collapse-panel]"))',
  );
  const save = clientFunctions(
    "      function savePreferences()",
    "      function applyPreferences()",
  );
  const regions = ["primary-rail", "context-rail", "runtime-inspector"] as const;
  const collapsedByMode = {
    expanded: [],
    compact: ["context-rail", "runtime-inspector"],
    focus: [...regions],
  } satisfies Record<typeof mode, string[]>;
  const controls = new Map<string, FakeElement>();
  for (const region of regions) {
    const collapse = new FakeElement();
    collapse.dataset.collapseRegion = region;
    controls.set(`collapse:${region}`, collapse);
    const restore = new FakeElement();
    restore.dataset.restoreRegion = region;
    controls.set(`restore:${region}`, restore);
  }
  const targets = Object.fromEntries(
    regions.map((region) => [region, new FakeElement()]),
  ) as Record<(typeof regions)[number], FakeElement>;
  const persisted: string[] = [];
  const document = {
    activeElement: null,
    querySelectorAll(selector: string) {
      if (selector === "[data-collapse-region]") {
        return regions.map((region) => controls.get(`collapse:${region}`)!);
      }
      if (selector === "[data-restore-region]") {
        return regions.map((region) => controls.get(`restore:${region}`)!);
      }
      return [];
    },
  };
  const preferences = {
    mode,
    collapsedRegions: [...collapsedByMode[mode]],
  };
  const api = new Function(
    "document",
    "localStorage",
    "preferences",
    "targets",
    "primarySheetQuery",
    "secondarySheetQuery",
    `const PREFERENCE_STORAGE_KEY = "phoenix_control_ui_preferences_v1";
     const COLLAPSIBLE_REGIONS = ["primary-rail", "context-rail", "runtime-inspector"];
     let mobileOpenRegion = null;
     function openMobileSheet() {}
     function closeMobileSheet() {}
     function applyPreferences() {
       for (const region of COLLAPSIBLE_REGIONS) {
         targets[region].hidden = preferences.collapsedRegions.includes(region);
       }
     }
     function focusRegion(region, collapsing) {
       const target = targets[region];
       if (!collapsing && target) target.focus();
     }
     ${normalization}
     ${save}
     ${toggles}
     ${bindings}
     applyPreferences();
     return { toggleRegion, preferences };`,
  )(
    document,
    {
      setItem(key: string, value: string) {
        assert.equal(key, "phoenix_control_ui_preferences_v1");
        persisted.push(value);
      },
    },
    preferences,
    targets,
    { matches: false },
    { matches: false },
  ) as {
    toggleRegion(region: string): void;
    preferences: typeof preferences;
  };

  return {
    api,
    controls,
    targets,
    persisted,
  };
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

function clientFunctions(startMarker: string, endMarker: string): string {
  const client = renderDashboardClient();
  const start = client.indexOf(startMarker);
  const end = client.indexOf(endMarker, start);
  assert.notEqual(start, -1, `missing ${startMarker}`);
  assert.notEqual(end, -1, `missing ${endMarker}`);
  return client.slice(start, end);
}

const mainSession = {
  key: "agent:main:main",
  title: "Shared Main",
  parentKey: null,
  kind: "main",
  state: "idle",
  phase: null,
  model: { provider: "test", modelId: "test-model" },
  createdAt: 1,
  updatedAt: 2,
  lastSummary: null,
  lastError: null,
  lastCompactedAt: null,
  usedTokens: 123,
  costUsd: 0,
  costKnown: false,
  turns: 2,
  budgetTokens: null,
  usdBudget: null,
  maxTurns: null,
} as const;
const workerSession = {
  ...mainSession,
  key: "agent:main:subagent-build",
  title: "Build worker",
  parentKey: mainSession.key,
  kind: "worker",
  state: "running",
  phase: "awaiting-run",
  budgetTokens: 500,
};

function transcriptPage(text: string, nextBefore: string | null = null) {
  return {
    entries: [{ id: text, role: "assistant", source: "telegram", text }],
    nextBefore,
  };
}

class FakeSessionStream {
  static CLOSED = 2;
  readonly url: string;
  onerror: (() => void) | null = null;
  readyState = 1;
  closed = false;
  private listeners = new Map<string, (event: { data: string }) => void>();

  constructor(url: string) {
    this.url = url;
  }

  addEventListener(type: string, listener: (event: { data: string }) => void) {
    this.listeners.set(type, listener);
  }

  send(type: string, value: unknown) {
    this.listeners.get(type)?.({ data: JSON.stringify(value) });
  }

  close() {
    this.closed = true;
  }
}

function sessionsViewHarness() {
  const elements = new Map<string, FakeElement>();
  const streams: FakeSessionStream[] = [];
  const requests: string[] = [];
  const pendingTranscripts = new Map<string, Promise<void>>();
  const timers = new Set<() => void>();
  const document = {
    activeElement: null,
    createElement: () => new FakeElement(),
    getElementById(id: string) {
      if (!elements.has(id)) elements.set(id, new FakeElement());
      return elements.get(id)!;
    },
  };
  class EventSource extends FakeSessionStream {
    constructor(url: string) {
      super(url);
      streams.push(this);
    }
  }
  const response = { status: 200, transcriptStatus: 200, sessions: [mainSession, workerSession] };
  const apiFetch = async (path: string) => {
    requests.push(path);
    let payload: unknown;
    let status = response.status;
    if (path.endsWith("/capabilities")) {
      payload = {
        sessionsRead: true,
        transcriptRead: true,
        events: true,
        prompts: false,
        steer: false,
        cancel: false,
        compact: false,
        approvals: false,
      };
    } else if (path.endsWith("/sessions")) {
      payload = { sessions: response.sessions };
    } else {
      status = response.transcriptStatus;
      const request = new URL(path, "http://dashboard.test");
      const key = decodeURIComponent(request.pathname.split("/").at(-2) ?? "");
      await pendingTranscripts.get(key);
      payload = request.searchParams.has("before")
        ? transcriptPage("earlier output")
        : transcriptPage(key === mainSession.key ? "main output" : "worker output", "older+page");
    }
    return { status, ok: status === 200, json: async () => payload };
  };
  const renderAsyncState = (element: FakeElement, state: string, message: string) => {
    element.dataset.asyncState = state;
    element.textContent = message;
  };
  const setKv = (element: FakeElement, rows: string[][]) => {
    element.textContent = rows.map(([key, value]) => `${key} ${value}`).join("\n");
  };
  const createView = new Function(
    "document",
    "EventSource",
    "setTimeout",
    "clearTimeout",
    `${clientFunctions("      function createSessionsView(", "      const sessionsView =")};
     return createSessionsView;`,
  )(
    document,
    EventSource,
    (callback: () => void) => {
      timers.add(callback);
      return callback;
    },
    (callback: () => void) => timers.delete(callback),
  ) as (dependencies: {
    apiFetch: typeof apiFetch;
    renderAsyncState: typeof renderAsyncState;
    setKv: typeof setKv;
    withTokenQuery: (url: string) => string;
  }) => { setActive: (active: boolean) => Promise<void>; refresh: () => Promise<void> };
  return {
    view: createView({
      apiFetch,
      renderAsyncState,
      setKv,
      withTokenQuery: (url) => url + "&token=test",
    }),
    el: document.getElementById,
    streams,
    requests,
    response,
    holdTranscript(key: string) {
      const { promise, resolve } = Promise.withResolvers<void>();
      pendingTranscripts.set(key, promise);
      return resolve;
    },
    timers,
    async runRetry() {
      const next = timers.values().next().value;
      assert.ok(next, "no retry queued");
      timers.delete(next);
      next();
      await new Promise(setImmediate);
    },
  };
}

function elementText(element: FakeElement): string {
  return [element.textContent, ...element.children.map(elementText)].join(" ");
}

function relativeLuminance(hex: string): number {
  assert.match(hex, /^#[0-9a-f]{6}$/i);
  const channels = [1, 3, 5].map((offset) => {
    const value = Number.parseInt(hex.slice(offset, offset + 2), 16) / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * channels[0]! + 0.7152 * channels[1]! + 0.0722 * channels[2]!;
}

function contrastRatio(first: string, second: string): number {
  const luminance = [relativeLuminance(first), relativeLuminance(second)].toSorted((a, b) => b - a);
  return (luminance[0]! + 0.05) / (luminance[1]! + 0.05);
}

function themeToken(styles: string, theme: string, token: string): string {
  const themeStart = styles.indexOf(`.control-ui-shell[data-theme="${theme}"]`);
  const nextBlock = styles.indexOf("\n      }", themeStart);
  assert.notEqual(themeStart, -1, `missing ${theme} theme`);
  assert.notEqual(nextBlock, -1, `missing ${theme} theme terminator`);
  const match = new RegExp(`${token}:\\s*(#[0-9a-f]{6})`, "i").exec(
    styles.slice(themeStart, nextBlock),
  );
  assert.ok(match, `missing ${token} for ${theme}`);
  return match[1]!;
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

  it("serves inline client script that parses", () => {
    const html = renderDashboardHtml();
    const start = html.indexOf("<script>") + "<script>".length;
    const end = html.indexOf("</script>", start);
    assert.notEqual(end, -1, "missing inline script terminator");
    assert.doesNotThrow(() => new Function(html.slice(start, end)));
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

  it("uses AA-contrast foregrounds for normal-size primary button text", () => {
    const styles = renderDashboardStyles();
    assert.match(styles, /button\.primary\s*\{[\s\S]*?color:\s*var\(--accent-ink\)/);
    assert.match(styles, /button\s*\{[\s\S]*?font-size:\s*0\.88rem/);
    for (const theme of ["ember", "bone", "graphite"]) {
      const background = themeToken(styles, theme, "--blue");
      const foreground = themeToken(styles, theme, "--accent-ink");
      assert.ok(
        contrastRatio(background, foreground) >= 4.5,
        `${theme} primary button contrast is below 4.5:1`,
      );
    }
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
    const harness = modalBehaviorHarness();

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
    const harness = modalBehaviorHarness();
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

  it("provides one shared accessible async-state renderer", () => {
    const client = renderDashboardClient();
    assert.match(client, /function renderAsyncState\(target, state, safeMessage\)/);
    assert.match(client, /target\.dataset\.asyncState = state/);
    assert.match(client, /target\.textContent = safeMessage/);
    assert.match(client, /setAttribute\(\s*"role",\s*state === "error"/);
    assert.match(client, /aria-live/);
  });

  it("renders connection, authentication, and mutation feedback outside route views", () => {
    const shell = renderDashboardShell();
    const routeStart = shell.indexOf('id="route-overview"');
    assert.notEqual(routeStart, -1);
    const globalShell = shell.slice(0, routeStart);
    for (const id of ["sse-text", "action-status", "auth-banner"]) {
      assert.match(globalShell, new RegExp(`id="${id}"`));
    }
    assert.equal((shell.match(/id="sse-text"/g) ?? []).length, 1);
    assert.equal((shell.match(/id="auth-banner"/g) ?? []).length, 1);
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

  it("appends live log lines without deduplicating repeated events", () => {
    const functions = clientFunctions(
      "      function appendLiveLogLine(",
      "      function parseLogEvent(",
    );
    const append = new Function(`${functions}; return appendLiveLogLine;`)() as (
      current: string[],
      line: string,
    ) => string[];

    assert.deepEqual(append(["boot", "ready"], "watching"), ["boot", "ready", "watching"]);
    assert.deepEqual(append(["same"], "same"), ["same", "same"]);
    const bounded = append(
      Array.from({ length: 200 }, (_, index) => `old-${index}`),
      "new",
    );
    assert.equal(bounded.length, 200);
    assert.equal(bounded[0], "old-1");
    assert.equal(bounded.at(-1), "new");
  });

  it("deduplicates only reconnect overlap and appends non-overlapping snapshots", () => {
    const functions = clientFunctions(
      "      function mergeReconnectLogLines(",
      "      function appendLiveLogLine(",
    );
    const merge = new Function(`${functions}; return mergeReconnectLogLines;`)() as (
      current: string[],
      incoming: string[],
    ) => string[];

    assert.deepEqual(merge(["boot", "ready"], ["ready", "watching"]), [
      "boot",
      "ready",
      "watching",
    ]);
    assert.deepEqual(merge(["boot", "live"], ["snapshot", "latest"]), [
      "boot",
      "live",
      "snapshot",
      "latest",
    ]);
    assert.deepEqual(merge(["same", "same"], ["same", "same", "next"]), ["same", "same", "next"]);
    const bounded = merge(
      Array.from({ length: 200 }, (_, index) => `old-${index}`),
      ["old-199", "new"],
    );
    assert.equal(bounded.length, 200);
    assert.equal(bounded[0], "old-1");
    assert.equal(bounded.at(-1), "new");
  });

  it("ignores malformed SSE log frames without changing the connection state", () => {
    const functions = clientFunctions(
      "      function appendLiveLogLine(",
      "      function renderSnapshot(",
    );
    const state = {
      logLines: ["existing"],
      sseDotClass: "dot ok",
      sseText: "SSE live",
      asyncState: "ready",
      renders: 0,
    };
    const handle = new Function(
      "state",
      `let logLines = state.logLines;
       function renderLogs() { state.renders += 1; }
       ${functions}
       return function handle(data) {
         handleLiveLogEvent(data);
         state.logLines = logLines;
         return logLines;
       };`,
    )(state) as (data: string) => string[];

    assert.deepEqual(handle("{not-json"), ["existing"]);
    assert.deepEqual(handle('{"line":42}'), ["existing"]);
    assert.deepEqual(handle("null"), ["existing"]);
    assert.equal(state.sseDotClass, "dot ok");
    assert.equal(state.sseText, "SSE live");
    assert.equal(state.asyncState, "ready");
    assert.equal(state.renders, 0);
    assert.deepEqual(handle('{"line":"ready","ts":123}'), ["existing", "ready"]);
    assert.deepEqual(handle('{"line":"ready","ts":124}'), ["existing", "ready", "ready"]);
    assert.equal(state.renders, 2);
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

  it("renders safe mutation outcomes into the global action status", async () => {
    const functions = clientFunctions(
      "      function safeServerDetail(",
      "      async function renderResponseFailure(",
    );
    const responseState = new Function(
      "renderAsyncState",
      `${functions};
       return renderMutationResponse;`,
    )((target: FakeElement, state: string, message: string) => {
      target.dataset.asyncState = state;
      target.textContent = message;
    }) as (
      target: FakeElement,
      action: string,
      response: {
        ok: boolean;
        status: number;
        json(): Promise<unknown>;
      },
    ) => Promise<void>;
    const target = new FakeElement();

    await responseState(target, "Swap", {
      ok: true,
      status: 202,
      json: async () => ({ ok: true }),
    });
    assert.equal(target.dataset.asyncState, "ready");
    assert.match(target.textContent, /Swap accepted/);

    await responseState(target, "Backup", {
      ok: false,
      status: 400,
      json: async () => ({ error: "Cannot back up OPENCODE_API_KEY=supersecretvalue" }),
    });
    assert.equal(target.dataset.asyncState, "error");
    assert.match(target.textContent, /Backup failed/);
    assert.match(target.textContent, /Cannot back up/);
    assert.doesNotMatch(target.textContent, /supersecretvalue/);
  });

  it("routes OpenCode CLI outcomes through local and global feedback", async () => {
    const helperFunctions = clientFunctions(
      "      function renderMutationFeedback(",
      "      async function responsePayload(",
    );
    const resultFunctions = clientFunctions(
      "      async function renderOpenCodeCliResult(",
      "      async function loadBehaviorConfig(",
    );
    const evaluate = new Function(
      "els",
      "renderAsyncState",
      "safeServerDetail",
      "responsePayload",
      `${helperFunctions}
       ${resultFunctions}
       return renderOpenCodeCliResult;`,
    );
    const local = new FakeElement();
    const global = new FakeElement();
    const render = evaluate(
      { ocFeedback: local, actionStatus: global },
      (target: FakeElement, state: string, message: string) => {
        target.dataset.asyncState = state;
        target.textContent = message;
      },
      (payload: unknown, fallback: string) => {
        if (payload && typeof payload === "object" && "error" in payload) {
          return String(payload.error);
        }
        return fallback;
      },
      async (res: { json(): Promise<unknown> }) => res.json().catch(() => ({})),
    ) as (res: { ok: boolean; status: number; json(): Promise<unknown> }) => Promise<void>;

    await render({
      ok: true,
      status: 202,
      json: async () => ({ started: true }),
    });
    assert.equal(local.dataset.asyncState, "ready");
    assert.equal(global.dataset.asyncState, "ready");
    assert.match(global.textContent, /OpenCode CLI/);

    await render({
      ok: true,
      status: 200,
      json: async () => ({ started: "yes" }),
    });
    assert.equal(local.dataset.asyncState, "error");
    assert.equal(global.dataset.asyncState, "error");
    assert.match(global.textContent, /did not start/);

    await render({
      ok: false,
      status: 500,
      json: async () => ({ error: "launch failed" }),
    });
    assert.equal(local.dataset.asyncState, "error");
    assert.equal(global.dataset.asyncState, "error");
    assert.match(global.textContent, /launch failed/);
  });

  it("routes invalid local config JSON through local and global feedback", () => {
    const helperFunctions = clientFunctions(
      "      function renderMutationFeedback(",
      "      async function responsePayload(",
    );
    const parseFunctions = clientFunctions(
      "      function parseRuntimeConfigEditor(",
      "      document.getElementById",
    );
    const local = new FakeElement();
    const global = new FakeElement();
    const parse = new Function(
      "els",
      "renderAsyncState",
      `${helperFunctions}
       ${parseFunctions}
       return parseRuntimeConfigEditor;`,
    )(
      { cfgFeedback: local, actionStatus: global },
      (target: FakeElement, state: string, message: string) => {
        target.dataset.asyncState = state;
        target.textContent = message;
      },
    ) as (value: string) => unknown;

    assert.equal(parse("{not-json"), null);
    assert.equal(local.dataset.asyncState, "error");
    assert.equal(global.dataset.asyncState, "error");
    assert.match(local.textContent, /Invalid JSON/);
    assert.equal(global.textContent, local.textContent);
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

  it("provides the Chat workspace and keeps Automations unavailable", () => {
    const html = renderDashboardHtml();
    const chat = routeHtml(html, "chat");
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
    const automations = routeHtml(html, "automations");
    assert.match(automations, /disabled/);
    assert.match(automations, /agent control adapter unavailable/);
    const sessions = routeHtml(html, "sessions");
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
      assert.match(sessions, new RegExp(`disabled[^>]*>${action}</button>`));
    }
  });

  it("searches session metadata and reads a bounded transcript window and live state", async () => {
    const { view, el, streams, requests } = sessionsViewHarness();
    await view.setActive(true);
    assert.match(elementText(el("sessions-list")), /Shared Main .*Build worker/);
    assert.match(elementText(el("session-transcript")), /Telegram .*main output/);

    el("sessions-search").value = "build";
    el("sessions-search").dispatch("input");
    assert.doesNotMatch(elementText(el("sessions-list")), /Shared Main/);
    el("sessions-list").children[0]!.children[0]!.click();
    await new Promise(setImmediate);
    assert.match(el("session-details").textContent, /Parent Shared Main/);
    assert.match(el("session-details").textContent, /Phase Awaiting run/);
    assert.match(el("session-usage").textContent, /123.*500/);
    assert.match(elementText(el("session-transcript")), /worker output/);
    assert.ok(streams[0]?.closed);
    assert.match(streams.at(-1)!.url, /session=agent%3Amain%3Asubagent-build&token=test/);

    el("session-transcript-older").click();
    await new Promise(setImmediate);
    assert.ok(requests.at(-1)?.includes("limit=50&before=older%2Bpage"));
    assert.match(elementText(el("session-transcript")), /earlier output/);
    assert.doesNotMatch(elementText(el("session-transcript")), /worker output/);

    streams.at(-1)!.send("session", {
      key: workerSession.key,
      live: {
        status: "retrying",
        attempt: 2,
        text: "partial reply",
        error: "Retry scheduled",
        tools: [
          { name: "test tool", status: "running", droppedLines: 5, output: "partial output" },
        ],
      },
    });
    streams.at(-1)!.send("transcript", transcriptPage("newest output"));
    assert.match(elementText(el("session-live")), /Retrying.*test tool/);
    assert.match(elementText(el("session-live")), /Retry scheduled.*5 earlier lines omitted/);
    assert.doesNotMatch(elementText(el("session-live")), /partial reply|partial output/);
    assert.match(elementText(el("session-transcript")), /earlier output/);

    el("session-transcript-newer").click();
    await new Promise(setImmediate);
    assert.match(elementText(el("session-transcript")), /newest output/);
  });

  it("retains the last valid session data on disconnect and invalid live frames", async () => {
    const { view, el, streams, response } = sessionsViewHarness();
    await view.setActive(true);
    const es = streams.at(-1)!;
    es.onerror?.();
    assert.match(el("session-connection").textContent, /reconnecting/i);
    es.send("snapshot", { sessions: [{ key: mainSession.key, title: 42 }] });
    es.send("transcript", { entries: [{ id: "invalid" }] });
    assert.match(elementText(el("sessions-list")), /Shared Main/);
    assert.match(elementText(el("session-transcript")), /main output/);
    assert.match(el("session-connection").textContent, /reconnecting/i);

    es.send("snapshot", { sessions: [{ ...mainSession, title: "Current Main" }] });
    es.send("transcript", transcriptPage("recovered output"));
    assert.match(elementText(el("sessions-list")), /Current Main/);
    assert.match(elementText(el("session-transcript")), /recovered output/);

    response.status = 503;
    await view.refresh();
    assert.match(el("sessions-status").textContent, /unavailable/i);
    assert.match(elementText(el("sessions-list")), /Current Main/);
    assert.match(elementText(el("session-transcript")), /recovered output/);
    await view.setActive(false);
    assert.ok(es.closed);
  });

  it("retries unavailable and closed streams and cancels retries when leaving Sessions", async () => {
    const { view, el, streams, response, runRetry, timers } = sessionsViewHarness();
    response.status = 503;
    await view.setActive(true);
    assert.match(el("sessions-status").textContent, /unavailable/i);
    assert.equal(streams.length, 0);

    response.status = 200;
    await runRetry();
    const first = streams.at(-1)!;
    assert.match(elementText(el("session-transcript")), /main output/);

    first.readyState = FakeSessionStream.CLOSED;
    first.onerror?.();
    assert.ok(first.closed);
    assert.match(el("session-connection").textContent, /reconnecting/i);
    assert.match(elementText(el("session-transcript")), /main output/);

    await runRetry();
    const current = streams.at(-1)!;
    assert.notEqual(current, first);
    current.send("snapshot", { sessions: [mainSession] });
    assert.equal(el("session-connection").textContent, "Live");

    current.readyState = FakeSessionStream.CLOSED;
    current.onerror?.();
    await view.setActive(false);
    assert.equal(timers.size, 0);
  });

  it("ignores late transcript and live responses from a previous selection", async () => {
    const { view, el, streams, holdTranscript } = sessionsViewHarness();
    const releaseMain = holdTranscript(mainSession.key);
    const initial = view.setActive(true);
    await new Promise(setImmediate);
    const first = streams.at(-1)!;
    el("sessions-list").children[1]!.children[0]!.click();
    await new Promise(setImmediate);
    releaseMain();
    await initial;
    first.send("transcript", transcriptPage("stale live output"));
    assert.ok(first.closed);
    assert.match(el("session-title").textContent, /Build worker/);
    assert.match(elementText(el("session-transcript")), /worker output/);
    assert.doesNotMatch(elementText(el("session-transcript")), /main output|stale live output/);
    await view.setActive(false);
  });

  it("gives session authorization and empty states their own feedback", async () => {
    const { view, el, response, timers } = sessionsViewHarness();
    response.status = 401;
    await view.setActive(true);
    assert.equal(el("sessions-status").dataset.asyncState, "unauthorized");
    assert.equal(timers.size, 0);

    response.status = 200;
    response.sessions = [];
    await view.refresh();
    assert.match(el("sessions-filter-status").textContent, /No sessions recorded/);
    assert.equal(el("sessions-list").children.length, 0);
    await view.setActive(false);
  });

  it("gates chat controls on capabilities and sends durable prompts", () => {
    const client = renderDashboardClient();
    const chat = clientFunctions("function createChatView(", "const chatView =");
    assert.match(chat, /"agent:main:main"/);
    assert.match(chat, /"Shared Main"/);
    assert.match(chat, /flags\.prompts/);
    assert.match(chat, /flags\.steer/);
    assert.match(chat, /flags\.cancel/);
    assert.match(chat, /flags\.compact/);
    assert.match(chat, /flags\.approvals/);
    assert.match(chat, /baseUrl \+ "\/sessions", \{/);
    assert.match(chat, /\/prompt/);
    assert.match(chat, /\/actions\/steer/);
    assert.match(chat, /\/actions\/abort/);
    assert.match(chat, /\/actions\/compact/);
    assert.match(chat, /\/approvals\//);
    assert.match(chat, /mode: mode === "steer" \? "steer" : "followUp"/);
    assert.match(chat, /event\.shiftKey/);
    assert.match(chat, /enterSends/);
    assert.match(chat, /preserveDrafts/);
    assert.match(chat, /expandToolOutput/);
    assert.match(chat, /showToolActivity/);
    assert.match(chat, /DRAFT_STORAGE_KEY/);
    assert.match(chat, /new EventSource\(url\)/);
    assert.match(chat, /requestId/);
    assert.match(client, /chatView\.setActive\(route === "chat"\)/);
  });

  it("defaults the chat workspace to Shared Main and reasoning off", () => {
    const client = renderDashboardClient();
    assert.match(client, /showReasoning: false/);
    const chat = clientFunctions("function createChatView(", "const chatView =");
    assert.match(chat, /const MAIN_KEY = "agent:main:main"/);
    assert.match(chat, /session\.key === MAIN_KEY \? "Shared Main"/);
  });

  it("persists normalized chat presentation defaults", () => {
    const client = renderDashboardClient();
    assert.match(client, /chatDefaults/);
    assert.match(client, /streamReplies: true/);
    assert.match(client, /showToolActivity: true/);
    assert.match(client, /showReasoning: false/);
    assert.match(client, /function applyChatDefaults\(/);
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

  it("persists only coherent workspace mode and region combinations", () => {
    const functions = clientFunctions(
      "      function normalizeWorkspacePresentation(",
      "      function renderAsyncState(",
    );
    const normalize = new Function(
      `const COLLAPSIBLE_REGIONS = ["primary-rail", "context-rail", "runtime-inspector"];
       ${functions};
       return normalizeWorkspacePresentation;`,
    )() as (regions: string[]) => { mode: string; collapsedRegions: string[] };
    const regions = ["primary-rail", "context-rail", "runtime-inspector"];
    const expectedSets = new Map([
      ["expanded", []],
      ["compact", ["context-rail", "runtime-inspector"]],
      ["focus", regions],
    ]);

    for (let mask = 0; mask < 8; mask += 1) {
      const requested = regions.filter((_region, index) => (mask & (1 << index)) !== 0);
      const normalized = normalize(requested);
      assert.deepEqual(
        normalized.collapsedRegions,
        expectedSets.get(normalized.mode),
        `contradictory mode for ${requested.join(",") || "no regions"}: ${normalized.mode}`,
      );
    }
    assert.deepEqual(normalize([]), { mode: "expanded", collapsedRegions: [] });
    assert.deepEqual(normalize(["context-rail", "runtime-inspector"]), {
      mode: "compact",
      collapsedRegions: ["context-rail", "runtime-inspector"],
    });
    assert.deepEqual(normalize(["context-rail"]), {
      mode: "compact",
      collapsedRegions: ["context-rail", "runtime-inspector"],
    });
    assert.deepEqual(normalize(["runtime-inspector"]), {
      mode: "compact",
      collapsedRegions: ["context-rail", "runtime-inspector"],
    });
    assert.deepEqual(normalize(["primary-rail"]), {
      mode: "expanded",
      collapsedRegions: [],
    });
    assert.deepEqual(normalize(regions), { mode: "focus", collapsedRegions: regions });
  });

  it("makes restore buttons switch Compact and Focus to Expanded persistently", () => {
    for (const initial of ["compact", "focus"] as const) {
      for (const region of ["context-rail", "runtime-inspector"] as const) {
        const harness = regionToggleHarness(initial);

        harness.controls.get(`restore:${region}`)!.click();

        assert.equal(harness.api.preferences.mode, "expanded");
        assert.deepEqual(harness.api.preferences.collapsedRegions, []);
        assert.equal(harness.targets["primary-rail"].hidden, false);
        assert.equal(harness.targets["context-rail"].hidden, false);
        assert.equal(harness.targets["runtime-inspector"].hidden, false);
        assert.deepEqual(JSON.parse(harness.persisted.at(-1)!), harness.api.preferences);
      }
    }

    for (const region of ["primary-rail", "context-rail", "runtime-inspector"] as const) {
      const harness = regionToggleHarness("focus");

      harness.controls.get(`restore:${region}`)!.click();

      assert.equal(harness.api.preferences.mode, "expanded");
      assert.deepEqual(harness.api.preferences.collapsedRegions, []);
    }
  });

  it("keeps direct collapse derivation for open regions canonical", () => {
    const harness = regionToggleHarness("expanded");

    harness.controls.get("collapse:context-rail")!.click();

    assert.equal(harness.api.preferences.mode, "compact");
    assert.deepEqual(harness.api.preferences.collapsedRegions, [
      "context-rail",
      "runtime-inspector",
    ]);
    assert.equal(harness.targets["primary-rail"].hidden, false);
    assert.equal(harness.targets["context-rail"].hidden, true);
    assert.equal(harness.targets["runtime-inspector"].hidden, true);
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

  it("composes the split renderer sections into one document", () => {
    const html = renderDashboardHtml();
    assert.equal(html.match(/<!doctype html>/g)?.length, 1);
    assert.ok(html.includes(renderDashboardShell()));
    assert.ok(html.includes(renderDashboardStyles()));
    assert.ok(html.includes(renderDashboardClient()));
  });
});
