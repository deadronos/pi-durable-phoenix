import { realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, relative, resolve } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import {
  type ConversationId,
  defineDoc,
  type Harness,
  ROOT_CONVERSATION_ID,
} from "@earendil-works/pi-durable";
import type { PhoenixBehaviorConfig, UserRole } from "./phoenix-config.ts";

export const ConversationRoleDoc = defineDoc<{ role: UserRole; userId: number }>({
  kind: "phoenix.role",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "current",
  initial: () => ({ role: "owner", userId: 0 }),
  checkpointWhen: () => false,
});

export const UserConversationsDoc = defineDoc<{ byUserId: Record<string, ConversationId> }>({
  kind: "phoenix.user_conversations",
  version: 1,
  scope: "session",
  initial: () => ({ byUserId: {} }),
  checkpointWhen: () => false,
});

export interface ResolvedUserAccess {
  allowed: boolean;
  userId: number;
  role: UserRole;
  persona: string;
  maxTurns?: number;
}

export function resolveUserAccess(
  userId: number,
  behavior: PhoenixBehaviorConfig,
): ResolvedUserAccess {
  const key = String(userId);
  const explicit = behavior.roles.users[key];
  if (explicit !== undefined) {
    return {
      allowed: true,
      userId,
      role: explicit.role,
      persona: explicit.persona ?? behavior.personas.defaultPersona,
      maxTurns: explicit.maxTurns,
    };
  }

  if (behavior.roles.allowlistOnly) {
    return {
      allowed: false,
      userId,
      role: behavior.roles.defaultRole,
      persona: behavior.personas.defaultPersona,
    };
  }

  return {
    allowed: true,
    userId,
    role: behavior.roles.defaultRole,
    persona: behavior.personas.defaultPersona,
    maxTurns: behavior.roles.defaultRole === "guest" ? 5 : undefined,
  };
}

/**
 * What the filesystem will actually open, not what the string says.
 *
 * `realpathSync` resolves every symlink on the path, but only for a path that exists — and the target
 * of a `write` usually does not. So the longest existing prefix is canonicalised and the rest is
 * appended lexically: a path that does not exist yet cannot itself be a symlink, while a symlinked
 * *directory* above it (`workspace/link -> /etc`) is resolved and therefore caught.
 *
 * Returns `undefined` when the prefix cannot be resolved for any reason other than "not there yet"
 * (a symlink loop, a permission error on a parent): such a path is treated as outside.
 */
function canonicalPath(target: string): string | undefined {
  let current = target;
  const tail: string[] = [];
  for (;;) {
    try {
      const real = realpathSync(current);
      return tail.length === 0 ? real : resolve(real, ...tail.toReversed());
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") return undefined;
      const parent = dirname(current);
      if (parent === current) return tail.length === 0 ? current : undefined;
      tail.push(basename(current));
      current = parent;
    }
  }
}

/**
 * Is `targetPath` inside `rootDir` **after resolving symlinks** (#114)?
 *
 * The check used to be purely lexical, so a symlink inside an allowed directory pointed anywhere:
 * `workspace/notes -> /etc` passed the `trusted` read scope and the `owner` write guard for
 * `workspace/notes/passwd`. Both sides are canonicalised now.
 */
