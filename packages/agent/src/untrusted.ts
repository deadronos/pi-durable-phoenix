import {
  defineExtension,
  hook,
  ToolTask,
  type ToolExecutionResult,
} from "@earendil-works/pi-durable";
import {
  isUntrustedCall,
  markUntrusted,
  resolveUntrustedPolicy,
  UNTRUSTED_INSTRUCTION,
  type UntrustedPolicy,
} from "@pi-phoenix/core";
import type { PhoenixConfigStore } from "@pi-phoenix/core";

/** Concatenated text parts of a tool result, which is what the model will read. */
function textParts(result: ToolExecutionResult): string {
  const output = result.output;
  if (output === undefined) return "";
  return output
    .map((part) => ("text" in part && typeof part.text === "string" ? part.text : ""))
    .join("\n");
}

/**
 * Fence tool output that came from outside this process (#61).
 *
 * The mechanism is pi-durable's own: an `afterTool` hook may replace the result, and the call carries
 * the tool name plus its arguments. Upstream has no untrusted-content facility (checked), so the fence
 * itself lives in `@pi-phoenix/core` and is applied here for every tool the policy names.
 *
 * A result keeps its non-text parts untouched; only the text the model reads is fenced.
 */
export function createUntrustedExtension(configStore: PhoenixConfigStore): {
  extension: ReturnType<typeof defineExtension>;
  instruction: string;
} {
  const policy = (): UntrustedPolicy => resolveUntrustedPolicy(configStore.get().tools.untrusted);

  const extension = defineExtension({
    name: "phoenix-untrusted",
    hooks: [
      hook(ToolTask, {
        afterTool: (call, result) => {
          const current = policy();
          if (!isUntrustedCall(call.name, call.arguments, current)) return result;
          const text = textParts(result);
          if (text.trim() === "") return result;
          const source =
            typeof (call.arguments as { url?: unknown } | null)?.url === "string"
              ? (call.arguments as { url: string }).url
              : undefined;
          const fenced = markUntrusted(
            text,
            source === undefined ? { tool: call.name } : { tool: call.name, source },
            current,
          );
          const nonText = (result.output ?? []).filter(
            (part) => !("text" in part && typeof part.text === "string"),
          );
          return { ...result, output: [{ type: "text", text: fenced }, ...nonText] };
        },
      }),
    ],
    sections: [
      {
        key: "phoenix-untrusted",
        render: () => UNTRUSTED_INSTRUCTION,
      },
    ],
  });

  return { extension, instruction: UNTRUSTED_INSTRUCTION };
}
