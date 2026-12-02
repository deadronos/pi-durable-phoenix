import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { createDefaultPhoenixConfig } from "../src/phoenix-config.ts";
import { evaluateToolPermission, isWithinDir } from "../src/roles.ts";

function tempRoot(): string {
  return mkdtempSync(join(tmpdir(), "phoenix-roles-"));
}

describe("isWithinDir resolves symlinks (#114)", () => {
  it("refuses a path that reaches outside through a symlinked directory", () => {
    const root = tempRoot();
    try {
      const workspace = join(root, "workspace");
      const secrets = join(root, "secrets");
      mkdirSync(workspace, { recursive: true });
      mkdirSync(secrets, { recursive: true });
      writeFileSync(join(secrets, "id_rsa"), "private", "utf8");
      // The escape: a link inside the allowed tree that points out of it.
      symlinkSync(secrets, join(workspace, "notes"));

      assert.equal(
        isWithinDir(join(workspace, "notes", "id_rsa"), workspace),
        false,
        "a symlinked directory must not extend the allowed tree",
      );
      assert.equal(
        isWithinDir("notes/id_rsa", workspace),
        false,
        "the same escape via a relative path and the same base",
      );
      // The lexical check this replaced said yes: prove the fixture is a real escape, not a typo.
      const lexicalTarget = join(workspace, "notes", "id_rsa");
      assert.ok(lexicalTarget.startsWith(workspace));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("refuses a symlinked file even though the link itself sits inside the tree", () => {
    const root = tempRoot();
    try {
      const workspace = join(root, "workspace");
      mkdirSync(workspace, { recursive: true });
      const secret = join(root, "shadow");
      writeFileSync(secret, "root:hash", "utf8");
      symlinkSync(secret, join(workspace, "looks-local.txt"));
      assert.equal(isWithinDir(join(workspace, "looks-local.txt"), workspace), false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("still allows ordinary paths inside the tree, including ones that do not exist yet", () => {
    const root = tempRoot();
    try {
      const workspace = join(root, "workspace");
      mkdirSync(join(workspace, "src", "deep"), { recursive: true });
      writeFileSync(join(workspace, "src", "a.txt"), "x", "utf8");
      assert.equal(isWithinDir(join(workspace, "src", "a.txt"), workspace), true);
      assert.equal(isWithinDir(join(workspace, "src", "deep", "new.txt"), workspace), true);
      assert.equal(isWithinDir("src/deep/new.txt", workspace), true);
      assert.equal(isWithinDir(workspace, workspace), true, "the root is inside itself");
      assert.equal(
        isWithinDir(join(root, "elsewhere.txt"), workspace),
        false,
        "a plain sibling is still outside",
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("blocks the owner write guard and the trusted read scope through a symlink", () => {
    const root = tempRoot();
    try {
      const workspace = join(root, "workspace");
      const staging = join(root, "slots", "green");
      const personas = join(workspace, "personas");
      const outside = join(root, "outside");
      for (const dir of [workspace, staging, personas, outside])
        mkdirSync(dir, { recursive: true });
      const behavior = createDefaultPhoenixConfig({
        telegramBotToken: "",
        allowedTelegramUserId: 1,
        provider: "faux",
        modelId: "faux-1",
        dataDir: join(root, "data"),
        liveDir: join(root, "slots", "blue"),
        stagingDir: staging,
        workspaceDir: workspace,
        slot: "blue",
        generation: 1,
        heartbeatIntervalMs: 1_000,
        headless: true,
      });
      symlinkSync(outside, join(workspace, "escape"));

      const base = {
        stagingDir: staging,
        workspaceDir: workspace,
        personasDir: personas,
        allowedDataFiles: [],
        behavior,
      };
      const denied = evaluateToolPermission({
        ...base,
        role: "owner",
        toolName: "write",
        rawPath: join(workspace, "escape", "owned.txt"),
      });
      assert.match(
        denied ?? "",
        /Writes are restricted to/,
        `a symlink out of the workspace must not carry write permission (got ${String(denied)})`,
      );

      const allowed = evaluateToolPermission({
        ...base,
        role: "owner",
        toolName: "write",
        rawPath: join(workspace, "kept.txt"),
      });
      assert.equal(allowed, undefined, "a normal workspace write is still allowed");

      const readDenied = evaluateToolPermission({
        ...base,
        role: "trusted",
        toolName: "read",
        rawPath: join(workspace, "escape", "secret.txt"),
      });
      assert.match(readDenied ?? "", /Read access for role "trusted" is scoped to/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("stays correct when the root itself is reached through a symlink", () => {
    const root = tempRoot();
    try {
      const real = join(root, "real");
      mkdirSync(real, { recursive: true });
      const alias = join(root, "alias");
      symlinkSync(real, alias);
      // Both spellings of the same directory must agree.
      assert.equal(isWithinDir(join(real, "a.txt"), alias), true);
      assert.equal(isWithinDir(join(real, "a.txt"), realpathSync(alias)), true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("MCP, plugin and unknown tools are owner-only (#114)", () => {
  const root = tempRoot();
  const dirs = {
    stagingDir: join(root, "slots", "green"),
    workspaceDir: join(root, "workspace"),
    personasDir: join(root, "workspace", "personas"),
  };
  const behavior = createDefaultPhoenixConfig({
    telegramBotToken: "",
    allowedTelegramUserId: 1,
    provider: "faux",
    modelId: "faux-1",
    dataDir: join(root, "data"),
    liveDir: join(root, "slots", "blue"),
    stagingDir: dirs.stagingDir,
    workspaceDir: dirs.workspaceDir,
    slot: "blue",
    generation: 1,
    heartbeatIntervalMs: 1_000,
    headless: true,
  });
  const base = { ...dirs, allowedDataFiles: [], behavior };

  const reason = (role: "owner" | "trusted" | "guest", toolName: string): string | undefined =>
    evaluateToolPermission({ ...base, role, toolName });

  it("denies an MCP server tool to every non-owner role", () => {
    for (const role of ["guest", "trusted"] as const) {
      assert.match(
        reason(role, "mcp__math_test__add_ints") ?? "",
        /requires role "owner"/,
        `role ${role} must not reach an MCP server tool`,
      );
    }
    assert.equal(reason("owner", "mcp__math_test__add_ints"), undefined);
  });

  it("denies a plugin or hot-zone tool it has never heard of", () => {
    for (const role of ["guest", "trusted"] as const) {
      assert.match(reason(role, "hot_reload_thing") ?? "", /requires role "owner"/);
      assert.match(reason(role, "some_plugin_tool") ?? "", /requires role "owner"/);
    }
    assert.equal(reason("owner", "some_plugin_tool"), undefined);
  });

  it("keeps the read-only discovery helpers available to a guest", () => {
    for (const tool of [
      "tool_search",
      "current_time",
      "skill_list",
      "skill_search",
      "skill_show",
    ]) {
      assert.equal(reason("guest", tool), undefined, `guest should still reach ${tool}`);
    }
  });

  it("still explains the built-in denials in the role's own words", () => {
    assert.match(reason("guest", "bash") ?? "", /not permitted for role "guest"/);
    assert.match(reason("trusted", "write") ?? "", /not permitted for role "trusted"/);
  });
});
