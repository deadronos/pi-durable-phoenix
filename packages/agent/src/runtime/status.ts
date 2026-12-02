import type { LiveState } from "@earendil-works/pi-durable";
import { thinkingOf } from "@pi-phoenix/core";

/**
 * Live-turn presentation: what a running turn looks like on the status line (#122 criterion 3,
 * split out of `runtime.ts`). Pure functions over `LiveState` — no runtime closure, no I/O.
 */
const LIVE_OUTPUT_TAIL_LINES = 8;
const LIVE_OUTPUT_LINE_CHARS = 160;

/** Last lines of a tool's retained running output, newest last, with a drop marker. */
export function formatToolOutputTail(
  output: string | undefined,
  droppedLines: number | undefined,
): string[] {
  if (output === undefined || output.trim() === "") return [];
  const lines = output.split(/\r?\n/).filter((line) => line.trim() !== "");
  const tail = lines
    .slice(-LIVE_OUTPUT_TAIL_LINES)
    .map((line) =>
      line.length > LIVE_OUTPUT_LINE_CHARS ? `${line.slice(0, LIVE_OUTPUT_LINE_CHARS)}…` : line,
    );
  const dropped = (droppedLines ?? 0) + Math.max(0, lines.length - tail.length);
  const prefixed = tail.map((line) => `  │ ${line}`);
  if (dropped > 0) prefixed.unshift(`  │ (+${String(dropped)} earlier lines)`);
  return prefixed;
}

export type ShowThinking = "off" | "live" | "final";

export function normalizeShowThinking(raw: string | undefined): ShowThinking {
  const value = raw?.trim().toLowerCase();
  return value === "live" || value === "final" ? value : "off";
}

export function extractThinking(message: { content?: readonly unknown[] } | undefined): string {
  return thinkingOf(message);
}

function thinkingTail(text: string, maxChars = 400): string {
  const collapsed = text.replaceAll(/\s+/g, " ").trim();
  if (collapsed.length <= maxChars) return collapsed;
  return `…${collapsed.slice(-maxChars)}`;
}

function elapsedSuffix(startedAt: number | undefined, now: number): string {
  if (startedAt === undefined || startedAt <= 0) return "";
  const seconds = Math.max(0, Math.round((now - startedAt) / 1000));
  if (seconds < 10) return "";
  const minutes = Math.floor(seconds / 60);
  return minutes >= 1
    ? ` · ${String(minutes)}m ${String(seconds % 60)}s`
    : ` · ${String(seconds)}s`;
}

export function formatLiveStatus(
  live: LiveState | undefined,
  options: { showThinking?: ShowThinking; startedAt?: number; now?: number } = {},
): string | undefined {
  if (!live?.run) {
    return undefined;
  }
  const turn = live.run.turns + 1;
  const elapsed = elapsedSuffix(options.startedAt, options.now ?? Date.now());
  if (live.compactions && live.compactions.length > 0) {
    return `⏳ Compacting conversation context (turn ${turn}${elapsed})...`;
  }
  if (live.tools && live.tools.length > 0) {
    const sleeping = live.tools.find((t) => t.status === "sleeping");
    if (sleeping) {
      return `🔐 Waiting for approval on ${sleeping.name} (turn ${turn}${elapsed})...`;
    }
    const running = live.tools.filter((t) => t.status === "running" || t.status === "waiting");
    if (running.length > 0) {
      const names = running.map((t) => t.name).join(", ");
      const header = `⏳ Running ${names} (turn ${turn}${elapsed})...`;
      // Surface the running tool's retained output tail so the wait is legible.
      const withOutput = running.find((t) => t.output !== undefined && t.output.trim() !== "");
      if (withOutput === undefined) return header;
      const tail = formatToolOutputTail(withOutput.output, withOutput.droppedLines);
      return `${header}\n  └ ${withOutput.name}\n${tail.join("\n")}`;
    }
  }
  if (live.generation?.retry) {
    return `⏳ Retrying model request (attempt ${live.generation.attempt}, turn ${turn}${elapsed})...`;
  }

  const base = `⏳ Thinking (turn ${turn}${elapsed})...`;
  if (options.showThinking !== "live") return base;
  const thinking = extractThinking(live.generation?.message as { content?: readonly unknown[] });
  if (thinking === "") return base;
  // Reasoning is redacted at the Telegram choke point; only a tail is shown.
  return `${base}\n  🧠 ${thinkingTail(thinking)}`;
}
