import { createHash } from "node:crypto";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import {
  defineDoc,
  defineExtension,
  defineSignal,
  type Extension,
  type Harness,
  hook,
  type SignalResult,
  type TaskGraph,
  type TaskGraphWatch,
  type TaskId,
  ToolTask,
} from "@earendil-works/pi-durable";
import { bool, obj, opt, str } from "@earendil-works/pi-schema";
import { type PhoenixBehaviorConfig, type PhoenixConfigStore, redactText } from "@pi-phoenix/core";

export const ApprovalSignal = defineSignal({
  name: "phoenix.approval",
  version: 1,
  schema: obj({
    allow: bool(),
    reason: opt(str()),
    decidedBy: opt(str()),
  }),
});

export type ApprovalRequest = {
  requestId: string;
  taskId: TaskId;
  signalKey: string;
  toolName: string;
  summary: string;
  expiresAt: number;
};

export type PendingApproval = ApprovalRequest & { createdAt: number };

type ApprovalRecord = PendingApproval & { notified: boolean };

export const ApprovalsDoc = defineDoc<{ pending: Record<string, ApprovalRecord> }>({
  kind: "phoenix.pending_approvals",
  version: 1,
  scope: "session",
  initial: () => ({ pending: {} }),
  checkpointWhen: () => false,
});

function summarizeToolCall(toolName: string, args: Record<string, unknown>): string {
  if (toolName === "bash" && typeof args.command === "string") {
    const cmd = redactText(args.command.trim());
    return `bash: ${cmd.length > 200 ? `${cmd.slice(0, 197)}...` : cmd}`;
  }
  try {
    const serialized = redactText(JSON.stringify(args));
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
  private handler?: (request: ApprovalRequest) => Promise<void>;
  private watch?: TaskGraphWatch;
  private graph?: TaskGraph;
  private pending: PendingApproval[] = [];
  private readonly inFlight = new Set<string>();
  private readonly retry = new Map<string, NodeJS.Timeout>();

  private readonly getHarness: () => Harness;
  private readonly now: () => number;

  constructor(getHarness: () => Harness, now: () => number = Date.now) {
    this.getHarness = getHarness;
    this.now = now;
  }

  async register(record: PendingApproval, context: Context): Promise<void> {
    await this.getHarness().commit(async (tx) => {
      const doc = await tx.doc(ApprovalsDoc);
      doc.pending[record.requestId] ??= { ...record, notified: false };
    }, context);
  }

  async start(): Promise<void> {
    const watch = await this.getHarness().watchTaskGraph(BACKGROUND_CONTEXT);
    this.watch = watch;
    watch.start(async (call) => {
      if (call.kind === "value") this.update(call.value);
    });
    this.update(watch.value);
  }

  async stop(): Promise<void> {
    const watch = this.watch;
    this.watch = undefined;
    this.graph = undefined;
    this.pending = [];
    for (const timer of this.retry.values()) clearTimeout(timer);
    this.retry.clear();
    await watch?.stop();
  }

  setHandler(handler: (request: ApprovalRequest) => Promise<void>): void {
    this.handler = handler;
    this.refresh();
  }

  listPending(): PendingApproval[] {
    return this.pending.filter((item) => item.expiresAt > this.now());
  }

  private update(graph: TaskGraph): void {
    if (this.watch === undefined) return;
    this.graph = graph;
    this.refresh();
  }

  private refresh(): void {
    if (this.watch === undefined) return;
    void this.reconcile(this.watch).catch((error: unknown) => {
      if (this.watch !== undefined) {
        console.error("[pi-phoenix] Failed to reconcile approval notifications:", error);
      }
    });
  }

  private async reconcile(watch: TaskGraphWatch): Promise<void> {
    const harness = this.getHarness();
    const document = await harness.snapshot(ApprovalsDoc, BACKGROUND_CONTEXT);
    const graph = this.graph;
    if (this.watch !== watch || graph === undefined || document === undefined) return;

    const pending: PendingApproval[] = [];
    const stale: string[] = [];
    for (const record of Object.values(document.pending)) {
      const task = graph.tasks[String(record.taskId)];
      if (task === undefined || task.abortRequested || record.expiresAt <= this.now()) {
        stale.push(record.requestId);
        continue;
      }
      if (
        task.state.status !== "sleeping" ||
        !task.state.signals?.some(
          ({ signal, key }) => signal === ApprovalSignal.name && key === record.signalKey,
        )
      )
        continue;
      pending.push(record);
      if (!record.notified) this.notify(watch, record);
    }
    this.pending = pending;
    if (stale.length > 0) {
      await harness.commit(async (tx) => {
        const doc = await tx.doc(ApprovalsDoc);
        for (const requestId of stale) delete doc.pending[requestId];
      }, BACKGROUND_CONTEXT);
    }
  }

  private notify(watch: TaskGraphWatch, record: ApprovalRecord): void {
    const handler = this.handler;
    const { requestId } = record;
    if (handler === undefined || this.inFlight.has(requestId) || this.retry.has(requestId)) return;
    this.inFlight.add(requestId);
    void (async () => {
      try {
        await handler(record);
        if (this.watch !== watch) return;
        await this.getHarness().commit(async (tx) => {
          const doc = await tx.doc(ApprovalsDoc);
          const stored = doc.pending[requestId];
          if (stored !== undefined) stored.notified = true;
        }, BACKGROUND_CONTEXT);
      } catch (error) {
        if (this.watch !== watch) return;
        console.error("[pi-phoenix] Failed to deliver approval notification:", error);
        const timer = setTimeout(() => {
          this.retry.delete(requestId);
          this.refresh();
        }, 1_000);
        timer.unref();
        this.retry.set(requestId, timer);
      } finally {
        this.inFlight.delete(requestId);
      }
    })();
  }

  async resolve(
    requestId: string,
    allow: boolean,
    decidedBy?: string,
    reason?: string,
  ): Promise<{ ok: boolean; status: SignalResult; summary?: string }> {
    const harness = this.getHarness();
    const doc = await harness.snapshot(ApprovalsDoc, BACKGROUND_CONTEXT);
    const entry = doc?.pending[requestId];
    if (entry === undefined) return { ok: false, status: "not_found" };
    if (entry.expiresAt <= this.now()) return { ok: false, status: "closed" };

    const payload = {
      allow,
      ...(reason === undefined ? {} : { reason }),
      ...(decidedBy === undefined ? {} : { decidedBy }),
    };
    return harness.commit(async (tx) => {
      const status = await tx.signal(entry.taskId, ApprovalSignal, entry.signalKey, payload);
      if (status !== "invalid") {
        const current = await tx.doc(ApprovalsDoc);
        delete current.pending[requestId];
      }
      return { ok: status === "delivered", status, summary: entry.summary };
    }, BACKGROUND_CONTEXT);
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

          const requestId = createHash("sha256")
            .update(JSON.stringify([api.taskId, call.id, call.name, args]))
            .digest("hex")
            .slice(0, 32);
          const signalKey = requestId;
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

          await approvalManager.register(
            {
              requestId,
              taskId: api.taskId,
              signalKey,
              toolName: call.name,
              summary: check.summary,
              expiresAt,
              createdAt: api.now(),
            },
            context,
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
