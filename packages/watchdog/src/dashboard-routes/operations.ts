import type { IncomingMessage, ServerResponse } from "node:http";
import type { DashboardRouteContext } from "./types.ts";

export function createOperationRoutes(context: DashboardRouteContext) {
  return async (
    method: string,
    pathname: string,
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<boolean> => {
    const { supervisor, sendJson } = context;
    if (method === "POST" && pathname === "/api/actions/swap") {
      const body = await context.readJsonBody(req);
      const reason =
        typeof body.reason === "string" && body.reason.trim()
          ? body.reason.trim()
          : "Manual swap from dashboard";
      sendJson(res, 202, { ok: true, action: "swap", ...supervisor.triggerManualSwap(reason) });
      return true;
    }
    if (method === "POST" && pathname === "/api/actions/restart") {
      supervisor.triggerManualRestart();
      sendJson(res, 202, { ok: true, action: "restart" });
      return true;
    }
    if (method === "POST" && pathname === "/api/actions/rollback") {
      const body = await context.readJsonBody(req);
      const reason =
        typeof body.reason === "string" && body.reason.trim()
          ? body.reason.trim()
          : "Manual rollback from dashboard";
      sendJson(res, 202, {
        ok: true,
        action: "rollback",
        ...supervisor.triggerManualRollback(reason),
      });
      return true;
    }
    return false;
  };
}
