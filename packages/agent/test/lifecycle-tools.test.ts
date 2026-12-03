import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  ConversationRoleDoc,
  PersonaManager,
  PhoenixConfigStore,
  type SessionRecord,
} from "@pi-phoenix/core";
import { SessionsDoc } from "../src/sessions/state.ts";
import { createPhoenixExtension, DELEGATION_RESERVED_TOOLS } from "../src/tools/lifecycle.ts";

/**
 * `tools/lifecycle.ts` was split into a composition root plus `deploy.ts`, `sessions.ts` and
 * `messaging.ts` (#122 criterion 3). These tests are the contract that split must not move.
 *
 * The fixture was generated from the *unmodified* 1,143-line file before any edit, so it records the
 * exact surface the model saw: name, description, parameter JSON Schema, replay flag, and the
 * registration order (which decides the order tools are offered in).
 */
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const fixturesDir = join(dirname(fileURLToPath(import.meta.url)), "fixtures");
const surfaceFixturePath = join(fixturesDir, "lifecycle-tool-surface.json");

interface ToolSurface {
  name: string;
  description: string;
  replay: string | null;
  parameters: unknown;
}

interface SurfaceFixture {
  extension: string;
  tools: ToolSurface[];
}

function makeTempConfig(rootDir: string) {
  const dataDir = join(rootDir, "data");
  const liveDir = join(rootDir, "slots", "blue");
  const stagingDir = join(rootDir, "slots", "green");
  const workspaceDir = join(rootDir, "workspace");
  for (const dir of [dataDir, liveDir, stagingDir, workspaceDir])
    mkdirSync(dir, { recursive: true });
  return {
    telegramBotToken: "",
    allowedTelegramUserId: 11_111,
    provider: "faux",
    modelId: "faux-1",
    dataDir,
    liveDir,
    stagingDir,
    workspaceDir,
    slot: "blue" as const,
    generation: 1,
    heartbeatIntervalMs: 500,
    headless: true,
  };
}

/** Build the real extension (no harness: only option values are read at construction). */
function buildExtension(rootDir: string) {
  const config = makeTempConfig(rootDir);
  return createPhoenixExtension({
    slot: config.slot,
    generation: config.generation,
    liveDir: config.liveDir,
    stagingDir: config.stagingDir,
    workspaceDir: config.workspaceDir,
    dataDir: config.dataDir,
    configStore: new PhoenixConfigStore(config),
    personaManager: new PersonaManager(join(config.workspaceDir, "personas")),
    onSwapRequested: () => {},
  });
}

/** The model-visible surface of an extension, in registration order. */
function surfaceOf(extension: ReturnType<typeof createPhoenixExtension>): ToolSurface[] {
  return (extension.tools ?? []).map((tool) => ({
    name: tool.name,
    description: tool.description,
    replay: (tool as { replay?: string }).replay ?? null,
    parameters: tool.parameters,
  }));
}

