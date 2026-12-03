import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const MAX_AGENTS_MD_LINES = 80;
export const MAX_ENTRIES_PER_TOPIC = 8;
export const MAX_TOTAL_ENTRIES = 15;
export const MAX_ENTRY_AGE_DAYS = 30;

const TIMESTAMP_LINE_RE = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?Z)(?:\s+\[[^\]]+\])?$/;
const MARKDOWN_LINK_RE = /\[[^\]]+\]\(([^)]+)\)/g;

export interface DocDriftRule {
  label: string;
  matchesCode: (relPath: string) => boolean;
  expectedDocs: readonly string[];
  /**
   * Learning topic files that legitimately cover this rule's subject area.
   *
   * A learning edit counts as a doc update only for the rules it maps to. It used to be a single
   * `anyLearningTouched` flag, so appending to `learnings/toolchain.md` silenced drift warnings for
   * deploy or architecture changes too (#123).
   */
  learningsTopics: readonly string[];
}

export const DOC_DRIFT_RULES: readonly DocDriftRule[] = [
  {
    label: "toolchain / config",
    matchesCode: (p) =>
      p === "package.json" ||
      p === "pnpm-workspace.yaml" ||
      p === "tsconfig.base.json" ||
      p === ".oxlintrc.json" ||
      p === ".oxfmtrc.json" ||
      /^packages\/[^/]+\/(package|tsconfig)\.json$/.test(p),
    expectedDocs: ["docs/agents/tech-stack.md", "docs/agents/conventions.md"],
    learningsTopics: ["docs/agents/learnings/toolchain.md"],
  },
  {
    label: "deploy / runtime",
    matchesCode: (p) =>
      p === "Dockerfile" ||
      /^docker-compose.*\.yml$/.test(p) ||
      p.startsWith("deploy/") ||
      p === "packages/watchdog/src/bootstrap.ts" ||
      p === "packages/core/src/deploy-report.ts" ||
      p.startsWith("packages/core/src/deploy/") ||
      p === "packages/agent/src/deploy-report.ts" ||
      p.startsWith("packages/agent/src/deploy/"),
    expectedDocs: ["docs/agents/deploy-and-runtime.md"],
    learningsTopics: ["docs/agents/learnings/deploy.md"],
  },
  {
    label: "package architecture",
    matchesCode: (p) => /^packages\/[^/]+\/src\//.test(p),
    expectedDocs: ["docs/agents/architecture.md"],
    learningsTopics: ["docs/agents/learnings/runtime.md"],
  },
];

export interface LearningEntry {
  file: string;
  timestampIso: string;
  timestampMs: number;
  body: string;
}

export interface AgentDocsCheckResult {
  ok: boolean;
  errors: string[];
  warnings: string[];
  stats: {
    agentsMdLines: number;
    topicFiles: number;
    totalLearnings: number;
  };
}

export interface CheckAgentDocsOptions {
  repoRoot: string;
  nowMs?: number;
  changedFiles?: string[];
}

function extractRelativeMarkdownLinks(markdown: string): string[] {
  const links: string[] = [];
  for (const match of markdown.matchAll(MARKDOWN_LINK_RE)) {
    const rawTarget = match[1]?.trim();
    if (!rawTarget) continue;
    if (
      rawTarget.startsWith("http://") ||
      rawTarget.startsWith("https://") ||
      rawTarget.startsWith("#") ||
      rawTarget.startsWith("mailto:")
    ) {
      continue;
    }
    const cleanTarget = rawTarget.split("#")[0]?.trim();
    if (cleanTarget) {
      links.push(cleanTarget);
    }
  }
  return links;
}

