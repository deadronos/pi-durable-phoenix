import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai/models";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai/models";
import type { CodemodeSandbox } from "@earendil-works/pi-codemode";
import {
  defineExtension,
  type Extension,
  type Harness,
  hook,
  ToolTask,
} from "@earendil-works/pi-durable";
import {
  describeCompaction,
  describeLoopGuard,
  describeToolUsage,
  type PhoenixBehaviorConfig,
  type PhoenixConfigStore,
  resolveCompactionSettings,
  resolveThinkingLevel,
  serialised,
  summarizeToolUsage,
  type ThinkingResolution,
  type ToolExposurePolicy,
  ToolUsageDoc,
  type ToolUsageState,
} from "@pi-phoenix/core";
import type { createLoopGuardExtension } from "../loop-guard.ts";
import type { HotZone } from "../hotzone.ts";
import type { PhoenixRuntime } from "../runtime.ts";
import { describeToolPolicy } from "../tools/index.ts";
import type { buildPhoenixRegistry } from "../tools/index.ts";

/**
 * Model selection, compaction status and the tool surface (`/status`, `phoenix_status`, the role
 * gate's name classification). Moved verbatim out of the factory (#122 criterion 3).
 */
export function resolveModelThinking(
  behavior: PhoenixBehaviorConfig,
  models: Models,
): ThinkingResolution {
  const provider = behavior.model.provider;
  const modelId = behavior.model.modelId;
  const model = models.getModel(provider, modelId);
  const supported =
    model === undefined
      ? []
      : (getSupportedThinkingLevels(model) as ThinkingResolution["supported"]);
  return resolveThinkingLevel(behavior.model.thinkingLevel, supported);
}

export function createToolingApi(deps: {
  configStore: PhoenixConfigStore;
  models: Models;
  harness: Harness;
  registry: ReturnType<typeof buildPhoenixRegistry>;
  toolPolicy: () => ToolExposurePolicy;
  codemodeSandbox: CodemodeSandbox | undefined;
  loopGuard: ReturnType<typeof createLoopGuardExtension>;
  toolCounters: ToolUsageState;
  hotZone: HotZone;
}): Pick<
  PhoenixRuntime,
  | "thinking"
  | "loopGuardStats"
  | "toolUsage"
  | "toolExposure"
  | "hotZoneStatus"
  | "reloadHotZone"
  | "compactionStatus"
> {
  const { configStore, models, harness, registry, toolPolicy, codemodeSandbox, loopGuard } = deps;
  const { toolCounters, hotZone } = deps;
  return {
    thinking() {
      return resolveModelThinking(configStore.get(), models);
    },

    loopGuardStats() {
      return loopGuard.stats();
    },

    async toolUsage() {
      // The durable doc holds the lifetime counts; the in-memory map holds what this process has
      // seen since the last flush, so the two add up (#113).
      const stored = await harness.snapshot(ToolUsageDoc, BACKGROUND_CONTEXT);
      const merged: ToolUsageState = {
        calls: { ...stored?.calls },
        nested: { ...stored?.nested },
        updatedAt: 0,
      };
      for (const [name, count] of Object.entries(toolCounters.calls)) {
        merged.calls[name] = (merged.calls[name] ?? 0) + count;
      }
      for (const [name, count] of Object.entries(toolCounters.nested)) {
        merged.nested[name] = (merged.nested[name] ?? 0) + count;
      }
      const parts = [
        describeToolUsage(summarizeToolUsage(merged)),
        loopGuard.stats() === null
          ? null
          : describeLoopGuard(loopGuard.stats() ?? { soft: 0, hard: 0 }),
      ].filter((part): part is string => part !== null);
      return parts.length === 0 ? null : parts.join(" · ");
    },

    toolExposure() {
      const exposure = describeToolPolicy(registry.snapshot().installed(), toolPolicy());
      return {
        ...exposure,
        codemode: codemodeSandbox !== undefined,
        // Every name the registry holds, whatever the exposure policy did with it: the role gate
        // classifies names, not exposures, so a tool removed from the model surface is still a name
        // a conversation could reach through `codemode` (#114).
        names: [
          ...new Set([...exposure.offered, ...exposure.deferred, ...exposure.removed]),
        ].toSorted(),
      };
    },

    hotZoneStatus() {
      return hotZone.status();
    },

    reloadHotZone(force = false) {
      return hotZone.reload(force);
    },

    compactionStatus() {
      const behavior = configStore.get();
      const model = models.getModel(behavior.model.provider, behavior.model.modelId);
      return describeCompaction(
        resolveCompactionSettings(behavior.harness.compaction, model?.contextWindow ?? 0),
      );
    },
  };
}