function withExtension<T>(run: (extension: ReturnType<typeof createPhoenixExtension>) => T): T {
  const dir = mkdtempSync(join(tmpdir(), "phoenix-lifecycle-tools-"));
  try {
    return run(buildExtension(dir));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("lifecycle tool surface is unchanged by the #122 split", () => {
  const expected = JSON.parse(readFileSync(surfaceFixturePath, "utf8")) as SurfaceFixture;

  it("registers the same tools in the same order", () => {
    withExtension((extension) => {
      assert.equal(extension.name, expected.extension);
      const names = (extension.tools ?? []).map((tool) => tool.name);
      assert.deepEqual(
        names,
        expected.tools.map((tool) => tool.name),
      );
    });
  });

  it("keeps every description, parameter schema and replay flag byte-identical", () => {
    withExtension((extension) => {
      const actual = new Map(surfaceOf(extension).map((tool) => [tool.name, tool]));
      for (const want of expected.tools) {
        const got = actual.get(want.name);
        assert.ok(got !== undefined, `${want.name} is no longer registered`);
        // A description is model guidance; a parameter schema is what the model sends back.
        assert.equal(got.description, want.description, `${want.name}: description changed`);
        assert.equal(got.replay, want.replay, `${want.name}: replay flag changed`);
        assert.deepEqual(got.parameters, want.parameters, `${want.name}: parameter schema changed`);
      }
      assert.equal(actual.size, expected.tools.length);
    });
  });

  it("keeps the prompt sections and the single tool gate", () => {
    withExtension((extension) => {
      assert.deepEqual(
        (extension.sections ?? []).map((entry) => (entry as { key?: string }).key),
        ["phoenix-runtime", "agents", "soul", "user", "memory"],
      );
      assert.equal((extension.hooks ?? []).length, 1);
    });
  });
});

describe("DELEGATION_RESERVED_TOOLS still guards the same names (#114, #141)", () => {
  it("lists exactly the four owner-authority tools", () => {
    assert.deepEqual([...DELEGATION_RESERVED_TOOLS].toSorted(), [
      "cron_add",
      "phoenix_queue_wakeup",
      "phoenix_sync_staging",
      "subagent_continue",
    ]);
  });

  it("owns the three reserved tools that live in this package's tool modules", () => {
    // If one of these moves module and loses its registration, the gate above goes dead silently:
    // the hook would still hold the name, but no tool would answer to it.
    withExtension((extension) => {
      const registered = new Set((extension.tools ?? []).map((tool) => tool.name));
      assert.deepEqual(
        [...DELEGATION_RESERVED_TOOLS].filter((name) => registered.has(name)).toSorted(),
        ["phoenix_queue_wakeup", "phoenix_sync_staging", "subagent_continue"],
      );
    });
  });

  it("names tools that some extension actually registers (`cron_add` comes from cron.ts)", () => {
    const srcDir = join(repoRoot, "packages", "agent", "src");
    const declared = new Set<string>();
    for (const entry of readdirSync(srcDir, { recursive: true, encoding: "utf8" })) {
      if (!entry.endsWith(".ts")) continue;
      const source = readFileSync(join(srcDir, entry), "utf8");
      for (const match of source.matchAll(/name:\s*"([a-z0-9_]+)",/g)) {
        if (match[1] !== undefined) declared.add(match[1]);
      }
    }
    for (const name of DELEGATION_RESERVED_TOOLS) {
      assert.ok(declared.has(name), `${name} is reserved but no tool declares that name`);
    }
  });
});

const WORKER_CONVERSATION = 4242;

function apiFor(conversationId: number, sessions: Record<string, SessionRecord> | undefined) {
  return {
    conversationId,
    snapshot: async (doc: unknown) => {
      // Every worker conversation has role "owner" too — that is why the gate asks about the
      // session *kind* instead (#114), and why this fake must not distinguish on role.
      if (doc === ConversationRoleDoc) return { role: "owner", userId: 11_111 };
      if (doc === SessionsDoc) return sessions === undefined ? null : { sessions };
      return null;
    },
  };
}

const workerSessions = {
  "agent:main:subagent-worker": {
    conversationId: WORKER_CONVERSATION,
    kind: "worker",
  } as unknown as SessionRecord,
};

describe("the tool gate blocks a delegated worker, not the owner (#114 review P1-1)", () => {
  type Handler = (
    call: { name: string; arguments: Record<string, unknown> },
    api: unknown,
    context: never,
  ) => Promise<{ block?: string; arguments?: Record<string, unknown> } | undefined>;

  function gateFor(extension: ReturnType<typeof createPhoenixExtension>): Handler {
    const group = (extension.hooks ?? [])[0] as { handlers?: { beforeTool?: Handler } } | undefined;
    const beforeTool = group?.handlers?.beforeTool;
    assert.ok(beforeTool !== undefined, "the extension must register a beforeTool gate");
    return beforeTool;
  }

  it("blocks every reserved tool for a worker conversation", async () => {
    await withExtension(async (extension) => {
      const beforeTool = gateFor(extension);
      const api = apiFor(WORKER_CONVERSATION, workerSessions);
      for (const name of DELEGATION_RESERVED_TOOLS) {
        const result = await beforeTool({ name, arguments: {} }, api, undefined as never);
        assert.ok(result?.block !== undefined, `${name} must be blocked for a worker`);
        assert.match(result.block, /reserved for the main session/);
      }
    });
  });

  it("still allows a tool from the same split module for that worker", async () => {
    await withExtension(async (extension) => {
      const beforeTool = gateFor(extension);
      const api = apiFor(WORKER_CONVERSATION, workerSessions);
      // `phoenix_status` was extracted into `tools/deploy.ts` next to `phoenix_sync_staging`;
      // the split must not have made the gate swallow the module's other tools.
      const result = await beforeTool(
        { name: "phoenix_status", arguments: {} },
        api,
        undefined as never,
      );
      assert.equal(result, undefined);
    });
  });

  it("does not gate the reserved names for the owner conversation", async () => {
    await withExtension(async (extension) => {
      const beforeTool = gateFor(extension);
      const api = apiFor(0, workerSessions);
      for (const name of DELEGATION_RESERVED_TOOLS) {
        const result = await beforeTool({ name, arguments: {} }, api, undefined as never);
        assert.equal(result, undefined, `${name} must stay available to the owner`);
      }
    });
  });
});
