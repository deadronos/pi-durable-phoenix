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
      // is missing. Note this is a sanity check, not a guard test: a truncated fragment fails
      // `JSON.parse` and is skipped either way. The test below is the one that can distinguish.
      const events = readWatchdogAudit(dir, 2000);
      assert.ok(events.length > 0);
      for (const entry of events) {
        assert.match(entry.summary, /^event-\d+y*$/);
      }
      assert.ok(
        statSync(path).size > 256 * 1024,
        "the fixture must be larger than the tail window for this to mean anything",
      );

      // `limit` is 2000, i.e. the *whole* fixture: fewer events coming back is the proof that the
      // read was byte-bounded, and the oldest entries are exactly the ones that fell out.
      assert.ok(events.length < 2000, `read returned all 2000 events (${events.length})`);
      assert.ok(
        !events.some((entry) => entry.summary === "event-0"),
        "the oldest entry must be dropped by the byte bound",
      );
      const indexes = events.map((entry) => Number(/^event-(\d+)/.exec(entry.summary)?.[1]));
      assert.equal(indexes[0], 1999, "the newest entry must survive");
      for (let position = 1; position < indexes.length; position += 1) {
        assert.equal(
          indexes[position],
          indexes[position - 1]! - 1,
          "no line may go missing above the dropped fragment",
        );
      }
      assert.ok(indexes.at(-1)! > 0, "the tail must start at a positive index");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("discards a leading fragment even when it would parse as JSON on its own", () => {
    // Splitting on newlines cannot tell a fragment from a line, so `readTailLines` drops the first
    // element whenever the read starts past byte 0. Make that guard observable: place the window
    // boundary exactly one byte before a valid event, so the leftover fragment is itself valid JSON
    // (`X{"…"}` minus the `X`). Without the guard it would be parsed and returned as an event.
    const dir = tempDir();
    try {
      const window = 256 * 1024;
      const prefix = `${JSON.stringify(event(0))}\n`;
      const trap = `X${JSON.stringify(event(777))}`;
      const newest = [3000, 3001, 3002].map((index) => JSON.stringify(event(index)));
      const fixed = `${trap}\n${newest.join("\n")}\n`;
      const padding = " ".repeat(window + 1 - fixed.length);
      assert.ok(padding.length > 0, "the fixture body must fit inside one window");

      const path = getAuditLogPath(dir);
      writeFileSync(path, prefix + fixed + padding, "utf8");

      const bytes = readFileSync(path);
      assert.equal(bytes.length, window + 1 + prefix.length);
      assert.equal(bytes.toString("utf8", prefix.length, prefix.length + 1), "X");
      assert.equal(
        bytes.length - window,
        prefix.length + 1,
        "the window must start one byte into the trap line",
      );

      assert.deepEqual(
        readWatchdogAudit(dir, 100).map((entry) => entry.summary),
        ["event-3002", "event-3001", "event-3000"],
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
