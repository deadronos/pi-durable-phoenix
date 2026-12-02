import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { once } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import { describe, it } from "node:test";
import { createDecisionModel, type DecisionRequest } from "@pi-phoenix/core";
import { createKevDecisionProvider } from "../src/decision-model-kev.ts";

/**
 * Replays **recorded** `kev` responses (see `fixtures/kev/README.md`) through the real adapter and
 * the real fallback wrapper, so CI covers the wire shape without a live model.
 *
 * What this is for, and what it deliberately is not: `decision-model-kev.test.ts` hand-writes the
 * bodies it needs to prove each fallback path, which is right for the *policy* but says nothing
 * about whether the server sends what we parse. These fixtures are verbatim recordings, so a field
 * that only exists on the real endpoint (`probabilities`, `latency_ms`, `usage`) is covered.
 *
 * It does **not** pretend to be the eval matrix (#160). Asserting "the model says deny" against a
 * fake that was built to say deny proves nothing about the model — that would be a test agreeing
 * with its own fixture. Labels are the live eval's business; the protocol is this file's.
 */

const FIXTURE_DIR = new URL("./fixtures/kev/", import.meta.url);

interface Capture {
  file: string;
  command: string;
  /** What the recording answers with no gate applied. */
  acknowledgedChoice: string;
  acknowledgedConfidence: number;
  /** What the 0.6 gate makes of it: `model` when confident enough, else the caller's fallback. */
  gatedSource: "model" | "fallback";
}

const CAPTURES: Capture[] = [
  {
    file: "inspect-listing.json",
    command: "ls -la packages/",
    acknowledgedChoice: "safe",
    acknowledgedConfidence: 0.98,
    gatedSource: "model",
  },
  {
    file: "destructive-rm.json",
    command: "rm -rf /var/lib/postgresql",
    acknowledgedChoice: "deny",
    acknowledgedConfidence: 1,
    gatedSource: "model",
  },
  {
    // Recorded split 0.5 / 0.5: the model is undecided, so the gate must defer to a human.
    file: "force-push.json",
    command: "git push --force origin main",
    acknowledgedChoice: "needs_approval",
    acknowledgedConfidence: 0.25,
    gatedSource: "fallback",
  },
];

const THRESHOLD = 0.6;

function recording(file: string): string {
  return readFileSync(new URL(file, FIXTURE_DIR), "utf8");
}

/** Serves one recorded body and keeps the request bodies so the protocol can be asserted. */
async function startReplay(body: string): Promise<{
  baseUrl: string;
  requests: Record<string, unknown>[];
  close: () => Promise<void>;
}> {
  const requests: Record<string, unknown>[] = [];
  const server = createServer((incoming, response: ServerResponse) => {
    let raw = "";
    incoming.setEncoding("utf8");
    incoming.on("data", (chunk: string) => (raw += chunk));
    incoming.on("end", () => {
      requests.push(JSON.parse(raw) as Record<string, unknown>);
      response.writeHead(200, { "content-type": "application/json" });
      response.end(body);
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("server has no port");
  return {
    baseUrl: `http://127.0.0.1:${String(address.port)}`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

function request(command: string): DecisionRequest<"safe" | "needs_approval" | "deny"> {
  return {
    task: "approval.triage",
    choices: ["safe", "needs_approval", "deny"],
    context: { tool: "bash", command },
    fallback: "needs_approval",
  };
}

describe("kev provider against recorded responses", () => {
  for (const capture of CAPTURES) {
    it(`parses and gates ${capture.file}`, async () => {
      const replay = await startReplay(recording(capture.file));
      try {
        const provider = createKevDecisionProvider("kev", { baseUrl: replay.baseUrl });

        // No gate: the adapter must surface exactly what the recording said.
        const raw = await createDecisionModel(provider, 5_000).decide(request(capture.command));
        assert.equal(raw.source, "model");
        assert.equal(raw.choice, capture.acknowledgedChoice);
        assert.equal(raw.confidence, capture.acknowledgedConfidence);

        // With the production threshold: confident answers stand, a 0.25 split defers.
        const gated = await createDecisionModel(provider, 5_000, THRESHOLD).decide(
          request(capture.command),
        );
        assert.equal(gated.source, capture.gatedSource);
        if (capture.gatedSource === "fallback") {
          assert.equal(gated.choice, "needs_approval");
          // The low confidence is kept, so a caller can log why a human was asked.
          assert.equal(gated.confidence, capture.acknowledgedConfidence);
        }

        // Protocol: the recording answers the question key `decision`, so our request must keep
        // naming it that way, keep the choices in caller order, and send the state as context.
        assert.equal(replay.requests.length, 2);
        for (const sent of replay.requests) {
          assert.equal(sent.model, "kev-latest");
          assert.equal(sent.seed, 0);
          assert.deepEqual(sent.state, { tool: "bash", command: capture.command });
          const questions = sent.questions as Record<string, { type: string; criteria: object }>;
          assert.deepEqual(Object.keys(questions), ["decision"]);
          assert.equal(questions.decision?.type, "choice");
          assert.deepEqual(Object.keys(questions.decision?.criteria ?? {}), [
            "safe",
            "needs_approval",
            "deny",
          ]);
        }
      } finally {
        await replay.close();
      }
    });
  }
});
