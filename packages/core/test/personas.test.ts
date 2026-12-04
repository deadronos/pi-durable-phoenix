import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { PersonaManager } from "../src/personas.ts";

describe("PersonaManager cache (#248)", () => {
  it("invalidates cached persona content when size changes even if mtimeMs is preserved", () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-personas-"));
    try {
      const manager = new PersonaManager(dir);
      const soulPath = join(dir, "main", "SOUL.md");
      writeFileSync(soulPath, "# SOUL.md\n\nOriginal short soul.\n", "utf8");

      const first = manager.readPersonaFile("main", "SOUL.md");
      assert.equal(first, "# SOUL.md\n\nOriginal short soul.");

      const original = statSync(soulPath);
      writeFileSync(
        soulPath,
        "# SOUL.md\n\nUpdated soul content with a strictly different byte size.\n",
        "utf8",
      );
      utimesSync(soulPath, original.atimeMs / 1000, original.mtimeMs / 1000);

      const restored = statSync(soulPath);
      assert.equal(restored.mtimeMs, original.mtimeMs, "mtimeMs stayed identical");
      assert.notEqual(restored.size, original.size, "size changed");

      const second = manager.readPersonaFile("main", "SOUL.md");
      assert.equal(
        second,
        "# SOUL.md\n\nUpdated soul content with a strictly different byte size.",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
