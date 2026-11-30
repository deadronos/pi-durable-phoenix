import assert from "node:assert/strict";
import { resolve } from "node:path";
import { test } from "node:test";
import { type ConversationId, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { RemoteExecutionEnv } from "@earendil-works/pi-env";
import { createExecutionEnvironments } from "../src/execution-env.ts";

const defaultCwd = resolve("staging");
const pilotConfig = {
  PHOENIX_PI_ENV_HOST: "pi-execution-worker",
  PHOENIX_PI_ENV_USER: "worker",
  PHOENIX_PI_ENV_IDENTITY_FILE: resolve("test-key"),
  PHOENIX_PI_ENV_KNOWN_HOSTS_FILE: resolve("known-hosts"),
  PHOENIX_PI_ENV_CONVERSATION_ID: "root",
  PHOENIX_PI_ENV_LOCAL_CWD: defaultCwd,
  PHOENIX_PI_ENV_REMOTE_CWD: "/workspace",
};

test("uses the existing local cwd when Pi Env is disabled", () => {
  const execution = createExecutionEnvironments({ defaultCwd, processEnv: {} });
  const cwd = resolve("guest-workspace");
  const local = execution.resolve({ conversationId: ROOT_CONVERSATION_ID, cwd });
  assert.ok(local instanceof NodeExecutionEnv);
  assert.equal(local.cwd, cwd);
  assert.equal(execution.resolve({ conversationId: ROOT_CONVERSATION_ID }).cwd, defaultCwd);
  execution.close();
});

test("routes only the selected conversation at the configured cwd", () => {
  const execution = createExecutionEnvironments({ defaultCwd, processEnv: pilotConfig });
  try {
    const remote = execution.resolve({ conversationId: ROOT_CONVERSATION_ID, cwd: defaultCwd });
    assert.ok(remote instanceof RemoteExecutionEnv);
    assert.equal(remote.cwd, "/workspace");
    assert.equal(
      execution.resolve({ conversationId: ROOT_CONVERSATION_ID, cwd: defaultCwd }),
      remote,
    );
    assert.throws(
      () => execution.resolve({ conversationId: ROOT_CONVERSATION_ID, cwd: resolve("elsewhere") }),
      /configured Pi Env workspace/,
    );
    assert.ok(
      execution.resolve({ conversationId: 7 as ConversationId, cwd: defaultCwd }) instanceof
        NodeExecutionEnv,
    );
    assert.throws(
      () => execution.resolve({ conversationId: ROOT_CONVERSATION_ID }),
      /configured Pi Env workspace/,
    );
  } finally {
    execution.close();
  }
});

test("accepts a numeric conversation ID", () => {
  const execution = createExecutionEnvironments({
    defaultCwd,
    processEnv: { ...pilotConfig, PHOENIX_PI_ENV_CONVERSATION_ID: "7" },
  });
  try {
    assert.ok(
      execution.resolve({ conversationId: 7 as ConversationId, cwd: defaultCwd }) instanceof
        RemoteExecutionEnv,
    );
    assert.ok(
      execution.resolve({ conversationId: ROOT_CONVERSATION_ID, cwd: defaultCwd }) instanceof
        NodeExecutionEnv,
    );
  } finally {
    execution.close();
  }
});

test("rejects enabled Pi Env configurations without a pinned host file", () => {
  assert.throws(
    () =>
      createExecutionEnvironments({
        defaultCwd,
        processEnv: { ...pilotConfig, PHOENIX_PI_ENV_KNOWN_HOSTS_FILE: undefined },
      }),
    /PHOENIX_PI_ENV_KNOWN_HOSTS_FILE/,
  );
});