export function parseLearningFile(
  fileLabel: string,
  content: string,
): { entries: LearningEntry[]; errors: string[] } {
  const errors: string[] = [];
  const entries: LearningEntry[] = [];
  const normalized = content.replace(/\r\n/g, "\n").trim();

  if (normalized.length === 0) {
    errors.push(`${fileLabel}: file is empty (expected "# Learnings: <Topic>" header).`);
    return { entries, errors };
  }

  const blocks = normalized.split(/\n{2,}/).map((b) => b.trim());
  const header = blocks[0];
  if (!header || !header.startsWith("# Learnings:")) {
    errors.push(`${fileLabel}: first line must start with "# Learnings: <Topic>".`);
  }

  for (let i = 1; i < blocks.length; i++) {
    const block = blocks[i];
    if (!block) continue;
    const lines = block.split("\n");
    const firstLine = lines[0]?.trim() ?? "";
    const tsMatch = TIMESTAMP_LINE_RE.exec(firstLine);
    if (!tsMatch) {
      errors.push(
        `${fileLabel}: entry #${String(i)} must start with an ISO-8601 UTC timestamp line (e.g. "2026-11-30T17:05Z [tag]"), got: ${JSON.stringify(firstLine)}`,
      );
      continue;
    }

    const timestampIso = tsMatch[1] ?? firstLine;
    const timestampMs = Date.parse(timestampIso);
    if (Number.isNaN(timestampMs)) {
      errors.push(`${fileLabel}: entry #${String(i)} has unparseable timestamp "${timestampIso}".`);
      continue;
    }

    const body = lines.slice(1).join("\n").trim();
    if (body.length === 0) {
      errors.push(
        `${fileLabel}: entry #${String(i)} (${timestampIso}) is missing learning text on the following line(s).`,
      );
      continue;
    }

    entries.push({ file: fileLabel, timestampIso, timestampMs, body });
  }

  return { entries, errors };
}

