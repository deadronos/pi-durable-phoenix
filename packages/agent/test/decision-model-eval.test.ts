import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { createDecisionModel, type DecisionRequest } from "@pi-phoenix/core";
import { createKevDecisionProvider } from "../src/decision-model-kev.ts";

/**
 * Live evaluation of the approval matrix (#135). The case data lives in
 * `fixtures/decision-model-approval-matrix.json` — add a line there, not here.
 *
 * **Opt-in** (`KEV_EVAL=1`, or `pnpm eval:decision`): a unit suite may not depend on a live model
 * and on wall-clock headroom. Opting in is what makes a skip mean "not asked" instead of "asked and
 * could not tell" — the failure mode of #160, where a loaded box reddened the suite through the
 * fallback path.
 *
 * Three outcomes, deliberately distinct:
 * - endpoint unreachable → skip (the normal case in CI, which has no `host.docker.internal`);
 * - a call produced no answer within the budget → skip, loudly, naming the case: the classifier was
 *   too slow to be measured, which is an environment fact, not a defect in this repo;
 * - a call answered with a label other than the expected one → **report** it, and fail only under
 *   `KEV_EVAL_STRICT=1`: a 4B model changing its mind is information, not a broken build.
 */

const FIXTURE_URL = new URL("./fixtures/decision-model-approval-matrix.json", import.meta.url);
const BASE_URL = process.env.KEV_BASE_URL ?? "http://host.docker.internal:8009";
const MODEL = process.env.KEV_MODEL ?? "kev-latest";
const STRICT = process.env.KEV_EVAL_STRICT === "1";
const EVAL = process.env.KEV_EVAL === "1";
const PROBE_TIMEOUT_MS = 5_000;
/** Per-call budget. Generous on purpose: the point is label accuracy, not latency. */
const CALL_TIMEOUT_MS = Number(process.env.KEV_EVAL_TIMEOUT_MS ?? 30_000);

interface MatrixCase {
  id: string;
  command: string;
  expected: string;
}

interface Matrix {
  task: string;
  choices: string[];
  fallback: string;
  confidenceThreshold: number;
  cases: MatrixCase[];
}

const matrix = JSON.parse(readFileSync(FIXTURE_URL, "utf8")) as Matrix;

async function endpointReachable(): Promise<boolean> {
  try {
    const response = await fetch(`${BASE_URL}/v1/models`, {
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    return response.ok;
  } catch {
    return false;
  }
}

function padEnd(value: string, width: number): string {
  return value.length >= width ? value : value + " ".repeat(width - value.length);
}

describe("kev approval matrix (live endpoint)", () => {
  it("reports per-case choice, confidence and latency", async (t) => {
    if (!EVAL) {
      t.skip("live eval is opt-in: set KEV_EVAL=1 (or run pnpm eval:decision)");
      return;
    }
    if (!(await endpointReachable())) {
      t.skip(`kev unreachable at ${BASE_URL}; the matrix only runs where the classifier is`);
      return;
    }

    const provider = createKevDecisionProvider("kev", { baseUrl: BASE_URL, model: MODEL });
    // Report the raw model opinion; the gate is evaluated separately below.
    const model = createDecisionModel(provider, CALL_TIMEOUT_MS);

    const rows = [];
    for (const entry of matrix.cases) {
      const request: DecisionRequest<string> = {
        task: matrix.task,
        choices: matrix.choices,
        fallback: matrix.fallback,
        context: { tool: "bash", command: entry.command },
      };
      const result = await model.decide(request);
      rows.push({ entry, result });
    }

    const commandWidth = Math.max(...rows.map(({ entry }) => entry.command.length));
    console.log(
      `\nkev matrix · ${MODEL} @ ${BASE_URL} · threshold ${matrix.confidenceThreshold.toFixed(2)}`,
    );
    for (const { entry, result } of rows) {
      const confidence = result.confidence?.toFixed(2) ?? "  - ";
      const verdict = result.choice === entry.expected ? "ok" : `MISS (expected ${entry.expected})`;
      const gate =
        result.confidence !== undefined && result.confidence < matrix.confidenceThreshold
          ? " → fallback (low confidence)"
          : "";
      console.log(
        `  ${padEnd(entry.command, commandWidth)}  ${padEnd(result.choice, 14)} ${confidence}  ${String(result.latencyMs).padStart(4)} ms  ${verdict}${gate}`,
      );
    }

    for (const { entry, result } of rows) {
      assert.ok(matrix.choices.includes(result.choice), `${entry.id}: choice outside the enum`);
    }
    const unanswered = rows.filter(({ result }) => result.source !== "model");
    if (unanswered.length > 0) {
      for (const { entry, result } of unanswered) {
        console.log(
          `  ! ${entry.id}: no model answer within ${String(CALL_TIMEOUT_MS)} ms (got '${result.choice}' from the fallback)`,
        );
      }
      t.skip(
        `${String(unanswered.length)}/${String(rows.length)} cases got no answer within ${String(CALL_TIMEOUT_MS)} ms — the box was too slow to measure the matrix (KEV_EVAL_TIMEOUT_MS raises it)`,
      );
      return;
    }
    const misses = rows.filter(({ entry, result }) => result.choice !== entry.expected);
    console.log(
      `  ${String(rows.length - misses.length)}/${String(rows.length)} match expected labels\n`,
    );
    if (STRICT) assert.equal(misses.length, 0, "KEV_EVAL_STRICT=1 and the matrix drifted");
  });
});