export function isWithinDir(targetPath: string, rootDir: string, baseDir?: string): boolean {
  const resolvedRoot = resolve(rootDir);
  const resolvedTarget = isAbsolute(targetPath)
    ? resolve(targetPath)
    : resolve(baseDir ?? resolvedRoot, targetPath);
  const realRoot = canonicalPath(resolvedRoot);
  const realTarget = canonicalPath(resolvedTarget);
  if (realRoot === undefined || realTarget === undefined) return false;
  const rel = relative(realRoot, realTarget);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/**
 * Where a conversation of this role runs.
 *
 * One definition, used both when the conversation is configured (`runtime.prepareConversation`) and
 * when a tool path is resolved against it: a relative path means "relative to the cwd the model is
 * told about", and a second, separately-derived base is how the persona guard came to check paths
 * against `dataDir` while the subagent's cwd was the staging slot (#114).
 */
export function roleCwd(
  role: UserRole,
  dirs: { stagingDir: string; workspaceDir?: string; dataDir: string },
): string {
  return role === "owner" ? dirs.stagingDir : (dirs.workspaceDir ?? dirs.dataDir);
}

export interface ToolAccessContext {
  role: UserRole;
  toolName: string;
  rawPath?: string;
  cwd?: string;
  stagingDir: string;
  workspaceDir?: string;
  personasDir: string;
  /** Directories whose files hot-reload, so editing them in place is allowed (slot hot zone). */
  hotDirs?: readonly string[];
  allowedDataFiles: readonly string[];
  behavior: PhoenixBehaviorConfig;
}

/**
 * Tools a non-owner role may still reach, beyond the Phoenix prefixes handled above.
 *
 * This is an allowlist, deliberately: everything else — MCP server tools (`mcp__*`), plugin and
 * hot-zone tools, anything a future extension registers — is owner-only. Before #114 the rule was
 * the other way round ("not a known Phoenix tool → allowed if custom tools are on"), so a guest
 * could call an MCP server the owner had never reviewed.
 */
const NON_OWNER_TOOLS: ReadonlySet<string> = new Set([
  // Built-ins: the role blocks below scope them (and keep their own, more precise messages).
  "read",
  "write",
  "edit",
  "bash",
  // Read-only discovery and chat helpers.
  "codemode",
  "tool_search",
  "current_time",
  "skill_list",
  "skill_search",
  "skill_show",
]);

export function evaluateToolPermission(ctx: ToolAccessContext): string | undefined {
  const { role, toolName, behavior } = ctx;

  // Global behavior toggles from phoenix.config.json
  if (toolName === "bash" && !behavior.tools.enableShell) {
    return "Shell tool (`bash`) is disabled in phoenix.config.json.";
  }
  if (
    (toolName === "read" || toolName === "write" || toolName === "edit") &&
    !behavior.tools.enableCodingTools
  ) {
    return `Coding tool (\`${toolName}\`) is disabled in phoenix.config.json.`;
  }
  if (
    toolName !== "read" &&
    toolName !== "write" &&
    toolName !== "edit" &&
    toolName !== "bash" &&
    !toolName.startsWith("phoenix_") &&
    !toolName.startsWith("cron_") &&
    !toolName.startsWith("memory_") &&
    !toolName.startsWith("skill_") &&
    !behavior.tools.enableCustomTools
  ) {
    return `Custom tool (\`${toolName}\`) is disabled in phoenix.config.json.`;
  }

  // Administration, delegation, scheduling and private memory tools are owner-only.
  if (
    (toolName.startsWith("phoenix_") ||
      toolName.startsWith("cron_") ||
      toolName.startsWith("subagent_") ||
      // Talking to another session is delegation: a guest must not address one (#128 review P2-8).
      toolName.startsWith("session_") ||
      toolName.startsWith("memory_") ||
      // A guest who can drive the shared desktop can read the owner's persisted browser session.
      toolName.startsWith("desktop_") ||
      toolName === "skill_invoke" ||
      toolName === "skill_drafts") &&
    role !== "owner"
  ) {
    return `Tool \`${toolName}\` requires role "owner" (current role: "${role}").`;
  }

  // Everything that is not an allowlisted non-owner tool is owner-only: MCP (`mcp__*`), plugin and
  // hot-zone tools, and any extension that registers under a name this file does not know (#114).
  if (role !== "owner" && !NON_OWNER_TOOLS.has(toolName)) {
    return `Tool \`${toolName}\` requires role "owner" (current role: "${role}").`;
  }

  // Guest role: chat & safe custom tools only
  if (role === "guest") {
    if (toolName === "read" || toolName === "write" || toolName === "edit" || toolName === "bash") {
      return `Tool \`${toolName}\` is not permitted for role "guest".`;
    }
    return undefined;
  }

  // Trusted role: no shell or file writes; read scoped to workspace/personas
  if (role === "trusted") {
    if (toolName === "bash" || toolName === "write" || toolName === "edit") {
      return `Tool \`${toolName}\` is not permitted for role "trusted".`;
    }
    if (toolName === "read" && ctx.rawPath !== undefined) {
      const readRoots = [ctx.personasDir];
      if (ctx.workspaceDir !== undefined) readRoots.push(ctx.workspaceDir);
      const canRead = readRoots.some((dir) => isWithinDir(ctx.rawPath!, dir, ctx.cwd));
      if (!canRead) {
        return `Read access for role "trusted" is scoped to ${readRoots.join(" or ")}. Refused path: ${ctx.rawPath}`;
      }
    }
    return undefined;
  }

  // Owner role: enforce staging/workspace/personas/config write guard so liveDir is never mutated
  if (toolName === "write" || toolName === "edit") {
    if (ctx.rawPath === undefined) return undefined;
    const base = ctx.cwd ?? ctx.stagingDir;
    const resolvedTarget = isAbsolute(ctx.rawPath)
      ? resolve(ctx.rawPath)
      : resolve(base, ctx.rawPath);

    const writeDirs = [ctx.stagingDir, ctx.personasDir];
    if (ctx.workspaceDir !== undefined) {
      writeDirs.push(ctx.workspaceDir);
    }
    // Deliberate, narrow exception to "never touch the live slot": hot-zone files are
    // validated on import and the previous version keeps serving if they break.
    for (const hotDir of ctx.hotDirs ?? []) {
      writeDirs.push(hotDir);
    }

    const inAllowedDir = writeDirs.some((dir) => isWithinDir(ctx.rawPath!, dir, base));
    const isAllowedFile = ctx.allowedDataFiles.some((file) => resolve(file) === resolvedTarget);

    if (!inAllowedDir && !isAllowedFile) {
      return `Writes are restricted to ${writeDirs.join(", ")} (plus ${ctx.allowedDataFiles.join(", ")}). Refused path: ${ctx.rawPath}`;
    }
  }

  return undefined;
}

export async function getOrCreateUserConversationId(
  harness: Harness,
  access: ResolvedUserAccess,
  primaryOwnerId: number,
  context: Context,
): Promise<ConversationId> {
  if (access.role === "owner" && (primaryOwnerId === 0 || access.userId === primaryOwnerId)) {
    // Keep primary owner on root conversation to preserve existing history
    await harness.commit(async (tx) => {
      const doc = await tx.doc(ConversationRoleDoc, ROOT_CONVERSATION_ID);
      doc.role = "owner";
      doc.userId = access.userId;
    }, context);
    return ROOT_CONVERSATION_ID;
  }

  const key = String(access.userId);
  return await harness.commit(async (tx) => {
    const mapping = await tx.doc(UserConversationsDoc);
    const existing = mapping.byUserId[key];
    if (existing !== undefined) {
      const roleDoc = await tx.doc(ConversationRoleDoc, existing);
      roleDoc.role = access.role;
      roleDoc.userId = access.userId;
      return existing;
    }

    const created = await tx.createConversation({
      ownership: { kind: "ownerless" },
    });
    mapping.byUserId[key] = created.id;

    const roleDoc = await tx.doc(ConversationRoleDoc, created.id);
    roleDoc.role = access.role;
    roleDoc.userId = access.userId;
    return created.id;
  }, context);
}
