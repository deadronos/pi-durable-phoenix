import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  appendWatchdogAudit,
  getAuditLogPath,
  readWatchdogAudit,
  type WatchdogAuditEvent,
} from "../src/audit-backups.ts";

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "phoenix-audit-"));
}

function event(index: number, pad = ""): WatchdogAuditEvent {
  return {
    timestamp: new Date(1_700_000_000_000 + index * 1_000).toISOString(),
    type: "boot",
    summary: `event-${index}${pad}`,
  };
}

describe("watchdog audit log tail read and byte bound (#118)", () => {
  it("returns the newest events, newest first, from a large file", () => {
    const dir = tempDir();
    try {
      // ~400 bytes per event × 2000 = ~800 KB: bigger than the 256 KiB read window, so the read has
      // to start mid-file and still produce exactly the newest N events.
      const lines: string[] = [];
      for (let index = 0; index < 2000; index += 1) {
        lines.push(JSON.stringify(event(index, "x".repeat(280))));
      }
      writeFileSync(getAuditLogPath(dir), `${lines.join("\n")}\n`, "utf8");

      const events = readWatchdogAudit(dir, 5);
      assert.deepEqual(
        events.map((entry) => entry.summary.replace(/x+$/, "")),
        ["event-1999", "event-1998", "event-1997", "event-1996", "event-1995"],
      );
      assert.equal(events[0]?.timestamp, new Date(1_700_000_000_000 + 1999 * 1_000).toISOString());
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("drops the partial line a tail read starts in the middle of", () => {
    const dir = tempDir();
    try {
      const path = getAuditLogPath(dir);
      const lines: string[] = [];
      for (let index = 0; index < 2000; index += 1) {
        lines.push(JSON.stringify(event(index, "y".repeat(280))));
      }
      writeFileSync(path, `${lines.join("\n")}\n`, "utf8");

      // Whatever byte the 256 KiB window starts at, every returned event must be complete JSON —
      // the pre-#118 implementation read the whole file, so this only breaks if the fragment guard
      // is missing.
      const events = readWatchdogAudit(dir, 2000);
      assert.ok(events.length > 0);
      for (const entry of events) {
        assert.match(entry.summary, /^event-\d+y*$/);
      }
      assert.ok(
        statSync(path).size > 256 * 1024,
        "the fixture must be larger than the tail window for this to mean anything",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("compacts an over-long audit file, keeping the newest events", () => {
    const dir = tempDir();
    try {
      const path = getAuditLogPath(dir);
      let index = 0;
      // ~600 bytes per event; 2000 events ≈ 1.2 MB crosses the 1 MiB compaction threshold.
      for (; index < 2000; index += 1) {
        appendWatchdogAudit(dir, event(index, "z".repeat(480)));
      }
      const size = statSync(path).size;
      assert.ok(size <= 1024 * 1024, `audit log was not bounded (${size} bytes)`);

      const text = readFileSync(path, "utf8");
      assert.ok(text.endsWith("\n"), "compaction must keep whole, newline-terminated lines");
      for (const line of text.trimEnd().split("\n")) {
        assert.doesNotThrow(() => JSON.parse(line), "every surviving line is complete JSON");
      }

      const newest = readWatchdogAudit(dir, 3);
      assert.deepEqual(
        newest.map((entry) => entry.summary.replace(/z+$/, "")),
        [`event-${index - 1}`, `event-${index - 2}`, `event-${index - 3}`],
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
