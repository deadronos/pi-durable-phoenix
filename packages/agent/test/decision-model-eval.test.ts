import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { createDecisionModel, type DecisionRequest } from "@pi-phoenix/core";
import { createKevDecisionProvider } from "../src/decision-model-kev.ts";

/**
 * Live evaluation of the approval matrix (#135). The case data lives in
 * `fixtures/decision-model-approval-matrix.json` — add a line there, not here.
 *
 * It is skipped when the endpoint is unreachable, which is the normal case in CI (no
 * `host.docker.internal`). On a developer machine it prints per-case choice, confidence and
 * latency, and records (does not fail on) drift: a 4B model changing its mind is information, not
 * a broken build. `KEV_EVAL_STRICT=1` turns the mismatch count into an assertion.
 */

const FIXTURE_URL = new URL("./fixtures/decision-model-approval-matrix.json", import.meta.url);
const BASE_URL = process.env.KEV_BASE_URL ?? "http://host.docker.internal:8009";
const MODEL = process.env.KEV_MODEL ?? "kev-latest";
const STRICT = process.env.KEV_EVAL_STRICT === "1";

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
      signal: AbortSignal.timeout(1_000),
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
    if (!(await endpointReachable())) {
      t.skip(`kev unreachable at ${BASE_URL}; the matrix only runs where the classifier is`);
      return;
    }

    const provider = createKevDecisionProvider("kev", { baseUrl: BASE_URL, model: MODEL });
    // Report the raw model opinion; the gate is evaluated separately below.
    const model = createDecisionModel(provider, 5_000);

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
      assert.equal(result.source, "model", `${entry.id}: reachable endpoint must answer`);
    }
    const misses = rows.filter(({ entry, result }) => result.choice !== entry.expected);
    console.log(
      `  ${String(rows.length - misses.length)}/${String(rows.length)} match expected labels\n`,
    );
    if (STRICT) assert.equal(misses.length, 0, "KEV_EVAL_STRICT=1 and the matrix drifted");
  });
});
