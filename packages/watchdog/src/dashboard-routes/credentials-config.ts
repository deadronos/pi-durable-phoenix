import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import {
  clearOpenCodeAuth,
  getOpenCodeAuthStatus,
  saveOpenCodeAuth,
  startOpenCodeAuthCli,
} from "../opencode-auth.ts";
import { readJsonIfExists, writeJsonAtomic } from "../state.ts";
import type { DashboardRouteContext } from "./types.ts";

function describeClearOutcome(status: ReturnType<typeof clearOpenCodeAuth>): string {
  const store = status.storeConfigured
    ? "dashboard store still configured"
    : "dashboard store empty";
  const effective = status.configured
    ? `${status.source ?? "unknown store"} ${status.fingerprint ?? "no fingerprint"}`
    : "no store holds a key";
  return `${store}; in force now: ${effective}`;
}

export function createCredentialConfigRoutes(context: DashboardRouteContext) {
  return async (
    method: string,
    pathname: string,
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<boolean> => {
    const { supervisor, sendJson } = context;
    if (method === "GET" && pathname === "/api/auth/opencode") {
      sendJson(res, 200, getOpenCodeAuthStatus(supervisor.paths.dataDir));
      return true;
    }
    if (method === "POST" && pathname === "/api/auth/opencode") {
      const body = await context.readJsonBody(req);
      const restart = body.restart === true;
      let status: ReturnType<typeof saveOpenCodeAuth>;
      try {
        status = saveOpenCodeAuth({
          dataDir: supervisor.paths.dataDir,
          apiKey: typeof body.apiKey === "string" ? body.apiKey : undefined,
          provider: typeof body.provider === "string" ? body.provider : undefined,
          modelId: typeof body.modelId === "string" ? body.modelId : undefined,
          allowRealStore: true,
          restartRequested: restart,
          where: supervisor.deployState(),
        });
      } catch (error) {
        sendJson(res, 409, {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        });
        return true;
      }
      supervisor.appendExternalLog(
        `[watchdog] Updated OpenCode Go auth / model config (provider=${status.modelConfig?.provider ?? "unchanged"}, model=${status.modelConfig?.modelId ?? "unchanged"}, source=${status.source ?? "none"}, key=${status.fingerprint ?? "none"}${restart ? ", restarting to apply" : ""}).`,
      );
      for (const warning of status.warnings)
        supervisor.appendExternalLog(`[watchdog] OpenCode auth: ${warning}`);
      if (restart) supervisor.triggerManualRestart();
      sendJson(res, 200, { ok: true, status, restarted: restart });
      return true;
    }
    if (method === "DELETE" && pathname === "/api/auth/opencode") {
      const body = await context.readJsonBody(req);
      const restart = body.restart === true;
      let status: ReturnType<typeof clearOpenCodeAuth>;
      try {
        status = clearOpenCodeAuth(supervisor.paths.dataDir, process.env, {
          restartRequested: restart,
          allowRealStore: true,
          where: supervisor.deployState(),
        });
      } catch (error) {
        sendJson(res, 409, {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        });
        return true;
      }
      const removed = (status.removedEntries ?? []).map((entry) => entry.entryKey);
      supervisor.appendExternalLog(
        `[watchdog] Cleared OpenCode credentials from ${status.authFilePath} ` +
          `(${removed.length === 0 ? "no entry to remove" : `removed ${removed.join(", ")}`}; ${describeClearOutcome(status)})` +
          (restart
            ? "; restarting the active slot to apply it."
            : "; the running agent keeps its boot-time key until the next restart."),
      );
      for (const warning of status.warnings)
        supervisor.appendExternalLog(`[watchdog] OpenCode auth: ${warning}`);
      if (restart) supervisor.triggerManualRestart();
      sendJson(res, 200, { ok: true, status, restarted: restart });
      return true;
    }
    if (method === "GET" && pathname === "/api/config") {
      const configPath = join(supervisor.paths.dataDir, "phoenix.config.json");
      sendJson(res, 200, {
        path: configPath,
        config: readJsonIfExists<Record<string, unknown>>(configPath) ?? null,
      });
      return true;
    }
    if (method === "PUT" && pathname === "/api/config") {
      const body = await context.readJsonBody(req);
      const candidate = context.isPlainObject(body.config) ? body.config : body;
      const error = context.validateConfig(candidate);
      if (error !== undefined) {
        sendJson(res, 400, { error });
        return true;
      }
      const configPath = join(supervisor.paths.dataDir, "phoenix.config.json");
      writeJsonAtomic(configPath, candidate);
      const model = (candidate as { model?: { provider?: string; modelId?: string } }).model;
      if (model?.provider && model?.modelId) {
        writeJsonAtomic(join(supervisor.paths.dataDir, "model-config.json"), {
          provider: model.provider,
          modelId: model.modelId,
          updatedAt: Date.now(),
        });
      }
      supervisor.appendExternalLog(
        "[watchdog] Updated phoenix.config.json (hot-reloaded by agent on next turn).",
      );
      sendJson(res, 200, { ok: true, path: configPath, config: candidate });
      return true;
    }
    if (method === "POST" && pathname === "/api/auth/opencode/cli") {
      const body = await context.readJsonBody(req);
      const result = startOpenCodeAuthCli(body.subcommand === "list" ? "list" : "login", (line) => {
        supervisor.appendExternalLog(line);
      });
      sendJson(res, result.started ? 202 : (result.statusCode ?? 400), result);
      return true;
    }
    return false;
  };
}
