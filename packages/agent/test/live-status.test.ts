import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { LiveState } from "@earendil-works/pi-durable";
import { formatLiveStatus, normalizeShowThinking } from "../src/runtime.ts";

function liveWithTool(
  tool: { name: string; status: string; output?: string; droppedLines?: number } | undefined,
): LiveState {
  return {
    run: { taskId: "t1", inputs: [], turns: 0 },
    ...(tool === undefined
      ? {}
      : {
          tools: [
            {
              callId: "c1",
              name: tool.name,
              status: tool.status,
              ...(tool.output !== undefined ? { output: tool.output } : {}),
              ...(tool.droppedLines !== undefined ? { droppedLines: tool.droppedLines } : {}),
            },
          ],
        }),
  } as unknown as LiveState;
}

describe("formatLiveStatus live progress", () => {
  it("returns undefined when idle", () => {
    assert.equal(formatLiveStatus(undefined), undefined);
    assert.equal(formatLiveStatus({} as LiveState), undefined);
  });

  it("keeps the plain status line when a running tool has no output yet", () => {
    const text = formatLiveStatus(liveWithTool({ name: "bash", status: "running" }));
    assert.equal(text, "⏳ Running bash (turn 1)...");
  });

  it("appends the tail of the running tool's output", () => {
    const output = Array.from({ length: 12 }, (_, i) => `line ${String(i + 1)}`).join("\n");
    const text = formatLiveStatus(liveWithTool({ name: "bash", status: "running", output }));
    assert.ok(text !== undefined);
    assert.match(text, /⏳ Running bash \(turn 1\)\.\.\./);
    assert.match(text, /└ bash/);
    assert.match(text, /line 12/, "newest line must be visible");
    assert.ok(!text.includes("line 1\n"), "oldest lines must be trimmed");
    assert.match(text, /\(\+\d+ earlier lines\)/);
  });

  it("truncates very long output lines", () => {
    const long = "x".repeat(500);
    const text = formatLiveStatus(liveWithTool({ name: "bash", status: "running", output: long }));
    assert.ok(text !== undefined);
    const rendered: string = text;
    assert.ok(Math.max(...rendered.split("\n").map((line: string) => line.length)) < 200);
  });

  it("prefers the approval prompt over tool output", () => {
    const text = formatLiveStatus(liveWithTool({ name: "bash", status: "sleeping" }));
    // No backticks: Telegram renders them literally (no parse_mode) — plain name reads better.
    assert.equal(text, "🔐 Waiting for approval on bash (turn 1)...");
  });
});

describe("reasoning display (#23)", () => {
  const withThinking = {
    run: { taskId: "t1", inputs: [], turns: 0 },
    generation: {
      attempt: 1,
      message: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "Step one: read the failing test. Step two: fix it." },
          { type: "text", text: "ok" },
        ],
      },
    },
  } as unknown as LiveState;

  it("hides reasoning by default", () => {
    const text = formatLiveStatus(withThinking);
    assert.equal(text, "⏳ Thinking (turn 1)...");
  });

  it("shows a thinking tail when showThinking is live", () => {
    const text = formatLiveStatus(withThinking, { showThinking: "live" });
    assert.ok(text !== undefined);
    assert.match(text, /⏳ Thinking \(turn 1\)\.\.\./);
    assert.match(text, /🧠 Step one: read the failing test/);
  });

  it("skips redacted reasoning parts", () => {
    const redacted = {
      run: { taskId: "t1", inputs: [], turns: 0 },
      generation: {
        attempt: 1,
        message: { content: [{ type: "thinking", thinking: "secret", redacted: true }] },
      },
    } as unknown as LiveState;
    assert.equal(formatLiveStatus(redacted, { showThinking: "live" }), "⏳ Thinking (turn 1)...");
  });

  it("normalises the config value, defaulting to off", () => {
    assert.equal(normalizeShowThinking(undefined), "off");
    assert.equal(normalizeShowThinking("bogus"), "off");
    assert.equal(normalizeShowThinking("LIVE"), "live");
    assert.equal(normalizeShowThinking(" final "), "final");
  });

  it("shows how long the turn has been running, so a slow turn is visibly slow", () => {
    const live = { run: { turns: 2 } } as unknown as LiveState;
    const short = formatLiveStatus(live, { startedAt: 1_000, now: 5_000 });
    assert.equal(short, "⏳ Thinking (turn 3)...", "under ten seconds adds no clock");

    const long = formatLiveStatus(live, { startedAt: 1_000, now: 1_000 + 312_000 });
    assert.equal(long, "⏳ Thinking (turn 3 · 5m 12s)...");
  });
});
