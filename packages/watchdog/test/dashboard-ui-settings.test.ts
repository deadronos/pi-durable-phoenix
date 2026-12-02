import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as testSupport from "./dashboard-ui-test-support.ts";
import { renderDashboardClient } from "../src/dashboard-ui-client.ts";
import { renderDashboardHtml } from "../src/dashboard-ui.ts";

describe("Control UI settings and runtime actions", () => {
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
    const functions = testSupport.clientFunctions(
      "      function safeServerDetail(",
      "      async function renderResponseFailure(",
    );
    const responseState = new Function(
      "renderAsyncState",
      `${functions};
       return renderMutationResponse;`,
    )((target: testSupport.FakeElement, state: string, message: string) => {
      target.dataset.asyncState = state;
      target.textContent = message;
    }) as (
      target: testSupport.FakeElement,
      action: string,
      response: {
        ok: boolean;
        status: number;
        json(): Promise<unknown>;
      },
    ) => Promise<void>;
    const target = new testSupport.FakeElement();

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
    const helperFunctions = testSupport.clientFunctions(
      "      function renderMutationFeedback(",
      "      async function responsePayload(",
    );
    const resultFunctions = testSupport.clientFunctions(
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
    const local = new testSupport.FakeElement();
    const global = new testSupport.FakeElement();
    const render = evaluate(
      { ocFeedback: local, actionStatus: global },
      (target: testSupport.FakeElement, state: string, message: string) => {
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
    const helperFunctions = testSupport.clientFunctions(
      "      function renderMutationFeedback(",
      "      async function responsePayload(",
    );
    const parseFunctions = testSupport.clientFunctions(
      "      function parseRuntimeConfigEditor(",
      "      document.getElementById",
    );
    const local = new testSupport.FakeElement();
    const global = new testSupport.FakeElement();
    const parse = new Function(
      "els",
      "renderAsyncState",
      `${helperFunctions}
       ${parseFunctions}
       return parseRuntimeConfigEditor;`,
    )(
      { cfgFeedback: local, actionStatus: global },
      (target: testSupport.FakeElement, state: string, message: string) => {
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
    const overview = testSupport.routeHtml(html, "overview");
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

    const runtime = testSupport.routeHtml(html, "runtime");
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
    const settings = testSupport.routeHtml(renderDashboardHtml(), "settings");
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

  it("defaults the chat workspace to Shared Main unless Settings asks for independent", () => {
    const client = renderDashboardClient();
    assert.match(client, /defaultChatScope: "shared-main"/);
    const chat = testSupport.clientFunctions("function createChatView(", "const chatView =");
    assert.match(chat, /const MAIN_KEY = "agent:main:main"/);
    assert.match(chat, /session\.key === MAIN_KEY \? "Shared Main"/);
    // #120: the scope toggle is read instead of being decorative.
    assert.match(chat, /defaultChatScope === "independent"/);
  });

  it("keeps a custom OpenCode model selectable instead of silently replacing it", () => {
    const block = testSupport.clientFunctions(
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
      createElement: () => new testSupport.FakeElement(),
    }) as (target: typeof select, modelId: string) => boolean;

    assert.equal(run(select, "deepseek-v4.1-flash"), true);
    assert.equal(select.options.length, 1);
    assert.equal(run(select, "my-private-model"), true);
    assert.equal(select.options.length, 2);
    assert.equal(select.options[1]!.value, "my-private-model");
    assert.equal(select.value, "my-private-model");
    assert.equal(run(select, ""), false);
  });

  it("surfaces the noVNC desktop from Runtime", () => {
    const runtime = testSupport.routeHtml(renderDashboardHtml(), "runtime");
    assert.match(runtime, /href="\/desktop\/vnc\.html"/);
    assert.match(runtime, /id="btn-oc-disconnect"/);
  });
});
