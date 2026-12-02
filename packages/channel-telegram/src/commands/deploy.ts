import { formatDeployReport, isValidGitRef, redactText } from "@pi-phoenix/core";
import { sendChunked } from "../send.ts";
import type { CommandDeps } from "./context.ts";

/** `/deploy` and `/rebuild`: what the running build is, and how a host rebuild is requested. */
export function registerDeploy(deps: CommandDeps): void {
  deps.command("deploy", async (ctx) => {
    if (!(await deps.requireOwner(ctx))) return;
    if (!deps.runtime.deployReport) {
      await ctx.reply("Deploy report is not available in this build.");
      return;
    }
    const report = await deps.runtime.deployReport();
    // #121: the timestamp timezone is no longer a hardcoded Europe/Berlin; UTC is unambiguous.
    await sendChunked((chunk) => ctx.reply(chunk), formatDeployReport(report));
  });
}

export function registerRebuild(deps: CommandDeps): void {
  deps.command("rebuild", async (ctx) => {
    if (!(await deps.requireOwner(ctx))) return;
    if (deps.runtime.requestRebuild === undefined) {
      await ctx.reply(
        "Rebuild requests are not available in this build. Use the agent's phoenix_request_rebuild tool instead.",
      );
      return;
    }
    const [requested, ...reasonParts] = (ctx.match ?? "").trim().split(/\s+/);
    const ref = requested === undefined || requested === "" ? "main" : requested;
    if (!isValidGitRef(ref)) {
      await ctx.reply(
        `Invalid git ref "${ref}". Use a branch name like main or a full 40-character commit SHA.`,
      );
      return;
    }
    const queued = await deps.runtime.requestRebuild(ref, reasonParts.join(" "));
    // Be explicit: queueing is not building. The host broker refuses any request the owner has
    // not approved on the host, so a reply that implies "rebuilding now" would be a lie (#121).
    await ctx.reply(
      redactText(
        [
          `🧱 Rebuild request ${queued.id} queued for ${queued.ref}.`,
          "Nothing is rebuilt yet: the host broker only runs a request it has approved.",
          "On the host, approve this exact request with:",
          `node deploy/host-deploy-broker.ts --approve ${queued.id} ${queued.digest}`,
          "The broker also refuses a dirty host tree, a request older than 15 minutes, or one during the rebuild cooldown.",
        ].join("\n"),
      ),
    );
  });
}
