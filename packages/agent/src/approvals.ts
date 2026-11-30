import { randomBytes } from "node:crypto";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  defineExtension,
  defineSignal,
  type Extension,
  type Harness,
  hook,
  type SignalResult,
  type TaskId,
  ToolTask,
} from "@earendil-works/pi-durable";
import { bool, obj, opt, str } from "@earendil-works/pi-schema";
import type { PhoenixBehaviorConfig, PhoenixConfigStore } from "@pi-phoenix/core";

export const ApprovalSignal = defineSignal({
  name: "phoenix.approval",
  version: 1,
  schema: obj({
    allow: bool(),
    reason: opt(str()),
    decidedBy: opt(str()),
  }),
});

export interface ApprovalRequest {
  requestId: string;
  taskId: TaskId;
  signalKey: string;
  toolName: string;
  summary: string;
  expiresAt: number;
}

export interface PendingApproval extends ApprovalRequest {
  createdAt: number;
}

function summarizeToolCall(toolName: string, args: Record<string, unknown>): string {
  if (toolName === "bash" && typeof args.command === "string") {
    const cmd = args.command.trim();
    return `bash: ${cmd.length > 200 ? `${cmd.slice(0, 197)}...` : cmd}`;
  }
  try {
    const serialized = JSON.stringify(args);
    const preview = serialized.length > 200 ? `${serialized.slice(0, 197)}...` : serialized;
    return `${toolName}(${preview})`;
  } catch {
    return toolName;
  }
}

const ALWAYS_APPROVE_TOOLS = new Set(["phoenix_request_rebuild"]);

export function checkApprovalRequired(
  toolName: string,
  args: Record<string, unknown>,
  behavior: PhoenixBehaviorConfig,
): { required: boolean; summary: string } {
  // Host-boundary tools always require explicit owner approval regardless of approvals.enabled
  if (ALWAYS_APPROVE_TOOLS.has(toolName)) {
    return { required: true, summary: summarizeToolCall(toolName, args) };
  }

  const cfg = behavior.approvals;
  if (!cfg?.enabled) {
    return { required: false, summary: "" };
  }

  if (cfg.tools?.includes(toolName)) {
    return { required: true, summary: summarizeToolCall(toolName, args) };
  }

  if (toolName === "bash" && typeof args.command === "string" && cfg.bashPatterns?.length) {
    const command = args.command;
    for (const pattern of cfg.bashPatterns) {
      try {
        const regex = new RegExp(pattern, "i");
        if (regex.test(command)) {
          return { required: true, summary: summarizeToolCall(toolName, args) };
        }
      } catch {
        // Ignore invalid user regex in phoenix.config.json
      }
    }
  }

  return { required: false, summary: "" };
}

export class ApprovalManager {
  private readonly pending = new Map<string, PendingApproval>();
  private readonly byTaskAndKey = new Map<string, string>();
  private handler: (request: ApprovalRequest) => Promise<void> = async (req) => {
    console.log(`[pi-phoenix] Approval requested (${req.requestId}): ${req.summary}`);
  };
  private readonly getHarness: () => Harness;

  constructor(getHarness: () => Harness) {
    this.getHarness = getHarness;
  }

  setHandler(handler: (request: ApprovalRequest) => Promise<void>): void {
    this.handler = handler;
    // Replay any approvals that woke up during harness.resume() before Telegram attached
    for (const pending of this.listPending()) {
      void this.handler(pending).catch((err) => {
        console.error("[pi-phoenix] Failed to replay pending approval notification:", err);
      });
    }
  }

  listPending(): PendingApproval[] {
    const now = Date.now();
    for (const [id, item] of this.pending.entries()) {
      if (item.expiresAt <= now) {
        this.pending.delete(id);
        this.byTaskAndKey.delete(`${item.taskId}:${item.signalKey}`);
      }
    }
    return [...this.pending.values()];
  }

