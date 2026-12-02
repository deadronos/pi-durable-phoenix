import type { Context as GrammyContext } from "grammy";
import type { AgentConfig, ResolvedUserAccess } from "@pi-phoenix/core";
import type { TelegramInput } from "../delivery.ts";
import type { PhoenixChannelRuntime } from "../types.ts";

export interface PhoenixContext extends GrammyContext {
  phoenixAccess?: ResolvedUserAccess;
}

/**
 * What a command module needs from the bridge. Passing it explicitly (instead of closing over the
 * factory) is what lets each command group live in its own module without changing what it renders.
 */
export interface CommandDeps {
  readonly runtime: PhoenixChannelRuntime;
  readonly config: AgentConfig;
  /** Register one handler; the bridge records the name so `/help` and the ☰ menu cannot drift. */
  command(name: string, handler: (ctx: PhoenixContext & { match: string }) => unknown): void;
  requireOwner(ctx: PhoenixContext): Promise<ResolvedUserAccess | undefined>;
  collectStatusLines(access: ResolvedUserAccess): Promise<string[]>;
  replyRedacted(ctx: { reply: (text: string) => Promise<unknown> }, text: string): Promise<void>;
  persistInput(ctx: PhoenixContext, text: string, whenBusy: TelegramInput["whenBusy"]): void;
}
