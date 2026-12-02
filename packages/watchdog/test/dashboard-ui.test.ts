import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { renderDashboardClient } from "../src/dashboard-ui-client.ts";
import { createControlUiKit } from "../src/dashboard-ui-client-kit.ts";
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
  clientHeight = 0;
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

  removeChild(child: FakeElement): void {
    this.children = this.children.filter((candidate) => candidate !== child);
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

  returnValue = "";
  showModal(): void {
    this.attributes.open = "";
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

  dispatch(type: string, event?: unknown): void {
    for (const listener of this.listeners.get(type) ?? [])
      (listener as (value: unknown) => void)(event);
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
  // #120: `collapsedRegions` is the source of truth and `mode` is derived from it.
  const normalization = clientFunctions(
    "      function normalizedStrings(",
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
     const WORKSPACE_MODES = ["expanded", "compact", "focus"];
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
  "contextKv",
  "inspectorKv",
  "inspectorCrash",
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
  handleLiveLogEvent: (data: string) => boolean;
  setSelection: (value: FakeSelection | null) => void;
  els: Record<RuntimeElementName, FakeElement>;
} {
  const client = renderDashboardClient();
  const logStart = client.indexOf("      let logLines = [];");
  const logEnd = client.indexOf("      if (els.logsFilter) {", logStart);
  const start = client.indexOf("      function setKv(");
  const end = client.indexOf("      async function bootstrap() {", start);
  assert.notEqual(logStart, -1);
  assert.notEqual(logEnd, -1);
  assert.notEqual(start, -1);
  assert.notEqual(end, -1);
  const functions = client.slice(logStart, logEnd) + client.slice(start, end);
  const els = Object.fromEntries(
    runtimeElementNames.map((name) => [name, new FakeElement()]),
  ) as Record<RuntimeElementName, FakeElement>;
  const renderAsyncState = (target: FakeElement, state: string, safeMessage: string) => {
    target.dataset.asyncState = state;
    target.textContent = safeMessage;
  };
  let selection: FakeSelection | null = null;
  const documentStub = {
    createElement: () => new FakeElement(),
    getSelection: () => selection,
  };
  const evaluate = new Function(
    "els",
    "document",
    "renderAsyncState",
    `${functions}
     return { renderSnapshot, renderLiveSnapshot, handleLiveLogEvent, getLogLines: () => logLines };`,
  );
  return {
    ...(evaluate(els, documentStub, renderAsyncState) as {
      renderSnapshot: (snapshot: unknown) => void;
      renderLiveSnapshot: (snapshot: unknown) => void;
      handleLiveLogEvent: (data: string) => boolean;
      getLogLines: () => string[];
    }),
    els,
    setSelection(value: FakeSelection | null) {
      selection = value;
    },
  };
}

/** Enough of the Selection API for the log viewer's "do not delete the selection" guard. */
type FakeRange = {
  startContainer: FakeElement;
  endContainer: FakeElement;
  /** Browsers implement `Range#intersectsNode`; this models it with an explicit covered set. */
  intersectsNode?: (node: FakeElement) => boolean;
};

type FakeSelection = {
  isCollapsed: boolean;
  rangeCount: number;
  getRangeAt: (index: number) => FakeRange | null;
};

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
    lastCrashLog: null as string | null,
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
  const opened: string[] = [];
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
    ui: ReturnType<typeof createControlUiKit>;
    apiFetch: typeof apiFetch;
    renderAsyncState: typeof renderAsyncState;
    setKv: typeof setKv;
    withTokenQuery: (url: string) => string;
    onOpenInChat: (key: string) => void;
  }) => { setActive: (active: boolean) => Promise<void>; refresh: () => Promise<void> };
  return {
    view: createView({
      ui: createControlUiKit({ document }),
      apiFetch,
      renderAsyncState,
      setKv,
      withTokenQuery: (url: string) => url + "&token=test",
      onOpenInChat: (key: string) => opened.push(key),
    }),
    opened,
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
    /** Runs every queued timer (search debounce, retries) in insertion order. */
    runTimers() {
      const pending = [...timers];
      timers.clear();
      for (const callback of pending) callback();
    },
    async runRetry() {
      const next = timers.values().next().value;
      assert.ok(next, "no retry queued");
      timers.delete(next);
      next();
      await new Promise(setImmediate);
    },
  };
}

