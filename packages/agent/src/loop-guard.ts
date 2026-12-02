import {
  defineExtension,
  hook,
  ToolTask,
  type ToolExecutionResult,
} from "@earendil-works/pi-durable";
import {
  describeLoopGuard,
  LoopGuardSet,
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
 *
 * State is per conversation (#113): the extension instance is shared by every conversation in the
 * process, so a single run counter let one session's repeats trip another session's guard.
 */
export function createLoopGuardExtension(configStore: PhoenixConfigStore): {
  extension: ReturnType<typeof defineExtension>;
  stats: () => { soft: number; hard: number } | null;
} {
  const guards = new LoopGuardSet();
  let guardConfig: LoopGuardConfig | undefined;

  const current = (): LoopGuardSet => {
    const raw = configStore.get().tools.loopGuard;
    const resolved = resolveLoopGuardConfig(raw);
    if (
      guardConfig === undefined ||
      resolved.softAfter !== guardConfig.softAfter ||
      resolved.hardAfter !== guardConfig.hardAfter ||
      resolved.ignore.join(",") !== guardConfig.ignore.join(",")
    ) {
      guardConfig = resolved;
      // In place: a config edit must not reset the run in progress nor the trigger totals.
      guards.configure(resolved);
    }
    return guards;
  };

  const extension = defineExtension({
    name: "phoenix-loop-guard",
    hooks: [
      hook(ToolTask, {
        beforeTool: (call, api) => {
          // Nested calls belong to the script that made them; the guard watches the model.
          if (call.parent !== undefined) return undefined;
          const verdict = current().begin(String(api.conversationId), call.name, call.arguments);
          if (verdict.action === "block") return { block: verdict.reason };
          return undefined;
        },
        afterTool: (call, result, api) => {
          if (call.parent !== undefined) return result;
          const settled = current().settle(
            String(api.conversationId),
            call.name,
            call.arguments,
            resultText(result),
          );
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
