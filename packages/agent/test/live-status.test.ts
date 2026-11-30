import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { LiveState } from "@earendil-works/pi-durable";
import { formatLiveStatus } from "../src/runtime.ts";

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
    assert.equal(text, "🔐 Waiting for approval on `bash` (turn 1)...");
  });
});
