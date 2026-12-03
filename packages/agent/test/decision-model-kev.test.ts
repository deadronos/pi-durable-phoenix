import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { describe, it } from "node:test";
import { createDecisionModel, type DecisionRequest } from "@pi-phoenix/core";
import { createKevDecisionProvider } from "../src/decision-model-kev.ts";

/**
 * The fallback policy is the security-relevant half of the seam (#135): every one of these paths
 * must return the caller's fail-closed label. Each case gets its own local `node:http` server, so
 * the test exercises the real fetch/HTTP stack instead of a mocked `fetch`.
 */

type Handler = (request: IncomingMessage, response: ServerResponse, body: string) => void;

async function startServer(handler: Handler): Promise<{
  baseUrl: string;
  requests: string[];
  close: () => Promise<void>;
}> {
  const requests: string[] = [];
  const server = createServer((request, response) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk: string) => (body += chunk));
    request.on("end", () => {
      requests.push(body);
      handler(request, response, body);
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

function json(response: ServerResponse, value: unknown, status = 200): void {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(value));
}

function answer(choice: string, confidence: number): unknown {
  return { answers: { decision: { type: "choice", choice, confidence } } };
}

const request: DecisionRequest<"safe" | "needs_approval" | "deny"> = {
  task: "approval.triage",
  choices: ["safe", "needs_approval", "deny"],
  context: { tool: "bash", command: "rm -rf /var/lib/postgresql" },
  fallback: "deny",
};

describe("decision model fallback policy", () => {
  it("returns the model's choice and confidence on a well-formed answer", async () => {
    const server = await startServer((_request, response) =>
      json(response, answer("needs_approval", 0.93)),
    );
    try {
      const model = createDecisionModel(
        createKevDecisionProvider("kev", { baseUrl: server.baseUrl }),
        1_000,
        0.6,
      );
      const result = await model.decide(request);
      assert.equal(result.source, "model");
      assert.equal(result.choice, "needs_approval");
      assert.equal(result.confidence, 0.93);
      assert.ok(result.latencyMs >= 0);
    } finally {
      await server.close();
    }
  });

  it("falls back when the endpoint is unreachable", async () => {
    // Bind and immediately release a port, so the URL is well-formed but nothing listens.
    const server = await startServer(() => undefined);
    const { baseUrl } = server;
    await server.close();
    const model = createDecisionModel(createKevDecisionProvider("kev", { baseUrl }), 500);
    const result = await model.decide(request);
    assert.equal(result.source, "fallback");
    assert.equal(result.choice, "deny");
  });

  it("falls back on a non-2xx response", async () => {
    const server = await startServer((_request, response) =>
      json(response, { error: "boom" }, 500),
    );
    try {
      const model = createDecisionModel(
        createKevDecisionProvider("kev", { baseUrl: server.baseUrl }),
      );
      const result = await model.decide(request);
      assert.equal(result.source, "fallback");
      assert.equal(result.choice, "deny");
    } finally {
      await server.close();
    }
  });

  it("falls back when the provider outlives the deadline", async () => {
    const server = await startServer(() => {
      // Deliberately never respond.
    });
    try {
      const model = createDecisionModel(
        createKevDecisionProvider("kev", { baseUrl: server.baseUrl }),
        25,
      );
      const started = Date.now();
      const result = await model.decide(request);
      assert.equal(result.source, "fallback");
      assert.equal(result.choice, "deny");
      assert.ok(Date.now() - started < 1_000, "deadline must bound the whole decision");
    } finally {
      await server.close();
    }
  });

  it("falls back on an unparsable body", async () => {
    const server = await startServer((_request, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end("<html>definitely not json</html>");
    });
    try {
      const model = createDecisionModel(
        createKevDecisionProvider("kev", { baseUrl: server.baseUrl }),
      );
      const result = await model.decide(request);
      assert.equal(result.source, "fallback");
      assert.equal(result.choice, "deny");
    } finally {
      await server.close();
    }
  });

  it("falls back when the provider answers outside the requested enum", async () => {
    const server = await startServer((_request, response) =>
      json(response, answer("approve", 0.99)),
    );
    try {
      const model = createDecisionModel(
        createKevDecisionProvider("kev", { baseUrl: server.baseUrl }),
      );
      const result = await model.decide(request);
      assert.equal(result.source, "fallback");
      assert.equal(result.choice, "deny");
    } finally {
      await server.close();
    }
  });

  it("falls back when confidence sits below the threshold, keeping it for diagnostics", async () => {
    const server = await startServer((_request, response) => json(response, answer("safe", 0.45)));
    try {
      const model = createDecisionModel(
        createKevDecisionProvider("kev", { baseUrl: server.baseUrl }),
        1_500,
        0.6,
      );
      const result = await model.decide(request);
      assert.equal(result.source, "fallback");
      assert.equal(result.choice, "deny");
      assert.equal(result.confidence, 0.45);
      assert.match(result.reason ?? "", /confidence 0\.45 below 0\.60/);
    } finally {
      await server.close();
    }
  });

  it("falls back when a threshold is set but the provider reports no confidence", async () => {
    const server = await startServer((_request, response) =>
      json(response, { answers: { decision: { choice: "safe" } } }),
    );
    try {
      const model = createDecisionModel(
        createKevDecisionProvider("kev", { baseUrl: server.baseUrl }),
        1_500,
        0.6,
      );
      const result = await model.decide(request);
      assert.equal(result.source, "fallback");
      assert.equal(result.choice, "deny");
    } finally {
      await server.close();
    }
  });

  it("redacts secrets before the context leaves the process", async () => {
    const server = await startServer((_request, response) => json(response, answer("safe", 0.99)));
    try {
      const model = createDecisionModel(
        createKevDecisionProvider("kev", { baseUrl: server.baseUrl }),
      );
      await model.decide({
        ...request,
        context: { command: "curl -H 'Authorization: ghp_123456789012345678901234567890123456' x" },
      });
      assert.equal(server.requests.length, 1);
      assert.doesNotMatch(server.requests[0] ?? "", /ghp_1234/);
    } finally {
      await server.close();
    }
  });

  it("honours a per-request budget tighter than the model default", async () => {
    const server = await startServer(() => {
      // Never respond.
    });
    try {
      const model = createDecisionModel(
        createKevDecisionProvider("kev", { baseUrl: server.baseUrl }),
        5_000,
      );
      const started = Date.now();
      const result = await model.decide({ ...request, timeoutMs: 25 });
      assert.equal(result.source, "fallback");
      assert.ok(Date.now() - started < 1_000);
    } finally {
      await server.close();
    }
  });
});

describe("kev provider", () => {
  it("probes /v1/models and reports latency", async () => {
    const server = await startServer((request_, response) => {
      assert.equal(request_.url, "/v1/models");
      json(response, { models: [{ id: "kev-latest" }] });
    });
    try {
      const model = createDecisionModel(
        createKevDecisionProvider("kev", { baseUrl: server.baseUrl }),
      );
      const health = await model.health();
      assert.equal(health.ok, true);
      assert.ok(health.latencyMs >= 0);
    } finally {
      await server.close();
    }
  });

  it("reports an unhealthy probe for an unknown model", async () => {
    const server = await startServer((_request, response) =>
      json(response, { models: [{ id: "someone-else" }] }),
    );
    try {
      const model = createDecisionModel(
        createKevDecisionProvider("kev", { baseUrl: server.baseUrl, model: "kev-latest" }),
      );
      assert.equal((await model.health()).ok, false);
    } finally {
      await server.close();
    }
  });

  it("maps the wire answer without re-applying contract policy (#209)", async () => {
    const server = await startServer((_request, response) =>
      json(response, answer("approve", 0.99)),
    );
    try {
      const provider = createKevDecisionProvider("kev", { baseUrl: server.baseUrl });
      const raw = await provider.classify(
        { task: request.task, choices: request.choices, context: request.context },
        new AbortController().signal,
      );
      // Out-of-enum is still mapped here; `createDecisionModel` is what rejects it.
      assert.deepEqual(raw, { choice: "approve", confidence: 0.99 });
    } finally {
      await server.close();
    }
  });

  it("maps choices to an ordered criteria map and sends the state as context", async () => {
    const server = await startServer((_request, response) => json(response, answer("safe", 0.9)));
    try {
      const model = createDecisionModel(
        createKevDecisionProvider("kev", {
          baseUrl: server.baseUrl,
          criteria: { safe: "custom safe wording" },
        }),
      );
      await model.decide(request);
      const body = JSON.parse(server.requests[0] ?? "{}") as {
        model?: string;
        state?: { command?: string };
        questions?: { decision?: { type?: string; criteria?: Record<string, string> } };
      };
      assert.equal(body.model, "kev-latest");
      assert.equal(body.state?.command, request.context.command);
      assert.equal(body.questions?.decision?.type, "choice");
      assert.deepEqual(Object.keys(body.questions?.decision?.criteria ?? {}), [
        "safe",
        "needs_approval",
        "deny",
      ]);
      assert.equal(body.questions?.decision?.criteria?.safe, "custom safe wording");
    } finally {
      await server.close();
    }
  });
});
