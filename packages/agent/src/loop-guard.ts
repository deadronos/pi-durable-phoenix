import {
  defineExtension,
  hook,
  ToolTask,
  type ToolExecutionResult,
} from "@earendil-works/pi-durable";
import {
  describeLoopGuard,
  LoopGuard,
  resolveLoopGuardConfig,
  type LoopGuardConfig,
} from "@pi-phoenix/core";
import type { PhoenixConfigStore } from "@pi-phoenix/core";

/** Text of a tool result, as the model will see it: text parts concatenated. */
function resultText(result: { output?: unknown }): string {
  const output = result.output;
  if (typeof output === "string") return output;
  if (!Array.isArray(output)) return "";
  return output
    .map((part) => {
      if (typeof part === "string") return part;
      const text = (part as { text?: unknown }).text;
      return typeof text === "string" ? text : "";
    })
    .join("\n");
}

function withNudge(
  result: { output?: ToolExecutionResult["output"] },
  nudge: string,
): ToolExecutionResult {
  const output = result.output;
  if (output === undefined) return { ...result, output: [{ type: "text", text: nudge.trim() }] };
  // The result's `output` is an array of content parts; append the nudge as its own part so the
  // model sees it as an addition rather than a rewrite of the tool's own text.
  return { ...result, output: [...output, { type: "text", text: nudge.trim() }] };
}

/**
 * Loop guard (#70): nudges a repeated identical tool call at `softAfter` and blocks it at
 * `hardAfter`. Only model-issued calls are counted — a nested call carries `parent` and belongs to
 * the code-mode script that made it. Config is read per call, so `tools.loopGuard` is hot.
 */
export function createLoopGuardExtension(configStore: PhoenixConfigStore): {
  extension: ReturnType<typeof defineExtension>;
  stats: () => { soft: number; hard: number } | null;
} {
  let guard = new LoopGuard();
  let guardConfig: LoopGuardConfig | undefined;

  const current = (): LoopGuard => {
    const raw = configStore.get().tools.loopGuard;
    if (raw === undefined) return guard;
    const resolved = resolveLoopGuardConfig(raw);
    if (
      guardConfig === undefined ||
      resolved.softAfter !== guardConfig.softAfter ||
      resolved.hardAfter !== guardConfig.hardAfter ||
      resolved.ignore.join(",") !== guardConfig.ignore.join(",")
    ) {
      guardConfig = resolved;
      guard = new LoopGuard(resolved);
    }
    return guard;
  };

  const extension = defineExtension({
    name: "phoenix-loop-guard",
    hooks: [
      hook(ToolTask, {
        beforeTool: (call) => {
          // Nested calls belong to the script that made them; the guard watches the model.
          if (call.parent !== undefined) return undefined;
          const verdict = current().begin(call.name, call.arguments);
          if (verdict.action === "block") return { block: verdict.reason };
          return undefined;
        },
        afterTool: (call, result) => {
          if (call.parent !== undefined) return result;
          const settled = current().settle(call.name, call.arguments, resultText(result));
          if (settled.nudge === null) return result;
          return withNudge(result, settled.nudge);
        },
      }),
    ],
  });

  return {
    extension,
    stats: () => {
      const stats = current().stats();
      return describeLoopGuard(stats) === null ? null : stats;
    },
  };
}
