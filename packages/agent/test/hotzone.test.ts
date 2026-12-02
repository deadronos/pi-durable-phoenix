import assert from "node:assert/strict";
import { mkdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { createRegistry, type Registry } from "@earendil-works/pi-durable";
import { HotZone } from "../src/hotzone.ts";

const here = new URL(".", import.meta.url).pathname;
let counter = 0;

function moduleSource(extensionName: string, toolName: string): string {
  return `import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { obj } from "@earendil-works/pi-schema";

export default defineExtension({
  name: ${JSON.stringify(extensionName)},
  tools: [
    defineTool({
      name: ${JSON.stringify(toolName)},
      description: "hot-zone test tool",
      parameters: obj({}),
      execute: async () => ({ output: [{ type: "text", text: "ok" }] }),
    }),
  ],
});
`;
}

function toolNames(registry: Registry): string[] {
  return registry
    .snapshot()
    .tools()
    .map((entry) => entry.tool.name)
    .toSorted();
}

/**
 * A module that records how many *instances* of itself were evaluated. ESM cannot unload a module,
 * so this counter is the leak: one more unit per fresh import URL (#117).
 */
function countingModuleSource(extensionName: string, toolName: string): string {
  return `import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { obj } from "@earendil-works/pi-schema";

const key = "__hotzone_imports_${String(process.pid)}";
globalThis[key] = (globalThis[key] ?? 0) + 1;

export default defineExtension({
  name: ${JSON.stringify(extensionName)},
  tools: [
    defineTool({
      name: ${JSON.stringify(toolName)},
      description: "hot-zone test tool",
      parameters: obj({}),
      execute: async () => ({ output: [{ type: "text", text: "ok" }] }),
    }),
  ],
});
`;
}

function importCount(): number {
  const key = `__hotzone_imports_${String(process.pid)}`;
  const holder = globalThis as unknown as Record<string, number | undefined>;
  return holder[key] ?? 0;
}

/** Each test gets a fresh dir *inside the repo* so bare imports resolve. */
function makeHotDir(): string {
  counter += 1;
  const dir = join(here, `hotzone-tmp-${String(process.pid)}-${String(counter)}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

describe("HotZone", () => {
  it("installs a module, skips unchanged files and reloads on mtime change", async () => {
    const dir = makeHotDir();
    try {
      const registry = createRegistry();
      const zone = new HotZone({ registry, hotDir: dir });
      const file = join(dir, "hello.ts");
      writeFileSync(file, moduleSource("hot-hello", "hot_hello"));

      const first = await zone.reload();
      assert.deepEqual(first.reloaded, ["hello.ts"]);
      assert.deepEqual(first.errors, []);
      assert.ok(toolNames(registry).includes("hot_hello"));

      const second = await zone.reload();
      assert.deepEqual(second.reloaded, []);
      assert.deepEqual(second.skipped, ["hello.ts"]);
      assert.deepEqual(zone.status().installed, ["hot-hello"]);

      // Replace by name in place: new tool, same extension name.
      writeFileSync(file, moduleSource("hot-hello", "hot_hello_v2"));
      const third = await zone.reload();
      assert.deepEqual(third.reloaded, ["hello.ts"]);
      const names = toolNames(registry);
      assert.ok(names.includes("hot_hello_v2"), `expected the new tool, got ${names.join(",")}`);
      assert.ok(!names.includes("hot_hello"), "the replaced tool must be gone");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps the previous version serving when a module breaks", async () => {
    const dir = makeHotDir();
    try {
      const registry = createRegistry();
      const zone = new HotZone({ registry, hotDir: dir });
      const file = join(dir, "flaky.ts");
      writeFileSync(file, moduleSource("hot-flaky", "hot_flaky"));
      await zone.reload();
      assert.ok(toolNames(registry).includes("hot_flaky"));

      writeFileSync(file, "export default { notAnExtension: true };\n");
      const broken = await zone.reload();
      assert.equal(broken.errors.length, 1);
      assert.match(broken.errors[0] ?? "", /did not export a Pi Durable Extension/);
      assert.deepEqual(broken.reloaded, []);
      assert.ok(toolNames(registry).includes("hot_flaky"), "previous version must keep serving");
      assert.deepEqual(zone.status().installed, ["hot-flaky"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("removes tools when their module file is deleted", async () => {
    const dir = makeHotDir();
    try {
      const registry = createRegistry();
      const zone = new HotZone({ registry, hotDir: dir });
      const file = join(dir, "gone.ts");
      writeFileSync(file, moduleSource("hot-gone", "hot_gone"));
      await zone.reload();
      assert.ok(toolNames(registry).includes("hot_gone"));

      rmSync(file);
      const afterDelete = await zone.reload();
      assert.ok(!toolNames(registry).includes("hot_gone"));
      assert.deepEqual(afterDelete.reloaded, []);
      assert.deepEqual(zone.status().installed, []);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("replaces the old extension when a module exports a new name", async () => {
    const dir = makeHotDir();
    try {
      const registry = createRegistry();
      const zone = new HotZone({ registry, hotDir: dir });
      const file = join(dir, "renamed.ts");
      writeFileSync(file, moduleSource("hot-old", "hot_old"));
      utimesSync(file, 100, 100);
      await zone.reload();

      writeFileSync(
        file,
        moduleSource("hot-new", "hot_new").replace(
          "export default defineExtension(",
          "export const createPlugin = async () => defineExtension(",
        ),
      );
      utimesSync(file, 200, 200);
      const status = await zone.reload();
      assert.deepEqual(status.errors, []);
      assert.deepEqual(status.installed, ["hot-new"]);
      assert.deepEqual(toolNames(registry), ["hot_new"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("is a no-op when the hot directory does not exist", async () => {
    const registry = createRegistry();
    const zone = new HotZone({ registry, hotDir: join(here, "does-not-exist-hotzone") });
    const status = await zone.reload();
    assert.deepEqual(status.reloaded, []);
    assert.deepEqual(status.errors, []);
    assert.deepEqual(status.installed, []);
  });

  it("force reload re-imports a module even when its mtime is unchanged", async () => {
    const dir = makeHotDir();
    try {
      const registry = createRegistry();
      const zone = new HotZone({ registry, hotDir: dir });
      const file = join(dir, "same.ts");
      writeFileSync(file, moduleSource("hot-same", "hot_same"));
      utimesSync(file, 100, 100);
      await zone.reload();

      writeFileSync(file, moduleSource("hot-same", "hot_reloaded"));
      utimesSync(file, 100, 100);
      const forced = await zone.reload(true);
      assert.deepEqual(forced.reloaded, ["same.ts"]);
      assert.deepEqual(toolNames(registry), ["hot_reloaded"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  // #117: two writes inside the same millisecond (or a filesystem with coarse timestamps) produced
  // the same `mtimeMs`, so the zone kept serving the old module forever.
  it("reloads a file rewritten within the same timestamp, because the revision includes its size", async () => {
    const dir = makeHotDir();
    try {
      const registry = createRegistry();
      const zone = new HotZone({ registry, hotDir: dir });
      const file = join(dir, "same-ms.ts");
      writeFileSync(file, moduleSource("hot-same-ms", "hot_before"));
      utimesSync(file, 100, 100);
      await zone.reload();
      assert.deepEqual(toolNames(registry), ["hot_before"]);

      writeFileSync(file, moduleSource("hot-same-ms", "hot_after_longer_name"));
      utimesSync(file, 100, 100);
      const status = await zone.reload();
      assert.deepEqual(status.reloaded, ["same-ms.ts"], "same mtimeMs, different size");
      assert.deepEqual(toolNames(registry), ["hot_after_longer_name"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // #117: the zone returning early on a missing directory left every loaded module installed, so its
  // tools kept serving from files that no longer existed (and `status()` reported none installed).
  it("uninstalls loaded modules when the hot directory disappears", async () => {
    const dir = makeHotDir();
    try {
      const registry = createRegistry();
      const zone = new HotZone({ registry, hotDir: join(dir, "zone") });
      mkdirSync(join(dir, "zone"));
      writeFileSync(join(dir, "zone", "vanish.ts"), moduleSource("hot-vanish", "hot_vanish"));
      await zone.reload();
      assert.ok(toolNames(registry).includes("hot_vanish"));

      rmSync(join(dir, "zone"), { recursive: true, force: true });
      const status = await zone.reload();
      assert.deepEqual(status.installed, []);
      assert.deepEqual(toolNames(registry), [], "no tool may outlive its directory");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // #117: overlapping reloads both stat the file, both import it, and the second result replaces the
  // first — one leaked module graph per overlap, plus a reload that never served a turn.
  it("serialises overlapping reloads so one file version is imported once", async () => {
    const dir = makeHotDir();
    try {
      const registry = createRegistry();
      const zone = new HotZone({ registry, hotDir: dir });
      writeFileSync(join(dir, "once.ts"), countingModuleSource("hot-once", "hot_once"));
      const before = importCount();

      const [first, second] = await Promise.all([zone.reload(), zone.reload()]);
      assert.equal(importCount() - before, 1, "imported exactly once");
      const reloaded = [...first.reloaded, ...second.reloaded];
      assert.deepEqual(reloaded, ["once.ts"], "the second pass found it unchanged");
      assert.ok(second.skipped.includes("once.ts"));
      assert.deepEqual(toolNames(registry), ["hot_once"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
