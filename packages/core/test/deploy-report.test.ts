import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { writeRebuildRequest } from "../src/ipc.ts";

describe("writeRebuildRequest (#121)", () => {
  it("queues a request whose digest is the sha256 of the bytes the host will read", () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-rebuild-"));
    try {
      const queued = writeRebuildRequest(dir, {
        ref: "main",
        reason: "ship watchdog fix",
        slot: "blue",
        generation: 7,
        now: 1_700_000_000_000,
      });
      assert.match(queued.request.id, /^rebuild-1700000000000-[a-f0-9]{8}$/);
      assert.equal(queued.request.approvedByOwner, true);
      assert.equal(queued.request.ref, "main");
      assert.equal(queued.request.requestedFromSlot, "blue");
      const bytes = readFileSync(queued.path);
      assert.equal(queued.digest, createHash("sha256").update(bytes).digest("hex"));
      assert.equal(
        queued.digest,
        createHash("sha256")
          .update(`${JSON.stringify(queued.request, null, 2)}\n`, "utf8")
          .digest("hex"),
      );
      // The host broker's --approve takes exactly this digest.
      assert.match(queued.digest, /^[a-f0-9]{64}$/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("hashes the serialized payload directly when replacing an existing request (#248)", () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-rebuild-replace-"));
    try {
      const first = writeRebuildRequest(dir, {
        ref: "main",
        reason: "first request",
        slot: "blue",
        generation: 1,
        resyncSlots: false,
        now: 1_700_000_000_001,
      });
      const second = writeRebuildRequest(dir, {
        ref: "main",
        reason: "second request",
        slot: "green",
        generation: 2,
        now: 1_700_000_000_002,
      });
      assert.notEqual(second.digest, first.digest);
      const expectedPayload = `${JSON.stringify(second.request, null, 2)}\n`;
      assert.equal(
        second.digest,
        createHash("sha256").update(expectedPayload, "utf8").digest("hex"),
      );
      assert.equal(readFileSync(second.path, "utf8"), expectedPayload);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses a ref the broker would reject", () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-rebuild-"));
    try {
      for (const ref of ["main..evil", "-force", "a".repeat(81)]) {
        assert.throws(
          () => writeRebuildRequest(dir, { ref, slot: "blue", generation: 1 }),
          /Invalid git ref/,
        );
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
