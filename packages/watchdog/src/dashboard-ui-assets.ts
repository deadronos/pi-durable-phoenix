import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/**
 * Control UI assets are real files (`src/ui/**`) rather than template strings so that `tsc`
 * (`checkJs`), `oxlint` and `oxfmt` actually see them. They are read at runtime instead of being
 * inlined at build time, because the watchdog has no build step: it ships as source and runs
 * straight from `src/` (`node src/watchdog.ts`, Node's type stripping).
 *
 * The cost of that choice is that the asset directory has to travel with `src/`. Every deployment
 * path copies the whole of `packages/watchdog/src` (the image does `COPY packages ./packages`;
 * slot seeding copies `src`), so `ui/` is always beside this file. If a copy ever drops it, the
 * read fails loudly here — naming the missing file and the directory it was looked for — instead
 * of serving a blank dashboard that looks like a JavaScript bug in the browser.
 *
 * Resolution is `import.meta.url`-relative, never `process.cwd()`-relative, so it works from any
 * working directory (the image runs `node packages/watchdog/src/watchdog.ts` from `/app`).
 */
const UI_DIR = new URL("./ui/", import.meta.url);

const cache = new Map<string, string>();

/** Read a Control UI asset by its path inside `src/ui/`, e.g. `"client/main.js"`. */
export function readUiAsset(name: string): string {
  const cached = cache.get(name);
  if (cached !== undefined) return cached;
  let text: string;
  try {
    text = readFileSync(new URL(name, UI_DIR), "utf8");
  } catch (error) {
    throw new Error(
      `Watchdog Control UI asset "${name}" could not be read from ${fileURLToPath(UI_DIR)}. ` +
        "The watchdog ships its sources, so deploy the whole of packages/watchdog/src " +
        "(including src/ui/) — a copy that only takes *.ts files cannot render the dashboard.",
      { cause: error },
    );
  }
  cache.set(name, text);
  return text;
}

/**
 * Indent an asset so it reads naturally inside the served HTML. Re-indenting is what keeps the
 * `.css`/`.js` files themselves format-clean at column 0 while the inline `<style>`/`<script>`
 * blocks stay indented exactly as before — the served bytes are unchanged, which is what the
 * dashboard contract tests pin.
 */
export function indentAsset(text: string, pad: string): string {
  return text
    .split("\n")
    .map((line) => (line.length === 0 ? line : pad + line))
    .join("\n");
}

/** Join client script fragments in load order, the way the browser will run them. */
export function joinScriptParts(parts: readonly string[]): string {
  return parts.join("\n");
}
