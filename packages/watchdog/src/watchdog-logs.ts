import { readFileSync, statSync, writeFileSync } from "node:fs";

const MAX_LOG_CHARS = 24_000;
const MAX_RECENT_LOG_LINES = 200;
const MAX_CRASH_LOG_TAIL_CHARS = 8_000;

export class WatchdogLogStore {
  private readonly lastCrashLogPath: string;
  private readonly onLog: (line: string, ts: number) => void;
  private logBuffer = "";
  private recentLogs: string[] = [];
  /**
   * `getSnapshot()` runs on every `/api/status` **and** on every SSE status broadcast (every few
   * seconds), so reading `last-crash.log` there meant a synchronous disk read per subscriber per tick
   * (#118). The file only changes when a crash is captured or an operator replaces it, which the
   * mtime/size pair detects.
   */
  private crashLogCache: { text: string | null; mtimeMs: number; size: number } | undefined;

  constructor(options: { lastCrashLogPath: string; onLog: (line: string, ts: number) => void }) {
    this.lastCrashLogPath = options.lastCrashLogPath;
    this.onLog = options.onLog;
  }

  resetBuffer(): void {
    this.logBuffer = "";
  }

  getRecentLogs(): readonly string[] {
    return this.recentLogs;
  }

  pushLines(text: string): void {
    const lines = text.split(/\r?\n/).filter((line) => line.length > 0);
    const ts = Date.now();
    for (const line of lines) {
      this.recentLogs.push(line);
      if (this.recentLogs.length > MAX_RECENT_LOG_LINES) {
        this.recentLogs.shift();
      }
      this.onLog(line, ts);
    }
  }

  appendOutput(chunk: string): void {
    this.logBuffer += chunk;
    if (this.logBuffer.length > MAX_LOG_CHARS) {
      this.logBuffer = this.logBuffer.slice(-MAX_LOG_CHARS);
    }
    this.pushLines(chunk);
  }

  captureCrashLog(header: string): void {
    const content = `${header}\nTimestamp: ${new Date().toISOString()}\n\n${this.logBuffer.trim() || "(no output captured)"}\n`;
    writeFileSync(this.lastCrashLogPath, content, "utf8");
    // Cache it right here: the crash is exactly when every dashboard subscriber starts polling for
    // the log, and re-reading it on each broadcast would be the most expensive moment to do it.
    this.crashLogCache = this.describeCrashLog(content);
  }

  /** Tail of the crash log for the snapshot; `last-crash.log` can grow with a long boot trace. */
  private describeCrashLog(content: string): { text: string; mtimeMs: number; size: number } {
    try {
      const stat = statSync(this.lastCrashLogPath);
      return {
        text: content.slice(-MAX_CRASH_LOG_TAIL_CHARS),
        mtimeMs: stat.mtimeMs,
        size: stat.size,
      };
    } catch {
      return { text: content.slice(-MAX_CRASH_LOG_TAIL_CHARS), mtimeMs: 0, size: 0 };
    }
  }

  readLastCrashLog(): string | null {
    try {
      const stat = statSync(this.lastCrashLogPath);
      // A 2 ms tolerance, not an exact compare. `fs` timestamps are float milliseconds, so a value
      // that came back through a `Date` (a restore, a copy tool, a test) is truncated to whole
      // milliseconds and compares as "different" against a native `mtimeMs` that carries a fraction.
      // The cost of the tolerance is a 2 ms wider window in which a same-size rewrite is served
      // stale — no real crash log write does that, and the alternative is a disk read per snapshot.
      const cached = this.crashLogCache;
      if (
        cached !== undefined &&
        cached.size === stat.size &&
        Math.abs(cached.mtimeMs - stat.mtimeMs) <= 2
      ) {
        return cached.text;
      }
      const text = readFileSync(this.lastCrashLogPath, "utf8").slice(-MAX_CRASH_LOG_TAIL_CHARS);
      this.crashLogCache = { text, mtimeMs: stat.mtimeMs, size: stat.size };
      return text;
    } catch {
      // Missing/unreadable: there is no crash log to show, and a later file must not hit the cache.
      this.crashLogCache = undefined;
      return null;
    }
  }
}
