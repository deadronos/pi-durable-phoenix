import type { IncomingMessage, ServerResponse } from "node:http";

export function requireJsonContentType(
  req: IncomingMessage,
  res: ServerResponse,
  sendJson: (res: ServerResponse, status: number, body: { error: string }) => void,
): boolean {
  if ((req.headers["content-type"] ?? "").toLowerCase().includes("application/json")) {
    return true;
  }
  sendJson(res, 415, { error: "Content-Type must be application/json" });
  return false;
}
