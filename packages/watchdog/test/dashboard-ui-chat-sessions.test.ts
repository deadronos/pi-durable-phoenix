import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as testSupport from "./dashboard-ui-test-support.ts";
import { renderDashboardClient } from "../src/dashboard-ui-client.ts";

describe("Control UI chat and sessions", () => {
  it("searches session metadata and reads a bounded transcript window and live state", async () => {
    const harness = testSupport.sessionsViewHarness();
    const { view, el, streams, requests } = harness;
    await view.setActive(true);
    assert.match(testSupport.elementText(el("sessions-list")), /Shared Main .*Build worker/);
    assert.match(testSupport.elementText(el("session-transcript")), /Telegram .*main output/);

    el("sessions-search").value = "build";
    el("sessions-search").dispatch("input");
    // #118: the input handler is debounced by 150 ms.
    harness.runTimers();
    assert.doesNotMatch(testSupport.elementText(el("sessions-list")), /Shared Main/);
    el("sessions-list").children[0]!.children[0]!.click();
    await new Promise(setImmediate);
    assert.match(el("session-details").textContent, /Parent Shared Main/);
    assert.match(el("session-details").textContent, /Phase Awaiting run/);
    assert.match(el("session-usage").textContent, /123.*500/);
    assert.match(testSupport.elementText(el("session-transcript")), /worker output/);
    assert.ok(streams[0]?.closed);
    assert.match(streams.at(-1)!.url, /session=agent%3Amain%3Asubagent-build&token=test/);

    el("session-transcript-older").click();
    await new Promise(setImmediate);
    assert.ok(requests.at(-1)?.includes("limit=50&before=older%2Bpage"));
    assert.match(testSupport.elementText(el("session-transcript")), /earlier output/);
    assert.doesNotMatch(testSupport.elementText(el("session-transcript")), /worker output/);

    streams.at(-1)!.send("session", {
      key: testSupport.workerSession.key,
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
    streams.at(-1)!.send("transcript", testSupport.transcriptPage("newest output"));
    assert.match(testSupport.elementText(el("session-live")), /Retrying.*test tool/);
    assert.match(
      testSupport.elementText(el("session-live")),
      /Retry scheduled.*5 earlier lines omitted/,
    );
    assert.doesNotMatch(
      testSupport.elementText(el("session-live")),
      /partial reply|partial output/,
    );
    assert.match(testSupport.elementText(el("session-transcript")), /earlier output/);

    el("session-transcript-newer").click();
    await new Promise(setImmediate);
    assert.match(testSupport.elementText(el("session-transcript")), /newest output/);
  });

  it("compares session snapshots field by field, not by serialising them (#118)", async () => {
    const harness = testSupport.sessionsViewHarness();
    const { view, el, streams } = harness;
    await view.setActive(true);
    const originalRow = el("sessions-list").children[0];

    // The stream re-sends the identical list: no rebuild, so the node identity survives.
    streams
      .at(-1)!
      .send("snapshot", { sessions: [testSupport.mainSession, testSupport.workerSession] });
    await new Promise(setImmediate);
    assert.equal(
      el("sessions-list").children[0],
      originalRow,
      "identical snapshot rebuilt the list",
    );

    // A changed field that the view renders (worker state) must still rebuild and show it.
    streams.at(-1)!.send("snapshot", {
      sessions: [
        testSupport.mainSession,
        { ...testSupport.workerSession, state: "done", updatedAt: 3 },
      ],
    });
    await new Promise(setImmediate);
    assert.match(testSupport.elementText(el("sessions-list")), /Build worker Worker · Done/);

    // A field the view renders through liveness (in-flight tools) must not be missed.
    streams.at(-1)!.send("snapshot", {
      sessions: [
        testSupport.mainSession,
        { ...testSupport.workerSession, state: "done", updatedAt: 3, inFlightTools: 2 },
      ],
    });
    await new Promise(setImmediate);
    assert.match(testSupport.elementText(el("sessions-list")), /2 tools in flight/);
  });

  it("ignores a repeated transcript page and re-renders a changed one (#118)", async () => {
    const harness = testSupport.sessionsViewHarness();
    const { view, el, streams } = harness;
    await view.setActive(true);
    const originalEntry = el("session-transcript").children[0];
    assert.match(testSupport.elementText(el("session-transcript")), /main output/);

    const page = testSupport.transcriptPage("main output", "older+page");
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
    assert.match(testSupport.elementText(el("session-transcript")), /still streaming/);
    assert.notEqual(el("session-transcript").children[0], originalEntry);
  });

  it("debounces the session search input (#118)", async () => {
    const harness = testSupport.sessionsViewHarness();
    const { view, el } = harness;
    await view.setActive(true);

    el("sessions-search").value = "bu";
    el("sessions-search").dispatch("input");
    el("sessions-search").value = "bui";
    el("sessions-search").dispatch("input");
    el("sessions-search").value = "build";
    el("sessions-search").dispatch("input");
    // Nothing has been filtered yet and only one timer is pending.
    assert.match(testSupport.elementText(el("sessions-list")), /Shared Main/);
    assert.equal(harness.timers.size, 1);

    harness.runTimers();
    assert.doesNotMatch(testSupport.elementText(el("sessions-list")), /Shared Main/);
    assert.match(testSupport.elementText(el("sessions-list")), /Build worker/);
  });

  it("keeps a snapshot containing a future session state", async () => {
    const { view, el, streams } = testSupport.sessionsViewHarness();
    await view.setActive(true);
    streams.at(-1)!.send("snapshot", {
      sessions: [
        { ...testSupport.mainSession, title: "Future Main", state: "future-state" },
        testSupport.workerSession,
      ],
    });
    assert.match(
      testSupport.elementText(el("sessions-list")),
      /Future Main.*Unknown.*Build worker/,
    );
    assert.equal(el("session-state").textContent, "Unknown");
  });

  it("retains the last valid session data on disconnect and invalid live frames", async () => {
    const { view, el, streams, response } = testSupport.sessionsViewHarness();
    await view.setActive(true);
    const es = streams.at(-1)!;
    es.onerror?.();
    assert.match(el("session-connection").textContent, /reconnecting/i);
    es.send("snapshot", { sessions: [{ key: testSupport.mainSession.key, title: 42 }] });
    es.send("transcript", { entries: [{ id: "invalid" }] });
    assert.match(testSupport.elementText(el("sessions-list")), /Shared Main/);
    assert.match(testSupport.elementText(el("session-transcript")), /main output/);
    assert.match(el("session-connection").textContent, /reconnecting/i);

    es.send("snapshot", { sessions: [{ ...testSupport.mainSession, title: "Current Main" }] });
    es.send("transcript", testSupport.transcriptPage("recovered output"));
    assert.match(testSupport.elementText(el("sessions-list")), /Current Main/);
    assert.match(testSupport.elementText(el("session-transcript")), /recovered output/);

    response.status = 503;
    await view.refresh();
    assert.match(el("sessions-status").textContent, /unavailable/i);
    assert.match(testSupport.elementText(el("sessions-list")), /Current Main/);
    assert.match(testSupport.elementText(el("session-transcript")), /recovered output/);
    await view.setActive(false);
    assert.ok(es.closed);
  });

  it("retries unavailable and closed streams and cancels retries when leaving Sessions", async () => {
    const { view, el, streams, response, runRetry, timers } = testSupport.sessionsViewHarness();
    response.status = 503;
    await view.setActive(true);
    assert.match(el("sessions-status").textContent, /unavailable/i);
    assert.equal(streams.length, 0);

    response.status = 200;
    await runRetry();
    const first = streams.at(-1)!;
    assert.match(testSupport.elementText(el("session-transcript")), /main output/);

    first.readyState = testSupport.FakeSessionStream.CLOSED;
    first.onerror?.();
    assert.ok(first.closed);
    assert.match(el("session-connection").textContent, /reconnecting/i);
    assert.match(testSupport.elementText(el("session-transcript")), /main output/);

    await runRetry();
    const current = streams.at(-1)!;
    assert.notEqual(current, first);
    current.send("snapshot", { sessions: [testSupport.mainSession] });
    assert.equal(el("session-connection").textContent, "Live");

    current.readyState = testSupport.FakeSessionStream.CLOSED;
    current.onerror?.();
    await view.setActive(false);
    assert.equal(timers.size, 0);
  });

  it("gives session authorization and empty states their own feedback", async () => {
    const { view, el, response, timers } = testSupport.sessionsViewHarness();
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
    const chat = testSupport.clientFunctions("function createChatView(", "const chatView =");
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

  it("restores per-session drafts on load and on every conversation switch", async () => {
    const harness = testSupport.chatViewHarness();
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

  it("renders every pending approval with its own decision buttons", async () => {
    const harness = testSupport.chatViewHarness();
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
    const harness = testSupport.chatViewHarness();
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
    const harness = testSupport.chatViewHarness();
    await harness.view.setActive(true);
    const client = renderDashboardClient();
    assert.doesNotMatch(client, /window\.prompt/);

    harness.el("chat-new-session").click();
    // testSupport.FakeElement.showModal records `open`, so the click really opened the dialog.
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

  it("offers Open in Chat for main and chat sessions only", async () => {
    const harness = testSupport.sessionsViewHarness();
    await harness.view.setActive(true);
    harness.el("sessions-list").children[0]!.children[0]!.click();
    await new Promise(setImmediate);
    assert.equal(harness.el("session-open-chat").hidden, false);

    harness.el("session-open-chat").click();
    assert.deepEqual(harness.opened, [testSupport.mainSession.key]);

    harness.el("sessions-list").children[1]!.children[0]!.click();
    await new Promise(setImmediate);
    // Worker sessions have no chat composer.
    assert.equal(harness.el("session-open-chat").hidden, true);
    await harness.view.setActive(false);
  });

  it("renders collapsed tool output as a real disclosure with the full output", async () => {
    const harness = testSupport.chatViewHarness();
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

  it("ignores late transcript and live responses from a previous selection", async () => {
    const { view, el, streams, holdTranscript } = testSupport.sessionsViewHarness();
    const releaseMain = holdTranscript(testSupport.mainSession.key);
    const initial = view.setActive(true);
    await new Promise(setImmediate);
    const first = streams.at(-1)!;
    el("sessions-list").children[1]!.children[0]!.click();
    await new Promise(setImmediate);
    releaseMain();
    await initial;
    first.send("transcript", testSupport.transcriptPage("stale live output"));
    assert.ok(first.closed);
    assert.match(el("session-title").textContent, /Build worker/);
    assert.match(testSupport.elementText(el("session-transcript")), /worker output/);
    assert.doesNotMatch(
      testSupport.elementText(el("session-transcript")),
      /main output|stale live output/,
    );
    await view.setActive(false);
  });
});
