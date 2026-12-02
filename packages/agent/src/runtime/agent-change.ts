import type { AgentChange } from "@earendil-works/pi-durable";
import type { PhoenixBehaviorConfig, UserRole } from "@pi-phoenix/core";

/**
 * The agent change applied before every turn: model, thinking level, cwd and max turns, resolved
 * from the hot-reloaded behaviour config (#122 criterion 3, split out of `runtime.ts`).
 */
export function buildConversationAgentChange(
  behavior: PhoenixBehaviorConfig,
  cwd: string,
  role: UserRole,
  userMaxTurns?: number,
): AgentChange {
  const effectiveMaxTurns =
    userMaxTurns ?? behavior.harness.maxTurns ?? (role === "guest" ? 5 : null);

  return {
    model: { provider: behavior.model.provider, modelId: behavior.model.modelId },
    thinkingLevel: behavior.model.thinkingLevel ?? null,
    cwd,
    maxTurns: effectiveMaxTurns,
  };
}