function chatViewHarness() {
  const elements = new Map<string, FakeElement>();
  const document = {
    activeElement: null,
    createElement: () => new FakeElement(),
    getElementById(id: string) {
      if (!elements.has(id)) elements.set(id, new FakeElement());
      return elements.get(id)!;
    },
  };
  const store = new Map<string, string>();
  const requests: Array<{ path: string; init?: { method?: string; body?: string } }> = [];
  const timers = new Set<() => void>();
  const state: {
    entries: Array<Record<string, unknown>>;
    sessions: Array<Record<string, unknown>>;
    status: number;
  } = {
    entries: [{ id: "entry-1", role: "assistant", source: "browser", text: "hello" }],
    sessions: [
      { key: "agent:main:main", title: "Shared Main", kind: "main", state: "idle" },
      { key: "agent:main:chat-1", title: "Side chat", kind: "chat", state: "idle" },
    ],
    status: 200,
  };
  class FakeChatStream {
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
  const streams: FakeChatStream[] = [];
  class EventSource extends FakeChatStream {
    constructor(url: string) {
      super(url);
      streams.push(this);
    }
  }
  const apiFetch = async (path: string, init?: { method?: string; body?: string }) => {
    requests.push({ path, init });
    if (state.status !== 200) {
      return { status: state.status, ok: false, json: async () => ({}) };
    }
    if (path.endsWith("/capabilities")) {
      return {
        status: 200,
        ok: true,
        json: async () => ({
          prompts: true,
          steer: true,
          cancel: true,
          compact: true,
          approvals: true,
          events: true,
        }),
      };
    }
    if (path.endsWith("/sessions")) {
      if (init?.method === "POST") {
        return {
          status: 201,
          ok: true,
          json: async () => ({
            key: "agent:main:chat-new",
            title: "new",
            kind: "chat",
            state: "idle",
          }),
        };
      }
      return { status: 200, ok: true, json: async () => ({ sessions: state.sessions }) };
    }
    if (path.includes("/transcript")) {
      return {
        status: 200,
        ok: true,
        json: async () => ({ entries: state.entries, nextBefore: null }),
      };
    }
    return { status: 200, ok: true, json: async () => ({}) };
  };
  const renderAsyncState = (element: FakeElement, nextState: string, message: string) => {
    element.dataset.asyncState = nextState;
    element.textContent = message;
  };
  const defaults = {
    showToolActivity: true,
    expandToolOutput: false,
    preserveDrafts: true,
    enterSends: true,
    defaultLanding: "overview",
    defaultChatScope: "shared-main",
  };
  const createView = new Function(
    "document",
    "EventSource",
    "localStorage",
    "setTimeout",
    "clearTimeout",
    "crypto",
    `${clientFunctions("      function createChatView(", "      function createSessionsView(")};
     return createChatView;`,
  )(
    document,
    EventSource,
    {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => void store.set(key, value),
    },
    (callback: () => void) => {
      timers.add(callback);
      return callback;
    },
    (callback: () => void) => timers.delete(callback),
    undefined,
  ) as (dependencies: {
    ui: ReturnType<typeof createControlUiKit>;
    apiFetch: typeof apiFetch;
    withTokenQuery: (url: string) => string;
    renderAsyncState: typeof renderAsyncState;
    presets: () => Record<string, unknown>;
  }) => {
    setActive: (active: boolean) => Promise<void>;
    refresh: () => Promise<void>;
    select: (sessionKey: string) => Promise<void>;
  };
  const view = createView({
    ui: createControlUiKit({ document }),
    apiFetch,
    withTokenQuery: (url: string) => url,
    renderAsyncState,
    presets: () => defaults,
  });
  return {
    view,
    el: document.getElementById,
    requests,
    streams,
    drafts(drafts: Record<string, { text: string; requestId: string }>) {
      store.set("phoenix_control_ui_chat_drafts_v1", JSON.stringify(drafts));
    },
    setEntries(entries: Array<Record<string, unknown>>) {
      state.entries = entries;
    },
    emitLive(live: unknown) {
      streams.at(-1)!.send("session", { key: "agent:main:main", live });
    },
    async settle() {
      for (let index = 0; index < 5; index += 1) await new Promise(setImmediate);
    },
  };
}

function bootstrapFailureHarness() {
  const names = ["sseText", "usage", "backups", "audit", "cfgFeedback", "ocStatus"] as const;
  const els = Object.fromEntries(names.map((name) => [name, new FakeElement()])) as Record<
    (typeof names)[number],
    FakeElement
  >;
  const assertive: string[] = [];
  const polite: string[] = [];
  const renderAsyncState = (
    target: FakeElement,
    state: string,
    message: string,
    options: { quiet?: boolean } = {},
  ) => {
    const isAssertive = !options.quiet && (state === "error" || state === "unauthorized");
    target.setAttribute("role", isAssertive ? "alert" : "status");
    target.setAttribute("aria-live", isAssertive ? "assertive" : "polite");
    (isAssertive ? assertive : polite).push(message);
  };
  const block = clientFunctions(
    "      async function renderBootstrapFailure(",
    "      function setKv(",
  );
  const fail = new Function(
    "els",
    "renderAsyncState",
    "renderResponseFailure",
    `${block}; return renderBootstrapFailure;`,
  )(
    els,
    renderAsyncState,
    async (target: FakeElement, res: { status: number }, message: string, options = {}) =>
      renderAsyncState(target, res.status === 401 ? "unauthorized" : "error", message, options),
  ) as (res?: { status: number }) => Promise<void>;
  return { fail: () => fail(), assertive, polite };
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

// `shifted(k)` is a full 200-line window whose first line is `line-k`, so a one-line shift prunes.
const shifted = (k: number): string[] =>
  Array.from({ length: 200 }, (_, index) => `line-${index + k}`);

describe("Control UI Shell Contract", () => {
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
    assert.match(client, /function renderAsyncState\(target, state, safeMessage, options = \{\}\)/);
    assert.match(client, /target\.dataset\.asyncState = state/);
    assert.match(client, /target\.textContent = safeMessage/);
    assert.match(client, /setAttribute\("role", assertive \? "alert" : "status"\)/);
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

  it("appends log lines as nodes and prunes the oldest instead of rewriting the view (#118)", () => {
    const client = snapshotRuntimeClient();
    client.els.autoscroll.checked = true;
    client.els.logsView.scrollHeight = 400;
    client.els.logsView.scrollTop = 360;
    client.els.logsView.clientHeight = 40;

    client.renderSnapshot(validSnapshot());
    assert.deepEqual(
      client.els.logsView.children.map((child) => child.textContent),
      ["started"],
    );
    const original = client.els.logsView.children[0];

    // The same snapshot again must not touch the DOM at all.
    client.renderSnapshot(validSnapshot());
    assert.equal(client.els.logsView.children.length, 1);
    assert.equal(client.els.logsView.children[0], original, "unchanged render kept the node");

    client.renderSnapshot({ ...validSnapshot(), recentLogs: ["started", "watching"] });
    assert.deepEqual(
      client.els.logsView.children.map((child) => child.textContent),
      ["started", "watching"],
    );
    assert.equal(
      client.els.logsView.children[0],
      original,
      "the old node was reused, not replaced",
    );
    assert.equal(
      client.els.logsView.scrollTop,
      client.els.logsView.scrollHeight,
      "the reader was at the bottom, so autoscroll follows",
    );

    // A full 200-line window, then the same window shifted by one: one node appended, the oldest
    // pruned, and the surviving nodes keep their identity (a textContent rewrite replaced all of them).
    const window = Array.from({ length: 200 }, (_, index) => `line-${index}`);
    const pruned = snapshotRuntimeClient();
    pruned.els.autoscroll.checked = false;
    pruned.renderSnapshot({ ...validSnapshot(), recentLogs: window });
    assert.equal(pruned.els.logsView.children.length, 200);
    const survivor = pruned.els.logsView.children[1];
    pruned.renderSnapshot({
      ...validSnapshot(),
      recentLogs: [...window.slice(1), "line-200"],
    });
    assert.equal(pruned.els.logsView.children.length, 200, "the view stays bounded");
    assert.equal(pruned.els.logsView.children[0], survivor, "surviving nodes were reused");
    assert.equal(pruned.els.logsView.children.at(-1)?.textContent, "line-200");
  });

  it("keeps pruning nodes the reader's selection does not cover (#118, #139 review)", () => {
    const client = snapshotRuntimeClient();
    client.els.autoscroll.checked = false;
    // `shifted(k)` is a full 200-line window whose first line is `line-k`, so every update below
    // really prunes: `planLogAppend` for a one-line shift is `{ drop: 1 }`.

    client.renderSnapshot({ ...validSnapshot(), recentLogs: shifted(0) });
    assert.equal(client.els.logsView.children.length, 200);

    // A selection in the middle of the panel. The update below really does prune (a 200-line window
    // shifted by one has `drop: 1`), and the selected nodes are not the oldest one — so pruning must
    // continue. The guard this replaces asked "is the range anywhere in the panel?" and dropped
    // nothing, which grew the DOM by one node per frame for as long as the selection was held.
    const anchor = client.els.logsView.children[5] as FakeElement;
    const covered = new Set(client.els.logsView.children.slice(5, 10));
    client.setSelection({
      isCollapsed: false,
      rangeCount: 1,
      getRangeAt: () => ({
        startContainer: anchor,
        endContainer: client.els.logsView.children[9] as FakeElement,
        intersectsNode: (node) => covered.has(node),
      }),
    });
    client.renderSnapshot({ ...validSnapshot(), recentLogs: shifted(1) });
    assert.equal(client.els.logsView.children.length, 200, "pruning continued past the selection");
    assert.equal(client.els.logsView.children[0]?.textContent, "line-1", "the oldest node went");
    assert.ok(client.els.logsView.children.includes(anchor), "the selected node survived");

    // Now the selection covers the oldest node: this update must not remove anything, because
    // removing it collapses the copy in progress. This is the assertion that makes the guard
    // load-bearing — without it the node count stays at 200 instead of 201.
    const oldest = client.els.logsView.children[0] as FakeElement;
    client.setSelection({
      isCollapsed: false,
      rangeCount: 1,
      getRangeAt: () => ({
        startContainer: oldest,
        endContainer: client.els.logsView.children[3] as FakeElement,
        intersectsNode: (node) => node === oldest,
      }),
    });
    client.renderSnapshot({ ...validSnapshot(), recentLogs: shifted(2) });
    assert.equal(client.els.logsView.children.length, 201, "a copy in progress keeps its node");
    assert.equal(client.els.logsView.children[0], oldest, "the anchored node was not replaced");

    // Once the selection is cleared, the next update prunes back to the cap (and the deferred node
    // goes with it).
    client.setSelection(null);
    client.renderSnapshot({ ...validSnapshot(), recentLogs: shifted(3) });
    assert.equal(client.els.logsView.children.length, 200, "the deferred prune caught up");
    assert.equal(client.els.logsView.children[0]?.textContent, "line-3");

    // The fallback path for engines without `Range#intersectsNode` keeps the same behaviour.
    const fallbackAnchor = client.els.logsView.children[0] as FakeElement;
    client.setSelection({
      isCollapsed: false,
      rangeCount: 1,
      getRangeAt: () => ({
        startContainer: fallbackAnchor,
        endContainer: client.els.logsView.children[2] as FakeElement,
      }),
    });
    client.renderSnapshot({ ...validSnapshot(), recentLogs: shifted(4) });
    assert.equal(client.els.logsView.children.length, 201);
    assert.equal(client.els.logsView.children[0], fallbackAnchor);
  });

  it("batches live log events into one frame instead of one render per line (#118)", async () => {
    const client = snapshotRuntimeClient();
    client.els.autoscroll.checked = false;
    assert.equal(client.handleLiveLogEvent('{"line":"one","ts":1}'), true);
    assert.equal(client.handleLiveLogEvent('{"line":"two","ts":2}'), true);
    assert.equal(client.els.logsView.children.length, 0, "nothing renders synchronously");
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.deepEqual(
      client.els.logsView.children.map((child) => child.textContent),
      ["one", "two"],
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
    const logFunctions = clientFunctions(
      "      function appendLiveLogLine(",
      "      function scheduleLogRender() {",
    );
    const handlerFunction = clientFunctions(
      "      function handleLiveLogEvent(",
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
       function scheduleLogRender() { state.renders += 1; }
       ${logFunctions}
       ${handlerFunction}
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
      "showToolActivity",
      "expandToolOutput",
      "preserveDrafts",
      "enterSends",
      "defaultLanding",
      "defaultChatScope",
    ]) {
      assert.match(settings, new RegExp(`data-chat-default="${name}"`));
    }
    // #120: these five were rendered but never read; they are gone rather than decorative.
    for (const dead of [
      "streamReplies",
      "showReasoning",
      "autoExpandInspectorOnFailure",
      "autoTitleSessions",
    ]) {
      assert.doesNotMatch(settings, new RegExp(`data-chat-default="${dead}"`));
    }
  });

  it("provides the Chat workspace and no dead Automations stub", () => {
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
    // #120: the Automations route was a permanently disabled stub, so it is gone.
    assert.doesNotMatch(html, /id="route-automations"/);
    assert.doesNotMatch(html, />Automations</);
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
      // #120: these were five permanently disabled buttons. The route explains that browser
      // access is read-only and offers "Open in Chat" instead of rendering dead chrome.
      assert.doesNotMatch(sessions, new RegExp(`>${action}</button>`));
    }
    assert.match(sessions, /id="session-open-chat"/);
    assert.match(sessions, /read-only/i);
  });

  it("searches session metadata and reads a bounded transcript window and live state", async () => {
    const harness = sessionsViewHarness();
    const { view, el, streams, requests } = harness;
    await view.setActive(true);
    assert.match(elementText(el("sessions-list")), /Shared Main .*Build worker/);
    assert.match(elementText(el("session-transcript")), /Telegram .*main output/);

    el("sessions-search").value = "build";
    el("sessions-search").dispatch("input");
    // #118: the input handler is debounced by 150 ms.
    harness.runTimers();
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

  it("compares session snapshots field by field, not by serialising them (#118)", async () => {
    const harness = sessionsViewHarness();
    const { view, el, streams } = harness;
    await view.setActive(true);
    const originalRow = el("sessions-list").children[0];

    // The stream re-sends the identical list: no rebuild, so the node identity survives.
    streams.at(-1)!.send("snapshot", { sessions: [mainSession, workerSession] });
    await new Promise(setImmediate);
    assert.equal(
      el("sessions-list").children[0],
      originalRow,
      "identical snapshot rebuilt the list",
    );

    // A changed field that the view renders (worker state) must still rebuild and show it.
    streams.at(-1)!.send("snapshot", {
      sessions: [mainSession, { ...workerSession, state: "done", updatedAt: 3 }],
    });
    await new Promise(setImmediate);
    assert.match(elementText(el("sessions-list")), /Build worker Worker · Done/);

    // A field the view renders through liveness (in-flight tools) must not be missed.
    streams.at(-1)!.send("snapshot", {
      sessions: [mainSession, { ...workerSession, state: "done", updatedAt: 3, inFlightTools: 2 }],
    });
    await new Promise(setImmediate);
    assert.match(elementText(el("sessions-list")), /2 tools in flight/);
  });

  it("ignores a repeated transcript page and re-renders a changed one (#118)", async () => {
    const harness = sessionsViewHarness();
    const { view, el, streams } = harness;
    await view.setActive(true);
    const originalEntry = el("session-transcript").children[0];
    assert.match(elementText(el("session-transcript")), /main output/);

    const page = transcriptPage("main output", "older+page");
    streams.at(-1)!.send("transcript", page);
    await new Promise(setImmediate);
    assert.equal(
      el("session-transcript").children[0],
      originalEntry,
      "an unchanged page must not rebuild the transcript",
    );

    // A streamed assistant entry keeps its id and grows its text: that must re-render.
    streams.at(-1)!.send("transcript", {
      entries: [{ ...page.entries[0]!, text: "main output, still streaming" }],
      nextBefore: "older+page",
    });
    await new Promise(setImmediate);
    assert.match(elementText(el("session-transcript")), /still streaming/);
    assert.notEqual(el("session-transcript").children[0], originalEntry);
  });

  it("debounces the session search input (#118)", async () => {
    const harness = sessionsViewHarness();
    const { view, el } = harness;
    await view.setActive(true);

    el("sessions-search").value = "bu";
    el("sessions-search").dispatch("input");
    el("sessions-search").value = "bui";
    el("sessions-search").dispatch("input");
    el("sessions-search").value = "build";
    el("sessions-search").dispatch("input");
    // Nothing has been filtered yet and only one timer is pending.
    assert.match(elementText(el("sessions-list")), /Shared Main/);
    assert.equal(harness.timers.size, 1);

    harness.runTimers();
    assert.doesNotMatch(elementText(el("sessions-list")), /Shared Main/);
    assert.match(elementText(el("sessions-list")), /Build worker/);
  });

  it("keeps a snapshot containing a future session state", async () => {
    const { view, el, streams } = sessionsViewHarness();
    await view.setActive(true);
    streams.at(-1)!.send("snapshot", {
      sessions: [{ ...mainSession, title: "Future Main", state: "future-state" }, workerSession],
    });
    assert.match(elementText(el("sessions-list")), /Future Main.*Unknown.*Build worker/);
    assert.equal(el("session-state").textContent, "Unknown");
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

  it("defaults the chat workspace to Shared Main unless Settings asks for independent", () => {
    const client = renderDashboardClient();
    assert.match(client, /defaultChatScope: "shared-main"/);
    const chat = clientFunctions("function createChatView(", "const chatView =");
    assert.match(chat, /const MAIN_KEY = "agent:main:main"/);
    assert.match(chat, /session\.key === MAIN_KEY \? "Shared Main"/);
    // #120: the scope toggle is read instead of being decorative.
    assert.match(chat, /defaultChatScope === "independent"/);
  });

  it("persists only chat presentation defaults that the client reads", () => {
    const client = renderDashboardClient();
    assert.match(client, /chatDefaults/);
    assert.match(client, /showToolActivity: true/);
    assert.match(client, /expandToolOutput: false/);
    assert.match(client, /function applyChatDefaults\(/);
    for (const dead of ["streamReplies:", "showReasoning:", "autoTitleSessions:"]) {
      assert.equal(client.includes(dead), false, `${dead} should not be persisted`);
    }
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
    const functions = clientFunctions(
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
      const harness = regionToggleHarness("focus");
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
    const expanded = regionToggleHarness("expanded");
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

    const secondary = regionToggleHarness("expanded");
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

  it("restores per-session drafts on load and on every conversation switch", async () => {
    const harness = chatViewHarness();
    harness.drafts({
      "agent:main:main": { text: "unsent thought", requestId: "web:1" },
      "agent:main:chat-1": { text: "side-chat draft", requestId: "web:2" },
    });

    await harness.view.setActive(true);
    // #120: the first load used to run before a session was chosen, so no draft was ever restored.
    assert.equal(harness.el("chat-input").value, "unsent thought");
    assert.equal(harness.el("chat-draft-note").textContent, "Draft restored");

    harness.el("chat-session-select").value = "agent:main:chat-1";
    harness.el("chat-session-select").dispatch("change");
    assert.equal(harness.el("chat-input").value, "side-chat draft");

    harness.el("chat-session-select").value = "agent:main:main";
    harness.el("chat-session-select").dispatch("change");
    assert.equal(harness.el("chat-input").value, "unsent thought");
    await harness.settle();
  });

  it("renders collapsed tool output as a real disclosure with the full output", async () => {
    const harness = chatViewHarness();
    harness.setEntries([
      {
        id: "tool-1",
        role: "tool",
        source: "browser",
        toolName: "bash",
        text: "line one\nline two\nline three",
      },
    ]);
    await harness.view.setActive(true);

    const row = harness.el("chat-transcript").children[0]!;
    const disclosure = row.children[1]!;
    const [summary, pre] = disclosure.children;
    // #120: the pre-fix code appended an empty <details> beside a 160-char teaser.
    assert.ok(summary, "missing <summary>");
    assert.ok(pre, "missing <pre>");
    assert.match(summary!.textContent, /Tool output/);
    assert.equal(pre!.textContent, "line one\nline two\nline three");
    await harness.settle();
  });

  it("renders every pending approval with its own decision buttons", async () => {
    const harness = chatViewHarness();
    await harness.view.setActive(true);
    harness.emitLive({
      status: "approval",
      tools: [],
      approvals: [
        { requestId: "req-1", toolName: "bash", summary: "run tests" },
        { requestId: "req-2", toolName: "write", summary: "edit file" },
      ],
    });
    await harness.settle();

    const list = harness.el("chat-live").children.find((child) => child.children.length === 2);
    assert.ok(list, "approval list missing");
    assert.equal(list!.children.length, 2);
    // #120: only approvals[0] used to be rendered.
    const secondRow = list!.children[1]!;
    assert.match(secondRow.textContent, /edit file/);
    secondRow.children[0]!.click();
    await harness.settle();
    assert.match(harness.requests.at(-1)!.path, /\/approvals\/req-2$/);
  });

  it("guards chat mutations against double submits", async () => {
    const harness = chatViewHarness();
    await harness.view.setActive(true);
    harness.el("chat-input").value = "hello";
    const submit = { preventDefault() {} };
    harness.el("chat-composer").dispatch("submit", submit);
    harness.el("chat-composer").dispatch("submit", submit);
    await harness.settle();

    const prompts = harness.requests.filter((request) => request.path.endsWith("/prompt"));
    assert.equal(prompts.length, 1, "a double submit queued two prompts");
    assert.equal(harness.el("chat-composer").getAttribute("aria-busy"), "false");
  });

  it("creates a conversation from a dialog instead of window.prompt", async () => {
    const harness = chatViewHarness();
    await harness.view.setActive(true);
    const client = renderDashboardClient();
    assert.doesNotMatch(client, /window\.prompt/);

    harness.el("chat-new-session").click();
    // FakeElement.showModal records `open`, so the click really opened the dialog.
    assert.equal(harness.el("new-chat-dialog").getAttribute("open"), "");

    harness.el("new-chat-name").value = "Fresh chat";
    harness.el("new-chat-dialog").returnValue = "create";
    harness.el("new-chat-dialog").dispatch("close");
    await harness.settle();

    const create = harness.requests.find(
      (request) => request.path.endsWith("/sessions") && request.init?.method === "POST",
    );
    assert.ok(create, "no create request");
    assert.deepEqual(JSON.parse(create!.init!.body!), { title: "Fresh chat" });
  });

  it("announces a bootstrap failure once and retries it with backoff", async () => {
    const harness = bootstrapFailureHarness();
    await harness.fail();
    assert.equal(harness.assertive.length, 1, "expected exactly one assertive alert");
    assert.equal(harness.polite.length, 5);

    const delay = clientFunctions(
      "      function nextBootstrapDelay(",
      "      function scheduleBootstrapRetry(",
    );
    const next = new Function(`${delay}; return nextBootstrapDelay;`)() as (
      attempts: number,
    ) => number;
    assert.equal(next(1), 1000);
    assert.equal(next(2), 2000);
    assert.equal(next(3), 4000);
    assert.equal(next(10), 30000);

    const client = renderDashboardClient();
    assert.match(client, /scheduleBootstrapRetry\(\);/);
    assert.match(client, /els\.retryButton\.addEventListener/);
    assert.match(renderDashboardShell(), /id="btn-bootstrap-retry"/);
  });

  it("filters, clears, and copies the live log view", () => {
    const filter = clientFunctions(
      "      function filterLogLines(",
      "      function visibleLogLines(",
    );
    const apply = new Function(`${filter}; return filterLogLines;`)() as (
      lines: string[],
      value: string,
    ) => string[];
    assert.deepEqual(apply(["boot ok", "crash log", "ready"], "crash"), ["crash log"]);
    assert.deepEqual(apply(["boot ok", "ready"], "  "), ["boot ok", "ready"]);
    assert.deepEqual(apply(["a", "b"], "nothing"), []);

    const shell = renderDashboardShell();
    for (const id of ["logs-filter", "btn-logs-copy", "btn-logs-clear", "logs-note"]) {
      assert.match(shell, new RegExp(`id="${id}"`));
    }
  });

  it("keeps a custom OpenCode model selectable instead of silently replacing it", () => {
    const block = clientFunctions(
      "      function selectConfiguredModel(",
      "      async function loadOpenCodeAuth(",
    );
    type FakeOption = { value: string; textContent: string };
    const options: FakeOption[] = [
      { value: "deepseek-v4.1-flash", textContent: "deepseek-v4.1-flash" },
    ];
    const select = {
      options,
      value: "",
      append(option: FakeOption) {
        options.push(option);
      },
    };
    const run = new Function("document", `${block}; return selectConfiguredModel;`)({
      createElement: () => new FakeElement(),
    }) as (target: typeof select, modelId: string) => boolean;

    assert.equal(run(select, "deepseek-v4.1-flash"), true);
    assert.equal(select.options.length, 1);
    assert.equal(run(select, "my-private-model"), true);
    assert.equal(select.options.length, 2);
    assert.equal(select.options[1]!.value, "my-private-model");
    assert.equal(select.value, "my-private-model");
    assert.equal(run(select, ""), false);
  });

  it("wires the Context and Runtime Inspector rails to the live snapshot", () => {
    const client = snapshotRuntimeClient();
    const snapshot = validSnapshot();
    snapshot.lastCrashLog = "boom";
    client.renderSnapshot(snapshot);

    assert.match(elementText(client.els.contextKv), /Active slot.*blue/);
    assert.match(elementText(client.els.contextKv), /Last known good.*green/);
    assert.match(elementText(client.els.inspectorKv), /PID.*1234/);
    // The crash-log sentence is a link now, not prose in the Attention summary.
    assert.match(elementText(client.els.attentionSummary), /crash log is available/);
    assert.ok(
      client.els.attentionSummary.children.some(
        (child) => child.attributes.href === "#route-runtime",
      ),
      "crash log mention is not a link",
    );
    assert.equal(client.els.inspectorCrash.hidden, false);
  });

  it("offers Open in Chat for main and chat sessions only", async () => {
    const harness = sessionsViewHarness();
    await harness.view.setActive(true);
    harness.el("sessions-list").children[0]!.children[0]!.click();
    await new Promise(setImmediate);
    assert.equal(harness.el("session-open-chat").hidden, false);

    harness.el("session-open-chat").click();
    assert.deepEqual(harness.opened, [mainSession.key]);

    harness.el("sessions-list").children[1]!.children[0]!.click();
    await new Promise(setImmediate);
    // Worker sessions have no chat composer.
    assert.equal(harness.el("session-open-chat").hidden, true);
    await harness.view.setActive(false);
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

  it("surfaces the noVNC desktop from Runtime", () => {
    const runtime = routeHtml(renderDashboardHtml(), "runtime");
    assert.match(runtime, /href="\/desktop\/vnc\.html"/);
    assert.match(runtime, /id="btn-oc-disconnect"/);
  });

  it("composes the split renderer sections into one document", () => {
    const html = renderDashboardHtml();
    assert.equal(html.match(/<!doctype html>/g)?.length, 1);
    assert.ok(html.includes(renderDashboardShell()));
    assert.ok(html.includes(renderDashboardStyles()));
    assert.ok(html.includes(renderDashboardClient()));
  });
});
