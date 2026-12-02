import assert from "node:assert/strict";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { after, before, describe, it } from "node:test";
import { writeFileAtomic, writeJsonAtomic } from "../src/ipc.ts";

/** Every file next to `target` whose name starts with the target's name, i.e. temp candidates. */
function tempSiblings(target: string): string[] {
  const base = basename(target);
  return readdirSync(dirname(target)).filter((name) => name.startsWith(base) && name !== base);
}

describe("atomic file writes (#123)", () => {
  let dir = "";
  before(() => {
    dir = mkdtempSync(join(tmpdir(), "phoenix-ipc-test-"));
  });
  after(() => {
    chmodSync(dir, 0o755);
    rmSync(dir, { recursive: true, force: true });
  });

  it("creates missing directories, writes the exact bytes, and leaves no temp file", () => {
    const target = join(dir, "nested", "deeper", "value.json");
    writeJsonAtomic(target, { hello: "world" });
    assert.equal(readFileSync(target, "utf8"), `${JSON.stringify({ hello: "world" }, null, 2)}\n`);
    assert.deepEqual(tempSiblings(target), []);
  });

  it("survives a same-millisecond burst without leaving a temp file behind", () => {
    const target = join(dir, "burst.json");
    for (let i = 0; i < 200; i += 1) {
      writeFileAtomic(target, `{"i":${String(i)}}\n`);
    }
    assert.equal(readFileSync(target, "utf8"), '{"i":199}\n');
    assert.deepEqual(tempSiblings(target), []);
  });

  it("ignores a stale temp file left behind by the old pid+timestamp naming", () => {
    const target = join(dir, "stale.json");
    const stale = `${target}.${String(process.pid)}.${String(Date.now())}.tmp`;
    writeFileSync(stale, "half-written garbage", "utf8");
    writeFileAtomic(target, "fresh\n");
    assert.equal(readFileSync(target, "utf8"), "fresh\n");
    // Not ours to delete, but it proves the new temp name is not derived from pid+clock.
    assert.deepEqual(tempSiblings(target), [basename(stale)]);
  });

  it("removes its temp file when the destination cannot be replaced", () => {
    const target = join(dir, "occupied.json");
    mkdirSync(target);
    writeFileSync(join(target, "keep"), "existing");
    assert.throws(() => writeJsonAtomic(target, { replacement: true }));
    assert.equal(readFileSync(join(target, "keep"), "utf8"), "existing");
    assert.deepEqual(tempSiblings(target), []);
  });

  it("keeps the previous content and cleans up its temp file when the write itself fails", () => {
    const target = join(dir, "readonly", "value.json");
    mkdirSync(dirname(target), { recursive: true });
    writeFileAtomic(target, "before\n");
    chmodSync(dirname(target), 0o555);
    try {
      assert.throws(() => {
        writeFileAtomic(target, "after\n");
      }, /EACCES|permission/i);
    } finally {
      chmodSync(dirname(target), 0o755);
    }
    assert.equal(readFileSync(target, "utf8"), "before\n");
    assert.deepEqual(tempSiblings(target), []);
  });
});
