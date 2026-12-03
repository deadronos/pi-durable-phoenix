import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { type ConversationId, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { createMemoryExtension } from "@pi-phoenix/memory/extension";
import { MemoryManager } from "@pi-phoenix/memory/storage";

const BACKGROUND_CONTEXT = {};

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "phoenix-memory-ext-"));
  const dataDir = join(dir, "data");
  const memoryDir = join(dir, "memory");
  const longTerm = join(dir, "MEMORY.md");
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(memoryDir, { recursive: true });
  const manager = new MemoryManager({
    dataDir,
    memoryDir,
    getLongTermMemoryPath: () => longTerm,
  });
  return {
    dir,
    manager,
    extension: createMemoryExtension(manager),
    cleanup: () => {
      manager.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function getTool(extension: ReturnType<typeof createMemoryExtension>, name: string) {
  const tool = (extension.tools ?? []).find((entry) => entry.name === name);
  assert.ok(tool !== undefined, `Expected tool ${name} to be registered`);
  return tool as {
    name: string;
    replay?: string;
    execute: (
      args: Record<string, unknown>,
      api: unknown,
      context: unknown,
    ) => Promise<{ output: { type: string; text: string }[] }>;
  };
}

describe("memory Pi Durable extension (#207)", () => {
  it("registers the expected extension name, tool names, and replay policy", () => {
    const f = fixture();
    try {
      assert.equal(f.extension.name, "phoenix-memory");
      assert.deepEqual(
        (f.extension.tools ?? []).map((tool) => tool.name),
        ["memory_search", "memory_write", "memory_read"],
      );
      assert.equal(getTool(f.extension, "memory_search").replay, "safe");
      assert.equal(getTool(f.extension, "memory_write").replay, undefined);
      assert.equal(getTool(f.extension, "memory_read").replay, "safe");
    } finally {
      f.cleanup();
    }
  });

  it("writes, recalls, lists, and reads notes through the memory tools", async () => {
    const f = fixture();
    try {
      const writeTool = getTool(f.extension, "memory_write");
      const searchTool = getTool(f.extension, "memory_search");
      const readTool = getTool(f.extension, "memory_read");

      const emptyList = await readTool.execute({}, {}, BACKGROUND_CONTEXT);
      assert.equal(emptyList.output[0]?.text, "No memory files created yet.");

      const writeRes = await writeTool.execute(
        {
          target: "long_term",
          heading: "Deployment",
          content: "Blue/Green slots preserve rollback safety.",
        },
        {},
        BACKGROUND_CONTEXT,
      );
      assert.equal(writeRes.output[0]?.text, "Saved note to MEMORY.md.");

      const searchRes = await searchTool.execute(
        { query: "rollback safety" },
        {},
        BACKGROUND_CONTEXT,
      );
      assert.match(
        searchRes.output[0]?.text ?? "",
        /MEMORY\.md \(Deployment \(\d{2}:\d{2} UTC\)\)/,
      );
      assert.match(searchRes.output[0]?.text ?? "", /rollback/);

      const missRes = await searchTool.execute(
        { query: "nonexistent-xyz" },
        {},
        BACKGROUND_CONTEXT,
      );
      assert.equal(missRes.output[0]?.text, "No memory matches found.");

      const listRes = await readTool.execute({}, {}, BACKGROUND_CONTEXT);
      assert.equal(listRes.output[0]?.text, "MEMORY.md");

      const readRes = await readTool.execute(
        { path: "MEMORY.md", offset: 1, limit: 20 },
        {},
        BACKGROUND_CONTEXT,
      );
      assert.match(readRes.output[0]?.text ?? "", /Blue\/Green slots/);
    } finally {
      f.cleanup();
    }
  });

  it("writes a memoized pre-compaction checkpoint only for the root conversation", async () => {
    const f = fixture();
    try {
      const hookEntry = f.extension.hooks?.[0] as
        | {
            handlers?: {
              beforeCompact?: (
                compaction: {
                  firstKept: number;
                  entries: unknown[];
                  reason: string;
                  instructions?: string;
                },
                api: {
                  conversationId: ConversationId;
                  memo: <T>(key: string, valueOrContext?: T, context?: unknown) => Promise<T>;
                },
                context: unknown,
              ) => Promise<undefined>;
            };
          }
        | undefined;
      const beforeCompact = hookEntry?.handlers?.beforeCompact;
      assert.ok(beforeCompact !== undefined, "Expected CompactionTask.beforeCompact hook");

      const memos = new Map<string, unknown>();
      const makeApi = (conversationId: ConversationId) => ({
        conversationId,
        memo: async <T>(key: string, valueOrContext?: T, context?: unknown): Promise<T> => {
          if (context !== undefined) {
            memos.set(key, valueOrContext);
            return valueOrContext as T;
          }
          return memos.get(key) as T;
        },
      });

      // Subagent conversation: ignored.
      await beforeCompact(
        { firstKept: 10, entries: [1, 2, 3], reason: "threshold" },
        makeApi(2 as ConversationId),
        BACKGROUND_CONTEXT,
      );
      assert.deepEqual(f.manager.listFiles(), []);

      // Root conversation: writes checkpoint once and memoizes.
      const rootApi = makeApi(ROOT_CONVERSATION_ID);
      const compaction = {
        firstKept: 12,
        entries: [1, 2, 3, 4],
        reason: "threshold",
        instructions: "Keep active deploy state",
      };
      await beforeCompact(compaction, rootApi, BACKGROUND_CONTEXT);
      await beforeCompact(compaction, rootApi, BACKGROUND_CONTEXT);

      const files = f.manager.listFiles();
      assert.equal(files.length, 1);
      const dailyPath = files[0];
      assert.ok(dailyPath !== undefined);
      const text = f.manager.readNote(dailyPath, 1, 100).text;
      const occurrences = text.match(/Pre-Compaction Checkpoint/g) ?? [];
      assert.equal(occurrences.length, 1, "memoized replay must not write duplicate checkpoints");
      assert.match(text, /Compacted 4 entries \(reason=threshold, firstKept=12\)\./);
      assert.match(text, /Instructions: Keep active deploy state/);
    } finally {
      f.cleanup();
    }
  });
});
