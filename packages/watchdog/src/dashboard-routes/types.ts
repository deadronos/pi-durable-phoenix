import type { IncomingMessage, ServerResponse } from "node:http";
import type { WatchdogSupervisor } from "../watchdog.ts";
import type { SseWriter } from "../sse-writer.ts";

export type SendJson = (res: ServerResponse, statusCode: number, body: unknown) => void;
export type ReadJsonBody = (req: IncomingMessage) => Promise<Record<string, unknown>>;

export interface DashboardRouteContext {
  supervisor: WatchdogSupervisor;
  sendJson: SendJson;
  readJsonBody: ReadJsonBody;
  sseClients: Set<ServerResponse>;
  sseWriters: Set<SseWriter>;
  maxSseClients: number;
  sseDroppedEvents: () => number;
  onSseWriterClosed: (writer: SseWriter) => void;
  validateConfig: (candidate: unknown) => string | undefined;
  isPlainObject: (value: unknown) => value is Record<string, unknown>;
}
