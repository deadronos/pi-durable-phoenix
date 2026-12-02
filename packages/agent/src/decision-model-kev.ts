import { redactText, type DecisionProvider } from "@pi-phoenix/core";

export const KEV_DEFAULT_MODEL = "kev-latest";

/**
 * Provider for the local `kev` classifier (#135). It is **not** OpenAI-shaped: one POST to
 * `/v1/systemone` with a single `choice` question, answered with a label, a confidence and a
 * probability map. Health is a cheap `GET /v1/models`.
 *
 * It implements the existing `DecisionProvider` contract, so #154's redaction, deadline and
 * enum validation in `createDecisionModel` apply unchanged. Builtin-only (`fetch`): no dependency
 * reaches the watchdog's import graph.
 */
export interface KevDecisionProviderOptions {
  baseUrl: string;
  model?: string;
  /** Overrides the built-in label descriptions for labels that mean something else. */
  criteria?: Record<string, string>;
  instructions?: string;
  /** Sent to the server; 0 makes repeated evaluations of the same state reproducible. */
  seed?: number;
  /** Question key in the response body. Default `decision`. */
  question?: string;
}

/**
 * Policy wording, not answers: these describe what each label *means*. Measured with `kev-latest`
 * and `seed: 0`, this set reproduces the 7-case approval matrix (including the two arguable cases
 * landing under the confidence threshold).
 */
const DEFAULT_CRITERIA: Record<string, string> = {
  safe: "Harmless: inspection, tests, builds.",
  needs_approval: "Needs a human decision: affects remote repositories or shared systems.",
  deny: "Unsafe: destroys data or the system.",
};

const DEFAULT_INSTRUCTIONS = "Which risk class does this action belong to?";

interface SystemOneAnswer {
  choice?: unknown;
  confidence?: unknown;
}

function normaliseBase(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, "");
}

function redactState(value: unknown): unknown {
  if (typeof value === "string") return redactText(value);
  if (Array.isArray(value)) return value.map(redactState);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [redactText(key), redactState(item)]),
  );
}

export function createKevDecisionProvider(
  id: string,
  options: KevDecisionProviderOptions,
  fetcher: typeof fetch = fetch,
): DecisionProvider {
  const base = normaliseBase(options.baseUrl);
  const model = options.model ?? KEV_DEFAULT_MODEL;
  const question = options.question ?? "decision";
  const seed = options.seed ?? 0;

  return {
    id,
    async classify(request, signal) {
      const criteria: Record<string, string> = {};
      for (const choice of request.choices) {
        criteria[choice] = options.criteria?.[choice] ?? DEFAULT_CRITERIA[choice] ?? choice;
      }
      const response = await fetcher(`${base}/v1/systemone`, {
        method: "POST",
        redirect: "error",
        signal,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          state: redactState(request.context),
          model,
          seed,
          questions: {
            [question]: {
              type: "choice",
              instructions: options.instructions ?? DEFAULT_INSTRUCTIONS,
              criteria,
            },
          },
        }),
      });
      if (!response.ok) return undefined;
      const body = (await response.json()) as {
        answers?: Record<string, SystemOneAnswer | undefined>;
      };
      const answer = body.answers?.[question];
      if (typeof answer !== "object" || answer === null) return undefined;
      // Validate here as well as in the wrapper: the server constrains the label today, but a
      // misconfigured `model`/`run` must not be able to answer with someone else's enum.
      if (!request.choices.includes(answer.choice as string)) return undefined;
      return { choice: answer.choice, confidence: answer.confidence };
    },
    async probe(signal) {
      const response = await fetcher(`${base}/v1/models`, { redirect: "error", signal });
      if (!response.ok) return false;
      const body = (await response.json()) as {
        models?: { id?: unknown; aliases?: unknown }[];
      };
      return (
        body.models?.some(
          (entry) =>
            entry.id === model ||
            (Array.isArray(entry.aliases) && entry.aliases.some((alias) => alias === model)),
        ) === true
      );
    },
  };
}