/**
 * The tool-call counters (#66/#113): `beforeTool` increments an in-memory delta, the 60 s heartbeat
 * pass commits it and subtracts exactly what it wrote. One flush at a time — the tick and `close()`
 * can overlap, and both snapshotting the same delta would inflate a lifetime total (#113 review).
 */
export function createToolUsageWriter(deps: {
  harness: Harness;
  loopGuard: ReturnType<typeof createLoopGuardExtension>;
  toolCounters: ToolUsageState;
}): { flush: () => Promise<void> } {
  const { harness, loopGuard, toolCounters } = deps;

  const flushPendingToolUsage = async (): Promise<void> => {
    if (toolCounters.updatedAt === 0) return;
    // #113: the counters in memory are *deltas since the last flush*. Overwriting the doc with them
    // erased every persisted count on restart (one `read` after a boot reset 412 to 1).
    const pending = {
      calls: { ...toolCounters.calls },
      nested: { ...toolCounters.nested },
      updatedAt: toolCounters.updatedAt,
    };
    await harness.commit(async (tx) => {
      const doc = await tx.doc(ToolUsageDoc);
      for (const [name, count] of Object.entries(pending.calls)) {
        doc.calls[name] = (doc.calls[name] ?? 0) + count;
      }
      for (const [name, count] of Object.entries(pending.nested)) {
        doc.nested[name] = (doc.nested[name] ?? 0) + count;
      }
      const guardStats = loopGuard.stats();
      if (guardStats !== null) doc.guards = guardStats;
      doc.updatedAt = pending.updatedAt;
    }, BACKGROUND_CONTEXT);
    // Only now drop what was written: a tool call that landed during the commit stays pending, and a
    // failed commit leaves everything pending for the next pass instead of losing it.
    for (const [name, count] of Object.entries(pending.calls)) {
      const left = (toolCounters.calls[name] ?? 0) - count;
      if (left > 0) toolCounters.calls[name] = left;
      else delete toolCounters.calls[name];
    }
    for (const [name, count] of Object.entries(pending.nested)) {
      const left = (toolCounters.nested[name] ?? 0) - count;
      if (left > 0) toolCounters.nested[name] = left;
      else delete toolCounters.nested[name];
    }
    toolCounters.updatedAt =
      Object.keys(toolCounters.calls).length + Object.keys(toolCounters.nested).length === 0
        ? 0
        : Date.now();
  };

  return { flush: serialised(flushPendingToolUsage) };
}

/**
 * Counts top-level and nested tool calls in memory so they can be flushed on the 60 s heartbeat
 * pass instead of committing on every tool invocation (#66).
 */
export function createToolUsageExtension(toolCounters: ToolUsageState): Extension {
  return defineExtension({
    name: "phoenix-tool-usage",
    hooks: [
      hook(ToolTask, {
        beforeTool: (call) => {
          const bucket = call.parent === undefined ? toolCounters.calls : toolCounters.nested;
          bucket[call.name] = (bucket[call.name] ?? 0) + 1;
          toolCounters.updatedAt = Date.now();
          return undefined;
        },
      }),
    ],
  });
}