export function checkAgentDocs(options: CheckAgentDocsOptions): AgentDocsCheckResult {
  const { repoRoot } = options;
  const nowMs = options.nowMs ?? Date.now();
  const errors: string[] = [];
  const warnings: string[] = [];

  // 1. Validate root AGENTS.md exists, line budget, and links
  const agentsMdPath = join(repoRoot, "AGENTS.md");
  let agentsMdLines = 0;
  if (!existsSync(agentsMdPath)) {
    errors.push("Missing root AGENTS.md.");
  } else {
    const agentsContent = readFileSync(agentsMdPath, "utf8");
    agentsMdLines = agentsContent.replace(/\r\n/g, "\n").split("\n").length;
    if (agentsMdLines > MAX_AGENTS_MD_LINES) {
      errors.push(
        `AGENTS.md has ${String(agentsMdLines)} lines (max ${String(MAX_AGENTS_MD_LINES)}). Keep AGENTS.md minimal and move details into docs/agents/.`,
      );
    }
    for (const relLink of extractRelativeMarkdownLinks(agentsContent)) {
      const target = resolve(repoRoot, relLink);
      if (!existsSync(target)) {
        errors.push(`AGENTS.md links to missing file: ${relLink}`);
      }
    }
  }

  // 2. Validate docs/agents/learnings/ topic files and consolidation thresholds
  const learningsDir = join(repoRoot, "docs", "agents", "learnings");
  const allEntries: LearningEntry[] = [];
  let topicFiles = 0;

  if (!existsSync(learningsDir)) {
    errors.push("Missing docs/agents/learnings/ directory.");
  } else {
    const readmePath = join(learningsDir, "README.md");
    let readmeLinks = new Set<string>();
    if (!existsSync(readmePath)) {
      errors.push("Missing docs/agents/learnings/README.md.");
    } else {
      const readmeContent = readFileSync(readmePath, "utf8");
      const links = extractRelativeMarkdownLinks(readmeContent);
      readmeLinks = new Set(links);
      for (const relLink of links) {
        const target = resolve(learningsDir, relLink);
        if (!existsSync(target)) {
          errors.push(`docs/agents/learnings/README.md links to missing file: ${relLink}`);
        }
      }
    }

    const mdFiles = readdirSync(learningsDir)
      .filter((f) => f.endsWith(".md") && f !== "README.md")
      .toSorted();
    topicFiles = mdFiles.length;

    for (const file of mdFiles) {
      const relLabel = `docs/agents/learnings/${file}`;
      if (!readmeLinks.has(file)) {
        errors.push(`${relLabel} is not indexed in docs/agents/learnings/README.md.`);
      }

      const content = readFileSync(join(learningsDir, file), "utf8");
      const parsed = parseLearningFile(relLabel, content);
      errors.push(...parsed.errors);
      allEntries.push(...parsed.entries);

      if (parsed.entries.length >= MAX_ENTRIES_PER_TOPIC) {
        warnings.push(
          `Consolidation suggested: ${relLabel} has ${String(parsed.entries.length)} entries (threshold ${String(MAX_ENTRIES_PER_TOPIC)}). Promote durable patterns into docs/agents/*.md and prune.`,
        );
      }
    }

    if (allEntries.length >= MAX_TOTAL_ENTRIES) {
      warnings.push(
        `Consolidation suggested: docs/agents/learnings/ has ${String(allEntries.length)} total entries (threshold ${String(MAX_TOTAL_ENTRIES)}). Consider consolidating into canonical docs/agents/*.md files.`,
      );
    }

    const maxAgeMs = MAX_ENTRY_AGE_DAYS * 24 * 60 * 60 * 1000;
    const staleFiles = new Set<string>();
    for (const entry of allEntries) {
      if (nowMs - entry.timestampMs > maxAgeMs) {
        staleFiles.add(entry.file);
      }
    }
    if (staleFiles.size > 0) {
      warnings.push(
        `Consolidation suggested: entries older than ${String(MAX_ENTRY_AGE_DAYS)} days found in ${[...staleFiles].toSorted().join(", ")}. Review for promotion or pruning.`,
      );
    }
  }

  // 3. Advisory doc-drift alerts against changed files
  if (options.changedFiles && options.changedFiles.length > 0) {
    const changedSet = new Set(options.changedFiles);

    for (const rule of DOC_DRIFT_RULES) {
      const matchedCode = options.changedFiles.filter((f) => rule.matchesCode(f));
      if (matchedCode.length === 0) continue;

      // Per rule, per topic: an unrelated learning file must not mask this rule's drift (#123).
      const docUpdated =
        rule.expectedDocs.some((doc) => changedSet.has(doc)) ||
        rule.learningsTopics.some((topic) => changedSet.has(topic));
      if (!docUpdated) {
        const sample = matchedCode.slice(0, 3).join(", ");
        const extra = matchedCode.length > 3 ? ` (+${String(matchedCode.length - 3)} more)` : "";
        warnings.push(
          `Doc-drift check (${rule.label}): changed ${sample}${extra} without updating ${rule.expectedDocs.join(" or ")}. Verify docs are still accurate.`,
        );
      }
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    stats: {
      agentsMdLines,
      topicFiles,
      totalLearnings: allEntries.length,
    },
  };
}

function detectChangedFiles(repoRoot: string, baseRef?: string): string[] {
  const files = new Set<string>();
  const resolvedBase =
    baseRef ?? (process.env.GITHUB_BASE_REF ? `origin/${process.env.GITHUB_BASE_REF}` : undefined);

  if (resolvedBase) {
    try {
      const out = execFileSync("git", ["diff", "--name-only", `${resolvedBase}...HEAD`], {
        cwd: repoRoot,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      });
      for (const line of out.split("\n")) {
        const trimmed = line.trim();
        if (trimmed) files.add(trimmed);
      }
    } catch {
      // Base ref may not exist in shallow clones; fall back to working tree diff
    }
  }

  try {
    const status = execFileSync("git", ["status", "--porcelain", "-uall"], {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    for (const line of status.split("\n")) {
      const filePart = line.slice(3).trim();
      if (!filePart) continue;
      const renamedTarget = filePart.includes(" -> ") ? filePart.split(" -> ").at(-1) : filePart;
      if (renamedTarget) files.add(renamedTarget);
    }
  } catch {
    // Ignore if git is unavailable
  }

  return [...files].toSorted();
}

const isMain =
  process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  const thisDir = dirname(fileURLToPath(import.meta.url));
  const repoRoot = resolve(thisDir, "..");
  const baseIdx = process.argv.indexOf("--base");
  const baseRef = baseIdx !== -1 ? process.argv[baseIdx + 1] : undefined;
  const changedFiles = detectChangedFiles(repoRoot, baseRef);
  const result = checkAgentDocs({ repoRoot, changedFiles });
  const isGitHubActions = process.env.GITHUB_ACTIONS === "true";

  for (const warn of result.warnings) {
    if (isGitHubActions) {
      console.log(`::warning::${warn}`);
    } else {
      console.warn(`[WARN] ${warn}`);
    }
  }

  for (const err of result.errors) {
    if (isGitHubActions) {
      console.error(`::error::${err}`);
    } else {
      console.error(`[FAIL] ${err}`);
    }
  }

  console.log(
    `[docs:check] AGENTS.md=${String(result.stats.agentsMdLines)}/${String(MAX_AGENTS_MD_LINES)} lines, topics=${String(result.stats.topicFiles)}, learnings=${String(result.stats.totalLearnings)}, warnings=${String(result.warnings.length)}, errors=${String(result.errors.length)}`,
  );

  if (!result.ok) {
    process.exitCode = 1;
  }
}
