import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { MAX_FILES_PER_TREE } from "@pi-phoenix/core";
import type { TreeDiff } from "./types.ts";

export interface FileScan {
  files: string[];
  /** More files existed than the cap allows; `files` is a prefix, not the whole tree. */
  truncated: boolean;
}

const IGNORED_DIRS = new Set(["node_modules", ".git", "dist", "build", "coverage", "runtime"]);
const MAX_HASHED_FILE_BYTES = 2 * 1024 * 1024;

export function sortStrings(values: Iterable<string>): string[] {
  return [...values].toSorted((a, b) => a.localeCompare(b));
}

export function scanFilesRecursive(root: string, prefix = ""): FileScan {
  const absolute = prefix === "" ? root : join(root, prefix);
  if (!existsSync(absolute)) return { files: [], truncated: false };

  const collected: string[] = [];
  let truncated = false;
  const walk = (dirAbsolute: string, relDir: string): void => {
    let entries;
    try {
      entries = readdirSync(dirAbsolute, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (truncated) return;
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name)) continue;
        walk(join(dirAbsolute, entry.name), relDir === "" ? entry.name : `${relDir}/${entry.name}`);
        continue;
      }
      if (!entry.isFile()) continue;
      collected.push(relDir === "" ? entry.name : `${relDir}/${entry.name}`);
      if (collected.length >= MAX_FILES_PER_TREE) {
        truncated = true;
        return;
      }
    }
  };

  walk(absolute, "");
  return { files: collected.toSorted((a, b) => a.localeCompare(b)), truncated };
}

export function listFilesRecursive(root: string, prefix = ""): string[] {
  return scanFilesRecursive(root, prefix).files;
}

function hashFileContents(absolutePath: string): string {
  try {
    const stat = statSync(absolutePath);
    if (stat.size > MAX_HASHED_FILE_BYTES) {
      return `large:${String(stat.size)}`;
    }
    return createHash("sha256").update(readFileSync(absolutePath)).digest("hex");
  } catch {
    return "unreadable";
  }
}

function hashTree(root: string): { hashes: Map<string, string>; truncated: boolean } {
  const scan = scanFilesRecursive(root);
  const hashes = new Map<string, string>();
  for (const relPath of scan.files) {
    hashes.set(relPath, hashFileContents(join(root, relPath)));
  }
  return { hashes, truncated: scan.truncated };
}

export function diffTrees(rootA: string, rootB: string): TreeDiff {
  if (!existsSync(rootA) || !existsSync(rootB)) {
    return {
      equal: false,
      checked: 0,
      modified: [],
      onlyA: [],
      onlyB: [],
      error: `Missing directory: ${!existsSync(rootA) ? rootA : rootB}`,
    };
  }

  const a = hashTree(rootA);
  const b = hashTree(rootB);
  const keys = sortStrings(new Set([...a.hashes.keys(), ...b.hashes.keys()]));

  const modified: string[] = [];
  const onlyA: string[] = [];
  const onlyB: string[] = [];

  for (const key of keys) {
    const left = a.hashes.get(key);
    const right = b.hashes.get(key);
    if (left === undefined) {
      onlyB.push(key);
      continue;
    }
    if (right === undefined) {
      onlyA.push(key);
      continue;
    }
    if (left !== right) modified.push(key);
  }

  const result: TreeDiff = {
    equal: modified.length === 0 && onlyA.length === 0 && onlyB.length === 0,
    checked: keys.length,
    modified,
    onlyA,
    onlyB,
  };
  if (a.truncated || b.truncated) result.truncated = true;
  return result;
}

export function prefixDiff(diff: TreeDiff, prefix: string): TreeDiff {
  const withPrefix = (paths: string[]) => paths.map((path) => `${prefix}${path}`);
  const prefixed: TreeDiff = {
    equal: diff.equal,
    checked: diff.checked,
    modified: withPrefix(diff.modified),
    onlyA: withPrefix(diff.onlyA),
    onlyB: withPrefix(diff.onlyB),
  };
  if (diff.error !== undefined) prefixed.error = diff.error;
  if (diff.truncated === true) prefixed.truncated = true;
  return prefixed;
}

export function mergeTreeDiffs(diffs: TreeDiff[]): TreeDiff {
  const merged: TreeDiff = { equal: true, checked: 0, modified: [], onlyA: [], onlyB: [] };
  const errors: string[] = [];
  for (const diff of diffs) {
    merged.checked += diff.checked;
    merged.modified.push(...diff.modified);
    merged.onlyA.push(...diff.onlyA);
    merged.onlyB.push(...diff.onlyB);
    if (diff.error !== undefined) errors.push(diff.error);
  }
  merged.equal =
    errors.length === 0 &&
    merged.modified.length === 0 &&
    merged.onlyA.length === 0 &&
    merged.onlyB.length === 0;
  if (errors.length > 0) merged.error = errors.join("; ");
  if (diffs.some((diff) => diff.truncated === true)) merged.truncated = true;
  return merged;
}
