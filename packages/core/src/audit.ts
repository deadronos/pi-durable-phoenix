import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";

export interface AuditEvent {
  timestamp: string;
  /** Session events include nudge, reclaim and stale-lease decisions. */
  type: "boot" | "swap" | "rollback" | "backup" | "approval" | "error" | "session" | "budget";
  slot?: string;
  generation?: number;
  summary: string;
  details?: Record<string, unknown>;
}

export function appendAuditEvent(auditPath: string, event: AuditEvent): void {
  mkdirSync(dirname(auditPath), { recursive: true });
  appendFileSync(auditPath, `${JSON.stringify(event)}\n`, "utf8");
}

export function readAuditEvents(auditPath: string, limit = 50): AuditEvent[] {
  if (!existsSync(auditPath)) return [];
  try {
    const lines = readFileSync(auditPath, "utf8")
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean)
      .slice(-Math.max(1, limit));
    const events: AuditEvent[] = [];
    for (const line of lines) {
      try {
        events.push(JSON.parse(line) as AuditEvent);
      } catch {
        // Ignore malformed JSONL lines.
      }
    }
    return events.toReversed();
  } catch {
    return [];
  }
}
