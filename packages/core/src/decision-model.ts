import { redactText } from "./redact.ts";

export interface DecisionRequest<T extends string> {
  task: string;
  choices: readonly T[];
  context: Record<string, unknown>;
  fallback: T;
  timeoutMs?: number;
}

export interface DecisionResult<T extends string> {
  choice: T;
  confidence?: number;
  reason?: string;
  source: "model" | "fallback";
  latencyMs: number;
}

export interface DecisionHealth {
  ok: boolean;
  latencyMs: number;
  error?: string;
}

export interface DecisionModel {
  readonly id: string;
  decide<T extends string>(request: DecisionRequest<T>): Promise<DecisionResult<T>>;
  health(): Promise<DecisionHealth>;
}

export interface DecisionProvider {
  readonly id: string;
  classify(
    request: Pick<DecisionRequest<string>, "task" | "choices" | "context">,
    signal: AbortSignal,
  ): Promise<unknown>;
  probe(signal: AbortSignal): Promise<boolean>;
}

export interface DecisionModelStatus {
  provider: string;
  healthy: boolean;
  hits: number;
  fallbacks: number;
  latencyMs: number | null;
}

async function withDeadline<T>(
  timeoutMs: number,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new Error("Decision deadline exceeded"));
      }, timeoutMs);
    });
    return await Promise.race([deadline, run(controller.signal)]);
  } finally {
    clearTimeout(timer);
  }
}

function redactContext(value: unknown): unknown {
  if (typeof value === "string") return redactText(value);
  if (Array.isArray(value)) return value.map(redactContext);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [redactText(key), redactContext(item)]),
  );
}

function asConfidence(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1
    ? value
    : undefined;
}

/**
 * `confidenceThreshold` upgrades "caller-defined fallback" from *error* to *uncertainty* (#135):
 * below the threshold (or with no confidence reported while one is set) the caller's fallback is
 * returned instead of a guess. Zero disables the gate, so existing providers behave unchanged.
 */
export function createDecisionModel(
  provider: DecisionProvider,
  timeoutMs = 1500,
  confidenceThreshold = 0,
): DecisionModel {
  const threshold = Math.min(1, Math.max(0, confidenceThreshold));
  return {
    id: provider.id,
    async decide<T extends string>(request: DecisionRequest<T>): Promise<DecisionResult<T>> {
      const start = performance.now();
      const elapsed = () => Math.round(performance.now() - start);
      try {
        const requested = request.timeoutMs;
        const budget =
          requested !== undefined && Number.isFinite(requested) && requested > 0
            ? Math.min(timeoutMs, requested)
            : timeoutMs;
        const raw = await withDeadline(budget, (signal) =>
          provider.classify(
            {
              task: request.task,
              choices: request.choices,
              context: redactContext(request.context) as Record<string, unknown>,
            },
            signal,
          ),
        );
        if (typeof raw === "object" && raw !== null && "choice" in raw) {
          const choice = request.choices.find((candidate) => candidate === raw.choice);
          if (choice !== undefined) {
            const confidence = asConfidence("confidence" in raw ? raw.confidence : undefined);
            if (threshold > 0) {
              if (confidence === undefined) {
                return {
                  choice: request.fallback,
                  source: "fallback",
                  latencyMs: elapsed(),
                  reason: `confidence missing, threshold ${threshold.toFixed(2)}`,
                };
              }
              if (confidence < threshold) {
                return {
                  choice: request.fallback,
                  confidence,
                  source: "fallback",
                  latencyMs: elapsed(),
                  reason: `confidence ${confidence.toFixed(2)} below ${threshold.toFixed(2)} (model said ${choice})`,
                };
              }
            }
            const reason = "reason" in raw ? raw.reason : undefined;
            return {
              choice,
              source: "model",
              latencyMs: elapsed(),
              ...(confidence === undefined ? {} : { confidence }),
              ...(typeof reason === "string" ? { reason: redactText(reason).slice(0, 300) } : {}),
            };
          }
        }
      } catch {
        // Network errors, parsing failures and deadlines all use the caller's policy.
      }
      return { choice: request.fallback, source: "fallback", latencyMs: elapsed() };
    },
    async health() {
      const start = performance.now();
      const elapsed = () => Math.round(performance.now() - start);
      try {
        const ok = await withDeadline(timeoutMs, (signal) => provider.probe(signal));
        return ok
          ? { ok, latencyMs: elapsed() }
          : { ok, latencyMs: elapsed(), error: "Model unavailable" };
      } catch {
        return { ok: false, latencyMs: elapsed(), error: "Model unavailable" };
      }
    },
  };
}

export function describeDecisionModel(status: DecisionModelStatus): string {
  const latency = status.latencyMs === null ? "" : `, latest ${String(status.latencyMs)} ms`;
  return `${status.provider} · ${status.healthy ? "ready" : "unavailable"} · ${String(status.hits)} model / ${String(status.fallbacks)} fallback${latency}`;
}
