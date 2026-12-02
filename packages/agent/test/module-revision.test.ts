import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { Extension, Harness, Registry } from "@earendil-works/pi-durable";
import { PluginManager } from "../src/plugins.ts";
import { fileModuleRevision, loadExtension } from "../src/extension-loader.ts";
import { SkillManager } from "../src/skills.ts";

const here = new URL(".", import.meta.url).pathname;
let counter = 0;

/** Temp dir *inside the repo*, so a bare `@earendil-works/...` import in the module resolves. */
function repoScratchDir(prefix: string): string {
  counter += 1;
  const dir = join(here, `${prefix}-${String(process.pid)}-${String(counter)}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** A module whose `loadId` reveals which instance answered: one per evaluated module copy. */
function probeModule(name: string): string {
  return `const key = "__revision_probe_${String(process.pid)}";
globalThis[key] = (globalThis[key] ?? 0) + 1;

export default {
  name: ${JSON.stringify(name)},
  loadId: globalThis[key],
};
`;
}

function probeLoads(): number {
  const holder = globalThis as unknown as Record<string, number | undefined>;
  return holder[`__revision_probe_${String(process.pid)}`] ?? 0;
}

describe("ESM revisions (#117)", () => {
  it("changes the cache key when a file is rewritten with the same mtime", () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-revision-"));
    try {
      const file = join(dir, "module.ts");
      writeFileSync(file, "export const v = 1;\n");
      utimesSync(file, 1_000, 1_000);
      const first = fileModuleRevision(file);
      assert.ok(first !== undefined);

      // Force the *same* mtime as the first write: this is the same-second/coarse-timestamp case.
      writeFileSync(file, "export const v = 2000;\n");
      utimesSync(file, 1_000, 1_000);
      const second = fileModuleRevision(file);
      assert.ok(second !== undefined);
      assert.equal(second.split(":")[0], first.split(":")[0], "the timestamp is identical");
      assert.notEqual(second, first, "same timestamp, different size: still a new revision");
      assert.match(first, /^\d+:\d+$/, "revision is `mtimeNs:size`");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // #117 (P2): millisecond keys missed a same-size rewrite inside one millisecond — and the prose
  // claimed they did not. Two same-length writes now differ by nanosecond timestamp alone.
  it("changes the cache key for a same-size rewrite", () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-revision-size-"));
    try {
      const file = join(dir, "module.ts");
      writeFileSync(file, "export const v = 1;\n");
      const first = fileModuleRevision(file);
      writeFileSync(file, "export const v = 2;\n");
      const second = fileModuleRevision(file);
      const [firstTime = "", firstSize = ""] = (first ?? "").split(":");
      const [secondTime = "", secondSize = ""] = (second ?? "").split(":");
      assert.equal(firstSize, secondSize, "the premise: same byte length");
      assert.notEqual(firstTime, secondTime, "the nanosecond timestamp still moved");
      assert.notEqual(second, first, "a same-size rewrite is a new revision");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reuses the cached module for an unchanged revision and re-imports a changed one", async () => {
    const dir = repoScratchDir("revision-import");
    try {
      const file = join(dir, "probe.ts");
      writeFileSync(file, probeModule("probe-a"));
      const revision = fileModuleRevision(file)!;
      const baseline = probeLoads();

      const first = (await loadExtension(file, { revision })) as unknown as { loadId: number };
      assert.equal(first.loadId, baseline + 1);

      // Same revision = same URL = the module instance Node already holds: no leak.
      const again = (await loadExtension(file, { revision })) as unknown as { loadId: number };
      assert.equal(again.loadId, first.loadId, "unchanged file is not re-evaluated");
      assert.equal(probeLoads(), baseline + 1);

      // A rewrite gives a new revision and therefore a fresh module.
      writeFileSync(file, probeModule("probe-b"));
      const changed = fileModuleRevision(file)!;
      assert.notEqual(changed, revision);
      const fresh = (await loadExtension(file, { revision: changed })) as unknown as {
        loadId: number;
      };
      assert.ok(fresh.loadId > first.loadId, "a changed file is re-evaluated");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not re-import an unchanged plugin on reload", async () => {
    const dir = repoScratchDir("plugin-reload");
    try {
      const pluginsDir = join(dir, "plugins");
      mkdirSync(pluginsDir, { recursive: true });
      const entry = join(pluginsDir, "probe.ts");
      writeFileSync(entry, probeModule("probe-plugin"));

      const installed: Extension[] = [];
      const registry = {
        install: (extension: Extension) => installed.push(extension),
        uninstall: () => undefined,
      } as unknown as Registry;
      const configStore = {
        get: () => ({ plugins: { dir: pluginsDir, disabled: [] } }),
      } as unknown as ConstructorParameters<typeof PluginManager>[0]["configStore"];

      const manager = new PluginManager({
        registry,
        configStore,
        defaultPluginsDir: pluginsDir,
      });
      const baseline = probeLoads();

      const firstLoad = await manager.reload();
      assert.deepEqual(firstLoad.loaded, ["probe"]);
      assert.equal(probeLoads() - baseline, 1);

      const secondLoad = await manager.reload();
      assert.deepEqual(secondLoad.loaded, ["probe"]);
      assert.equal(
        probeLoads() - baseline,
        1,
        "a reload with no file change used to leak one module graph per plugin",
      );
      assert.equal(installed.length, 1, "the extension is installed once, not re-installed");

      writeFileSync(entry, probeModule("probe-plugin-2"));
      const thirdLoad = await manager.reload();
      assert.deepEqual(thirdLoad.loaded, ["probe"]);
      assert.deepEqual(thirdLoad.errors, []);
      assert.equal(probeLoads() - baseline, 2, "a changed plugin is re-imported");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("skill file reads (#117)", () => {
  it("reads each SKILL.md at most once per search() and show()", async () => {
    const dir = mkdtempSync(join(tmpdir(), "phoenix-skill-reads-"));
    try {
      const skillsDir = join(dir, "skills");
      const reads: string[] = [];
      for (const name of ["alpha", "beta", "gamma"]) {
        mkdirSync(join(skillsDir, name), { recursive: true });
        writeFileSync(
          join(skillsDir, name, "SKILL.md"),
          `# ${name} skill\n\nDoes ${name} things.\n`,
          "utf8",
        );
      }
      const manager = new SkillManager({
        // Only `snapshot()` is used by list/search/show; a stub keeps this a unit test.
        harness: {
          snapshot: async () => ({ usage: {}, drafts: {} }),
        } as unknown as Harness,
        skillsDir,
        readSkillFile: (path) => {
          reads.push(path);
          return readFileSync(path, "utf8");
        },
      });

      const context = {} as Parameters<SkillManager["search"]>[2];
      reads.length = 0;
      const hits = await manager.search("gamma", 10, context);
      assert.deepEqual(
        hits.map((hit) => hit.name),
        ["gamma"],
      );
      assert.equal(reads.length, 3, "three skills, three reads — not six");

      reads.length = 0;
      const shown = await manager.show("beta", context);
      assert.match(shown.content, /Does beta things/);
      assert.equal(reads.length, 3, "show() scans once, it does not re-read the shown file");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
