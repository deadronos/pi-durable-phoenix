import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as testSupport from "./dashboard-ui-test-support.ts";
import { renderDashboardClient } from "../src/dashboard-ui-client.ts";
import { renderDashboardShell } from "../src/dashboard-ui-shell.ts";

describe("Control UI connection and logs", () => {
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
    const client = testSupport.snapshotRuntimeClient();
    client.renderSnapshot(testSupport.validSnapshot());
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
        ...testSupport.validSnapshot(),
        deployState: {
          ...testSupport.validSnapshot().deployState,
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
    const client = testSupport.snapshotRuntimeClient();
    client.els.autoscroll.checked = true;
    client.els.logsView.scrollHeight = 400;
    client.els.logsView.scrollTop = 360;
    client.els.logsView.clientHeight = 40;

    client.renderSnapshot(testSupport.validSnapshot());
    assert.deepEqual(
      client.els.logsView.children.map((child) => child.textContent),
      ["started"],
    );
    const original = client.els.logsView.children[0];

    // The same snapshot again must not touch the DOM at all.
    client.renderSnapshot(testSupport.validSnapshot());
    assert.equal(client.els.logsView.children.length, 1);
    assert.equal(client.els.logsView.children[0], original, "unchanged render kept the node");

    client.renderSnapshot({ ...testSupport.validSnapshot(), recentLogs: ["started", "watching"] });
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

    // A full 200-line window, then the same window testSupport.shifted by one: one node appended, the oldest
    // pruned, and the surviving nodes keep their identity (a textContent rewrite replaced all of them).
    const window = Array.from({ length: 200 }, (_, index) => `line-${index}`);
    const pruned = testSupport.snapshotRuntimeClient();
    pruned.els.autoscroll.checked = false;
    pruned.renderSnapshot({ ...testSupport.validSnapshot(), recentLogs: window });
    assert.equal(pruned.els.logsView.children.length, 200);
    const survivor = pruned.els.logsView.children[1];
    pruned.renderSnapshot({
      ...testSupport.validSnapshot(),
      recentLogs: [...window.slice(1), "line-200"],
    });
    assert.equal(pruned.els.logsView.children.length, 200, "the view stays bounded");
    assert.equal(pruned.els.logsView.children[0], survivor, "surviving nodes were reused");
    assert.equal(pruned.els.logsView.children.at(-1)?.textContent, "line-200");
  });

  it("keeps pruning nodes the reader's selection does not cover (#118, #139 review)", () => {
    const client = testSupport.snapshotRuntimeClient();
    client.els.autoscroll.checked = false;
    // `testSupport.shifted(k)` is a full 200-line window whose first line is `line-k`, so every update below
    // really prunes: `planLogAppend` for a one-line shift is `{ drop: 1 }`.

    client.renderSnapshot({ ...testSupport.validSnapshot(), recentLogs: testSupport.shifted(0) });
    assert.equal(client.els.logsView.children.length, 200);

    // A selection in the middle of the panel. The update below really does prune (a 200-line window
    // testSupport.shifted by one has `drop: 1`), and the selected nodes are not the oldest one — so pruning must
    // continue. The guard this replaces asked "is the range anywhere in the panel?" and dropped
    // nothing, which grew the DOM by one node per frame for as long as the selection was held.
    const anchor = client.els.logsView.children[5] as testSupport.FakeElement;
    const covered = new Set(client.els.logsView.children.slice(5, 10));
    client.setSelection({
      isCollapsed: false,
      rangeCount: 1,
      getRangeAt: () => ({
        startContainer: anchor,
        endContainer: client.els.logsView.children[9] as testSupport.FakeElement,
        intersectsNode: (node) => covered.has(node),
      }),
    });
    client.renderSnapshot({ ...testSupport.validSnapshot(), recentLogs: testSupport.shifted(1) });
    assert.equal(client.els.logsView.children.length, 200, "pruning continued past the selection");
    assert.equal(client.els.logsView.children[0]?.textContent, "line-1", "the oldest node went");
    assert.ok(client.els.logsView.children.includes(anchor), "the selected node survived");

    // Now the selection covers the oldest node: this update must not remove anything, because
    // removing it collapses the copy in progress. This is the assertion that makes the guard
    // load-bearing — without it the node count stays at 200 instead of 201.
    const oldest = client.els.logsView.children[0] as testSupport.FakeElement;
    client.setSelection({
      isCollapsed: false,
      rangeCount: 1,
      getRangeAt: () => ({
        startContainer: oldest,
        endContainer: client.els.logsView.children[3] as testSupport.FakeElement,
        intersectsNode: (node) => node === oldest,
      }),
    });
    client.renderSnapshot({ ...testSupport.validSnapshot(), recentLogs: testSupport.shifted(2) });
    assert.equal(client.els.logsView.children.length, 201, "a copy in progress keeps its node");
    assert.equal(client.els.logsView.children[0], oldest, "the anchored node was not replaced");

    // Once the selection is cleared, the next update prunes back to the cap (and the deferred node
    // goes with it).
    client.setSelection(null);
    client.renderSnapshot({ ...testSupport.validSnapshot(), recentLogs: testSupport.shifted(3) });
    assert.equal(client.els.logsView.children.length, 200, "the deferred prune caught up");
    assert.equal(client.els.logsView.children[0]?.textContent, "line-3");

    // The fallback path for engines without `Range#intersectsNode` keeps the same behaviour.
    const fallbackAnchor = client.els.logsView.children[0] as testSupport.FakeElement;
    client.setSelection({
      isCollapsed: false,
      rangeCount: 1,
      getRangeAt: () => ({
        startContainer: fallbackAnchor,
        endContainer: client.els.logsView.children[2] as testSupport.FakeElement,
      }),
    });
    client.renderSnapshot({ ...testSupport.validSnapshot(), recentLogs: testSupport.shifted(4) });
    assert.equal(client.els.logsView.children.length, 201);
    assert.equal(client.els.logsView.children[0], fallbackAnchor);
  });

  it("batches live log events into one frame instead of one render per line (#118)", async () => {
    const client = testSupport.snapshotRuntimeClient();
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
    const functions = testSupport.clientFunctions(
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
    const functions = testSupport.clientFunctions(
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
    const logFunctions = testSupport.clientFunctions(
      "      function appendLiveLogLine(",
      "      function scheduleLogRender() {",
    );
    const handlerFunction = testSupport.clientFunctions(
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
    const client = testSupport.snapshotRuntimeClient();
    client.els.sseDot.className = "dot warn";
    client.els.sseText.textContent = "Ignored invalid live status update.";
    client.els.sseText.dataset.asyncState = "error";
    client.els.sseText.title = "Showing the last valid runtime snapshot";

    client.renderLiveSnapshot(testSupport.validSnapshot());

    assert.equal(client.els.sseDot.className, "dot ok");
    assert.equal(client.els.sseText.textContent, "SSE live");
    assert.equal(client.els.sseText.dataset.asyncState, "ready");
    assert.equal(client.els.sseText.title, "");
  });

  it("announces a bootstrap failure once and retries it with backoff", async () => {
    const harness = testSupport.bootstrapFailureHarness();
    await harness.fail();
    assert.equal(harness.assertive.length, 1, "expected exactly one assertive alert");
    assert.equal(harness.polite.length, 5);

    const delay = testSupport.clientFunctions(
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
    const filter = testSupport.clientFunctions(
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
});
