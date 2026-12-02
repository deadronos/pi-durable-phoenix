/**
 * Public entry point for the Telegram channel. The behaviour now lives in cohesive modules:
 *
 * - `bridge.ts` wires grammY, RBAC, the delivery loop and the command modules together.
 * - `commands/*.ts` hold the handlers, one module per command group in `/help`.
 * - `format/*.ts` render the read-only views (`/status`, `/agents`, `/config`).
 * - `send.ts` owns chunking, redaction-before-split and the Telegram 429 back-off.
 * - `command-table.ts` is the single source for `/help` and the ☰ menu.
 *
 * This file re-exports the pre-split surface so importers (and the tests that pin it) do not change.
 */
export { createTelegramBridge } from "./bridge.ts";
export { TELEGRAM_COMMAND_GROUPS, formatHelpText } from "./command-table.ts";
export { formatConfigSnapshot } from "./format/config-snapshot.ts";
export { formatSessionBlocks, type SessionSummaryPayload } from "./format/session-blocks.ts";
export { formatStatusLines, type StatusSnapshot } from "./format/status-lines.ts";
export {
  enqueueControlUiTelegramMirror,
  enqueueTelegramMessage,
  LIVE_MESSAGE_MAX_CHARS,
  sendChunked,
  splitTelegramMessage,
  type SendChunkedOptions,
} from "./send.ts";
export type {
  ApprovalPromptPayload,
  CronJobSummary,
  PhoenixChannelRuntime,
  TelegramBridge,
  UsageSummaryPayload,
} from "./types.ts";
