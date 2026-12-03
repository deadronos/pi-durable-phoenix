import {
  CompactionTask,
  defineExtension,
  defineTool,
  hook,
  ROOT_CONVERSATION_ID,
} from "@earendil-works/pi-durable";
import { int, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import type { MemoryManager } from "@pi-phoenix/core";

export function createMemoryExtension(memoryManager: MemoryManager) {
  const memorySearch = defineTool({
    name: "memory_search",
    description:
      "Search long-term MEMORY.md and daily memory/YYYY-MM-DD.md logs using SQLite FTS5 full-text search.",
    parameters: obj({
      query: str({ description: "Keywords or topic to search for in memory." }),
      limit: opt(int({ minimum: 1, maximum: 25 })),
    }),
    replay: "safe",
    execute: async (args) => {
      const hits = memoryManager.search(args.query, args.limit ?? 8);
      if (hits.length === 0) {
        return { output: [{ type: "text", text: "No memory matches found." }] };
      }
      const formatted = hits.map((h) => `• ${h.path} (${h.heading}):\n  ${h.snippet}`).join("\n\n");
      return { output: [{ type: "text", text: formatted }] };
    },
  });

  const memoryWrite = defineTool({
    name: "memory_write",
    description:
      "Persist a durable note to daily memory (memory/YYYY-MM-DD.md) or evergreen long-term memory (MEMORY.md).",
    parameters: obj({
      content: str({ description: "Fact, decision, or note to remember." }),
      target: opt(oneOf(["daily", "long_term"])),
      heading: opt(str({ description: "Optional markdown heading for the note." })),
    }),
    execute: async (args) => {
      const saved = memoryManager.writeNote({
        content: args.content,
        target: args.target,
        heading: args.heading,
      });
      return {
        output: [{ type: "text", text: `Saved note to ${saved.relativePath}.` }],
      };
    },
  });

  const memoryRead = defineTool({
    name: "memory_read",
    description:
      'Read lines from MEMORY.md or a daily file like "memory/2026-11-30.md". Leave path empty to list available memory files.',
    parameters: obj({
      path: opt(str({ description: 'Memory path ("MEMORY.md" or "memory/YYYY-MM-DD.md").' })),
      offset: opt(int({ minimum: 1 })),
      limit: opt(int({ minimum: 1, maximum: 500 })),
    }),
    replay: "safe",
    execute: async (args) => {
      if (!args.path) {
        const files = memoryManager.listFiles();
        return {
          output: [
            {
              type: "text",
              text: files.length > 0 ? files.join("\n") : "No memory files created yet.",
            },
          ],
        };
      }
      const res = memoryManager.readNote(args.path, args.offset ?? 1, args.limit ?? 200);
      return { output: [{ type: "text", text: res.text }] };
    },
  });

  return defineExtension({
    name: "phoenix-memory",
    tools: [memorySearch, memoryWrite, memoryRead],
    hooks: [
      hook(CompactionTask, {
        beforeCompact: async (compaction, api, context) => {
          if (api.conversationId !== ROOT_CONVERSATION_ID) {
            return undefined;
          }
          const memoKey = `memory_flush:${compaction.firstKept}:${compaction.entries.length}`;
          const flushed = await api.memo<boolean>(memoKey, context);
          if (flushed) return undefined;

          const noteLines = [
            `Compacted ${compaction.entries.length} entries (reason=${compaction.reason}, firstKept=${compaction.firstKept}).`,
          ];
          if (compaction.instructions) {
            noteLines.push(`Instructions: ${compaction.instructions}`);
          }
          memoryManager.writeNote({
            target: "daily",
            heading: "Pre-Compaction Checkpoint",
            content: noteLines.join(" "),
          });
          await api.memo(memoKey, true, context);
          return undefined;
        },
      }),
    ],
  });
}