  async registerAndNotify(
    taskId: TaskId,
    signalKey: string,
    toolName: string,
    summary: string,
    expiresAt: number,
  ): Promise<ApprovalRequest> {
    const lookupKey = `${taskId}:${signalKey}`;
    const existingId = this.byTaskAndKey.get(lookupKey);
    if (existingId) {
      const existing = this.pending.get(existingId);
      if (existing) {
        return existing;
      }
    }

    const requestId = randomBytes(6).toString("hex");
    const entry: PendingApproval = {
      requestId,
      taskId,
      signalKey,
      toolName,
      summary,
      expiresAt,
      createdAt: Date.now(),
    };
    this.pending.set(requestId, entry);
    this.byTaskAndKey.set(lookupKey, requestId);

    // Notify after the current turn yields so Pi Durable commits the task's
    // sleeping state before any immediate/test approval handler calls harness.signal().
    const notifyTimer = setTimeout(() => {
      void this.handler(entry).catch((err) => {
        console.error("[pi-phoenix] Failed to deliver approval notification:", err);
      });
    }, 25);
    notifyTimer.unref();

    return entry;
  }

  async resolve(
    requestId: string,
    allow: boolean,
    decidedBy?: string,
    reason?: string,
  ): Promise<{ ok: boolean; status: SignalResult | "not_found"; summary?: string }> {
    const entry = this.pending.get(requestId);
    if (!entry) {
      return { ok: false, status: "not_found" };
    }
    const harness = this.getHarness();
    const payload: { allow: boolean; decidedBy?: string; reason?: string } = { allow };
    if (decidedBy !== undefined) payload.decidedBy = decidedBy;
    if (reason !== undefined) payload.reason = reason;
    const status = await harness.signal(
      entry.taskId,
      ApprovalSignal,
      entry.signalKey,
      payload,
      BACKGROUND_CONTEXT,
    );
    this.pending.delete(requestId);
    this.byTaskAndKey.delete(`${entry.taskId}:${entry.signalKey}`);
    return {
      ok: status === "delivered",
      status,
      summary: entry.summary,
    };
  }
}

export function createApprovalExtension(
  configStore: PhoenixConfigStore,
  approvalManager: ApprovalManager,
): Extension {
  return defineExtension({
    name: "phoenix-approvals",
    hooks: [
      hook(ToolTask, {
        beforeTool: async (call, api, context) => {
          const behavior = configStore.get();
          const args =
            typeof call.arguments === "object" && call.arguments !== null
              ? (call.arguments as Record<string, unknown>)
              : {};
          const check = checkApprovalRequired(call.name, args, behavior);
          if (!check.required) {
            return undefined;
          }

          const signalKey = call.id || "approval";
          const signalState = await api.readSignal(ApprovalSignal, signalKey, context);
          if (signalState?.kind === "value") {
            if (signalState.value.allow) {
              return undefined;
            }
            const suffix = signalState.value.reason ? `: ${signalState.value.reason}` : "";
            return {
              block: `Tool "${call.name}" was denied by owner approval gate${suffix}.`,
            };
          }

          const timeoutSeconds = behavior.approvals?.timeoutSeconds ?? 300;
          if (signalState?.kind === "expired") {
            return {
              block: `Tool "${call.name}" approval timed out after ${timeoutSeconds}s (denied safely).`,
            };
          }

          const expiresAt = await api.memo<number>(
            "phoenix.approval.expiresAt",
            api.now() + timeoutSeconds * 1_000,
            context,
          );
          if (api.now() >= expiresAt) {
            return {
              block: `Tool "${call.name}" approval timed out after ${timeoutSeconds}s (denied safely).`,
            };
          }

          await approvalManager.registerAndNotify(
            api.taskId,
            signalKey,
            call.name,
            check.summary,
            expiresAt,
          );

          return {
            sleep: {
              signals: [ApprovalSignal.key(signalKey)],
              until: expiresAt,
            },
          };
        },
      }),
    ],
  });
}
