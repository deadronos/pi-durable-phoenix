/** Shared dashboard fixture builders and browser harnesses for feature test files. */
import assert from "node:assert/strict";
import { renderDashboardClient } from "../src/dashboard-ui-client.ts";
import { createControlUiKit } from "../src/dashboard-ui-client-kit.ts";

export function routeHtml(html: string, route: string): string {
  const start = html.indexOf(`id="route-${route}"`);
  assert.notEqual(start, -1, `missing ${route} route`);
  const next = html.indexOf('<section class="route-view container" id="route-', start);
  const end = next === -1 ? html.length : next;
  return html.slice(start, end);
}

export class FakeElement {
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

export function attachFakeTree(
  root: FakeElement,
  ownerDocument: { activeElement: FakeElement | null },
): void {
  root.ownerDocument = ownerDocument;
  for (const child of root.children) attachFakeTree(child, ownerDocument);
}

export function modalBehaviorHarness() {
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

export function regionToggleHarness(mode: "expanded" | "compact" | "focus") {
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

export const runtimeElementNames = [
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

export type RuntimeElementName = (typeof runtimeElementNames)[number];

export function snapshotRuntimeClient(): {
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
export type FakeRange = {
  startContainer: FakeElement;
  endContainer: FakeElement;
  /** Browsers implement `Range#intersectsNode`; this models it with an explicit covered set. */
  intersectsNode?: (node: FakeElement) => boolean;
};

export type FakeSelection = {
  isCollapsed: boolean;
  rangeCount: number;
  getRangeAt: (index: number) => FakeRange | null;
};

export function validSnapshot() {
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

export function clientFunctions(startMarker: string, endMarker: string): string {
  const client = renderDashboardClient();
  const start = client.indexOf(startMarker);
  const end = client.indexOf(endMarker, start);
  assert.notEqual(start, -1, `missing ${startMarker}`);
  assert.notEqual(end, -1, `missing ${endMarker}`);
  return client.slice(start, end);
}

export const mainSession = {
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
export const workerSession = {
  ...mainSession,
  key: "agent:main:subagent-build",
  title: "Build worker",
  parentKey: mainSession.key,
  kind: "worker",
  state: "running",
  phase: "awaiting-run",
  budgetTokens: 500,
};

export function transcriptPage(text: string, nextBefore: string | null = null) {
  return {
    entries: [{ id: text, role: "assistant", source: "telegram", text }],
    nextBefore,
  };
}

export class FakeSessionStream {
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

export function sessionsViewHarness() {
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

export function chatViewHarness() {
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

export function bootstrapFailureHarness() {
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

export function elementText(element: FakeElement): string {
  return [element.textContent, ...element.children.map(elementText)].join(" ");
}

export function relativeLuminance(hex: string): number {
  assert.match(hex, /^#[0-9a-f]{6}$/i);
  const channels = [1, 3, 5].map((offset) => {
    const value = Number.parseInt(hex.slice(offset, offset + 2), 16) / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * channels[0]! + 0.7152 * channels[1]! + 0.0722 * channels[2]!;
}

export function contrastRatio(first: string, second: string): number {
  const luminance = [relativeLuminance(first), relativeLuminance(second)].toSorted((a, b) => b - a);
  return (luminance[0]! + 0.05) / (luminance[1]! + 0.05);
}

export function themeToken(styles: string, theme: string, token: string): string {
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
export const shifted = (k: number): string[] =>
  Array.from({ length: 200 }, (_, index) => `line-${index + k}`);
