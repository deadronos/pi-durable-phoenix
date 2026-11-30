/**
 * Loop detection for repeated tool calls (#70).
 *
 * A repetition loop is the same tool called with the same arguments, over and over, with nothing
 * changing. Two thresholds: a **soft** nudge appended to the result at `softAfter`, and a **hard**
 * block at `hardAfter` so the call never runs. Between them sits the refinement that keeps the guard
 * from punishing legitimate polling: if the call's *output* changed, it is making progress — the
 * counter resets.
 *
 * Only model-issued calls are observed (a nested call made by a code-mode script carries `parent`
 * and belongs to the script), which the agent-side wiring enforces.
 */

export type LoopGuardConfig = {
  /** Identical calls (same tool, same arguments, unchanged output) before the result gets a nudge. */
  softAfter: number;
  /** Identical calls before the call is blocked outright. */
  hardAfter: number;
  /** Tools whose repeats are the point (wait/poll helpers): never counted. */
  ignore: readonly string[];
};

export const DEFAULT_LOOP_GUARD: LoopGuardConfig = {
  softAfter: 3,
  hardAfter: 6,
  ignore: [],
};

/** Defaults, floored at 2, and `hardAfter` never below `softAfter`. */
export function resolveLoopGuardConfig(raw: Partial<LoopGuardConfig> | undefined): LoopGuardConfig {
  const softAfter = Math.max(2, Math.floor(raw?.softAfter ?? DEFAULT_LOOP_GUARD.softAfter));
  const hardAfter = Math.max(softAfter, Math.floor(raw?.hardAfter ?? DEFAULT_LOOP_GUARD.hardAfter));
  return { softAfter, hardAfter, ignore: raw?.ignore ?? [] };
}

/** Stable JSON: object keys sorted recursively, so `{a,b}` and `{b,a}` hash identically. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined)
    .toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(",")}}`;
}

/** FNV-1a, hex. Signatures and output hashes live in memory only, so a cryptographic hash is not needed. */
export function hashText(text: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

export function toolCallSignature(name: string, args: unknown): string {
  return `${name}:${hashText(canonicalJson(args))}`;
}

export type LoopVerdict =
  | { action: "allow"; count: number }
  | { action: "block"; count: number; reason: string };

const NUDGE = (count: number, name: string): string =>
  `\n\n[loop guard] This is identical call #${String(count)} to \`${name}\` with identical arguments and unchanged output. If it is not converging, change approach or stop and report.`;

/**
 * Stateful detector for one conversation's run. Call {@link begin} before a tool executes and
 * {@link settle} with the result's text afterwards; the counters are per signature run, and any
 * different call starts a new run.
 */
export class LoopGuard {
  private current: {
    signature: string;
    name: string;
    count: number;
    outputHash: string | null;
  } | null = null;
  private softCount = 0;
  private hardCount = 0;

  private readonly config: LoopGuardConfig;

  constructor(config: LoopGuardConfig = DEFAULT_LOOP_GUARD) {
    this.config = config;
  }

  /** True when this tool's repeats are expected, so nothing is counted. */
  ignores(name: string): boolean {
    return this.config.ignore.some((pattern) =>
      pattern.endsWith("*") ? name.startsWith(pattern.slice(0, -1)) : name === pattern,
    );
  }

  begin(name: string, args: unknown): LoopVerdict {
    if (this.ignores(name)) return { action: "allow", count: 1 };
    const signature = toolCallSignature(name, args);
    if (this.current?.signature === signature) {
      this.current.count += 1;
    } else {
      this.current = { signature, name, count: 1, outputHash: null };
    }
    const count = this.current.count;
    if (count >= this.config.hardAfter) {
      this.hardCount += 1;
      return {
        action: "block",
        count,
        reason: `Blocked by the loop guard: identical call #${String(count)} to \`${name}\` with identical arguments. Change approach or report what is blocking you.`,
      };
    }
    return { action: "allow", count };
  }

  /**
   * Record the result. Changed output means progress: the run resets to 1. Otherwise the count
   * stands, and at `softAfter` the caller appends {@link nudge} to the result.
   */
  settle(name: string, args: unknown, output: string): { count: number; nudge: string | null } {
    if (this.ignores(name)) return { count: 1, nudge: null };
    const signature = toolCallSignature(name, args);
    if (this.current?.signature !== signature) {
      this.current = { signature, name, count: 1, outputHash: hashText(output) };
      return { count: 1, nudge: null };
    }
    const outputHash = hashText(output);
    if (this.current.outputHash !== null && this.current.outputHash !== outputHash) {
      // The call did something: treat it as the first of a new run.
      this.current.count = 1;
      this.current.outputHash = outputHash;
      return { count: 1, nudge: null };
    }
    this.current.outputHash = outputHash;
    if (this.current.count < this.config.softAfter)
      return { count: this.current.count, nudge: null };
    this.softCount += 1;
    return { count: this.current.count, nudge: NUDGE(this.current.count, name) };
  }

  /** Trigger counts for the usage doc; monotonic for the life of the process. */
  stats(): { soft: number; hard: number } {
    return { soft: this.softCount, hard: this.hardCount };
  }

  /** Current run length, for tests and `/status`. */
  runLength(): number {
    return this.current?.count ?? 0;
  }
}

/** `loop guard: 2 nudges, 1 block` — or null when it never fired. */
export function describeLoopGuard(stats: { soft: number; hard: number }): string | null {
  if (stats.soft === 0 && stats.hard === 0) return null;
  return `loop guard: ${String(stats.soft)} nudge(s), ${String(stats.hard)} block(s)`;
}
