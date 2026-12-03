import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

/**
 * The watchdog must boot and serve the dashboard while agent code is broken. That promise is only
 * worth anything if its import graph is mechanically checked, so this test walks the real sources:
 *
 * 1. every import in `packages/watchdog/src/**` is `node:*` or a relative path;
 * 2. the only relative imports that leave `packages/watchdog/src` are the allowlisted core modules;
 * 3. those allowlisted modules are themselves free of bare specifiers in their **value** import graph.
 *
 * `import type` statements are skipped: Node's type stripping removes them entirely, so they cannot
 * load a module at runtime. That is the mechanism the watchdog relies on — not a convention.
 *
 * `#139` review: `control-ui.ts` used to call `defineDoc()` at module scope, so importing one
 * constant from it loaded `@earendil-works/pi-durable` into the supervisor. This test would have
 * caught that; the split into `control-ui-prompt-doc.ts` is what makes it true again.
 */

const here = dirname(fileURLToPath(import.meta.url));
const packagesDir = resolve(here, "..", "..");
const watchdogSrc = join(packagesDir, "watchdog", "src");
const coreSrc = join(packagesDir, "core", "src");
const backupsSrc = join(packagesDir, "backups", "src");

/**
 * The watchdog may import exactly **one** core module: `core/src/node.ts`, core's explicit
 * node-only surface (#122). Everything the supervisor shares with the agent — the backup set
 * implementation, the Control UI contract, the #131/#132 credential resolver and audit writer —
 * is re-exported from there, so the boundary is a single file instead of a list that grows
 * quietly. The rule below walks that file's transitive relative imports, which is what keeps the
 * surface node-builtin-only.
 */
const ALLOWED_CORE_MODULES = new Set([join(coreSrc, "node.ts")]);

type ImportRef = { specifier: string; typeOnly: boolean; line: number };

/**
 * Import specifiers from one source file, including multi-line clauses and side-effect imports.
 * Statements are collected line-wise until the terminating `;` that oxfmt emits, so an `export`
 * without a `from` cannot swallow a later import.
 */
function importRefs(source: string): ImportRef[] {
  const lines = source.split("\n");
  const refs: ImportRef[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const head = /^\s*(?:import|export)\b/.exec(lines[index] ?? "");
    if (!head) continue;
    let statement = (lines[index] ?? "").trim();
    let end = index;
    while (!/;\s*$/.test(statement) && end - index < 40 && end + 1 < lines.length) {
      end += 1;
      statement += `\n${lines[end]}`;
    }
    const typeOnly = /^(?:import|export)\s+type\b/.test(statement);
    const specifier =
      /from\s*["']([^"']+)["']/.exec(statement)?.[1] ??
      /^import\s*["']([^"']+)["']/.exec(statement)?.[1];
    if (specifier === undefined) continue;
    refs.push({ specifier, typeOnly, line: index + 1 });
  }
  // `await import("…")` would load a module just as surely as a static import.
  for (const match of source.matchAll(/\bimport\s*\(\s*["']([^"']+)["']\s*\)/g)) {
    const before = source.slice(0, match.index);
    refs.push({ specifier: match[1] as string, typeOnly: false, line: before.split("\n").length });
  }
  return refs;
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".ts"))
    .map((entry) => join(entry.parentPath, entry.name));
}

const isBuiltin = (specifier: string): boolean => specifier.startsWith("node:");
const isRelative = (specifier: string): boolean =>
  specifier.startsWith("./") || specifier.startsWith("../");

const label = (file: string): string => relative(packagesDir, file);

describe("watchdog imports stay builtin-only (#139 review)", () => {
  const files = sourceFiles(watchdogSrc);

  it("finds the sources it is supposed to check", () => {
    // A walk that silently found nothing would pass every assertion below.
    assert.ok(files.length >= 10, `expected the watchdog sources, found ${files.length}`);
    assert.ok(files.some((file) => label(file) === join("watchdog", "src", "dashboard.ts")));
  });

  it("imports nothing but node builtins and its own files", () => {
    const offenders: string[] = [];
    for (const file of files) {
      for (const ref of importRefs(readFileSync(file, "utf8"))) {
        if (ref.typeOnly) continue;
        if (isBuiltin(ref.specifier)) continue;
        if (isRelative(ref.specifier)) {
          const target = resolve(dirname(file), ref.specifier);
          if (target.startsWith(watchdogSrc + sep)) continue;
          if (ALLOWED_CORE_MODULES.has(target)) continue;
          offenders.push(
            `${label(file)}:${ref.line} imports ${ref.specifier} — only ${[...ALLOWED_CORE_MODULES]
              .map(label)
              .join(", ")} may be imported from outside packages/watchdog/src`,
          );
          continue;
        }
        offenders.push(`${label(file)}:${ref.line} imports bare specifier "${ref.specifier}"`);
      }
    }
    assert.deepEqual(offenders, []);
  });

  it("keeps the allowlisted core modules free of bare value imports", () => {
    const offenders: string[] = [];
    const seen = new Set<string>();
    // Worker source is loaded by URL rather than import(), so include it explicitly in the graph.
    const queue = [...ALLOWED_CORE_MODULES, join(backupsSrc, "worker.ts")];
    while (queue.length > 0) {
      const file = queue.pop() as string;
      if (seen.has(file)) continue;
      seen.add(file);
      for (const ref of importRefs(readFileSync(file, "utf8"))) {
        // Type-only imports are erased by Node before the module ever loads, which is why
        // `control-ui.ts` may keep `import type … from "./session-contract.ts"` without dragging
        // any runtime dependency into the supervisor.
        if (ref.typeOnly) continue;
        if (isBuiltin(ref.specifier)) continue;
        if (isRelative(ref.specifier)) {
          const target = resolve(dirname(file), ref.specifier);
          if (target.startsWith(coreSrc + sep) || target.startsWith(backupsSrc + sep))
            queue.push(target);
          continue;
        }
        offenders.push(`${label(file)}:${ref.line} imports bare specifier "${ref.specifier}"`);
      }
    }
    assert.deepEqual(offenders, []);
    assert.ok(seen.has(join(coreSrc, "control-ui.ts")), "the walk reached control-ui.ts");
    assert.ok(
      seen.has(join(backupsSrc, "index.ts")),
      "the walk reached the extracted backup engine",
    );
    assert.ok(seen.has(join(backupsSrc, "worker.ts")), "the walk reached the backup worker");
  });
});
