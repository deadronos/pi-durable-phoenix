import { createReadStream, statSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { pipeline } from "node:stream";
import {
  createWatchdogSqliteBackup,
  listWatchdogBackups,
  readWatchdogAudit,
  resolveBackupDownloadPath,
} from "../audit-backups.ts";
import { readJsonIfExists } from "../state.ts";
import type { DashboardRouteContext } from "./types.ts";

export function createBackupAuditRoutes(context: DashboardRouteContext) {
  return async (
    method: string,
    pathname: string,
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<boolean> => {
    const { supervisor, sendJson } = context;
    if (method === "GET" && pathname === "/api/usage") {
      const usage =
        readJsonIfExists<Record<string, unknown>>(
          join(supervisor.paths.dataDir, "usage-snapshot.json"),
        ) ?? null;
      sendJson(res, 200, { usage });
      return true;
    }
    if (method === "GET" && pathname === "/api/audit") {
      const param = Number.parseInt(
        new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`).searchParams.get(
          "limit",
        ) ?? "30",
        10,
      );
      const limit = Number.isFinite(param) && param > 0 ? Math.min(param, 200) : 30;
      sendJson(res, 200, { events: readWatchdogAudit(supervisor.paths.dataDir, limit) });
      return true;
    }
    if (method === "GET" && pathname === "/api/backups") {
      const backups = listWatchdogBackups(supervisor.paths.runtimeDir).map((backup) => ({
        name: backup.name,
        sizeBytes: backup.sizeBytes,
        createdAt: backup.createdAt,
        files: backup.files ?? 1,
      }));
      sendJson(res, 200, { backups });
      return true;
    }
    if (method === "POST" && pathname === "/api/actions/backup") {
      try {
        const cfg = readJsonIfExists<{ backups?: { retainCount?: number } }>(
          join(supervisor.paths.dataDir, "phoenix.config.json"),
        );
        const created = createWatchdogSqliteBackup(
          supervisor.paths.dataDir,
          supervisor.paths.runtimeDir,
          cfg?.backups?.retainCount ?? 7,
        );
        supervisor.appendExternalLog(
          `[watchdog] Created SQLite backup ${created.name} (${Math.round(created.sizeBytes / 1024)} KiB).`,
        );
        sendJson(res, 201, {
          ok: true,
          backup: {
            name: created.name,
            sizeBytes: created.sizeBytes,
            createdAt: created.createdAt,
          },
        });
      } catch (error) {
        sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
      }
      return true;
    }
    if (method !== "GET" || !pathname.startsWith("/api/backups/")) return false;
    let requested: string;
    try {
      requested = decodeURIComponent(pathname.slice("/api/backups/".length));
    } catch {
      sendJson(res, 400, { error: "Invalid backup name" });
      return true;
    }
    const filePath = resolveBackupDownloadPath(supervisor.paths.runtimeDir, requested);
    if (!filePath) {
      sendJson(res, 404, { error: "Backup not found" });
      return true;
    }
    let size: number;
    try {
      size = statSync(filePath).size;
    } catch {
      sendJson(res, 404, { error: "Backup not found" });
      return true;
    }
    res.writeHead(200, {
      "content-type": "application/octet-stream",
      "content-length": String(size),
      "content-disposition": `attachment; filename="${requested}"`,
      "cache-control": "no-store",
    });
    pipeline(createReadStream(filePath), res, () => {
      if (!res.writableEnded) res.destroy();
    });
    return true;
  };
}
