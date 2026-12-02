import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { writeJsonAtomic } from "../src/ipc.ts";

describe("writeJsonAtomic (#123, #146 review P2-2)", () => {
  it("leaves no temp file behind when the rename fails", () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-ipc-atomic-"));
    try {
      // A directory at the target path makes `renameSync` fail after the temp file was written.
      const target = join(dir, "config.json");
      mkdirSync(target);
      assert.throws(() => {
        writeJsonAtomic(target, { a: 1 });
      });
      const leftovers = readdirSync(dir).filter((name) => name.includes(".tmp"));
      assert.deepEqual(leftovers, [], `a failed rename must not leak ${leftovers.join(", ")}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("writes the file when the rename succeeds, and replaces it atomically", () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-ipc-atomic-ok-"));
    try {
      const target = join(dir, "config.json");
      writeFileSync(target, "{}");
      writeJsonAtomic(target, { b: 2 });
      const leftovers = readdirSync(dir).filter((name) => name.includes(".tmp"));
      assert.deepEqual(leftovers, []);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
