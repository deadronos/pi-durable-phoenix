import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { int, obj, opt, str } from "@earendil-works/pi-schema";
import type { SkillManager } from "../skills.ts";
import { parseParameters } from "./parsing.ts";

export function createSkillsExtension(getManager: () => SkillManager) {
  const skillList = defineTool({
    name: "skill_list",
    description:
      "List reusable workflow skills and their use count, last use, and executable/prose mode.",
    parameters: obj({}),
    replay: "safe",
    execute: async (_args, _api, context) => ({
      output: [{ type: "text", text: JSON.stringify(await getManager().list(context), null, 2) }],
    }),
  });
  const skillSearch = defineTool({
    name: "skill_search",
    description:
      'Search reusable workflow skills before improvising a recurring workflow (for example, "deploy" or "release").',
    parameters: obj({
      query: str({ description: "Keywords to find in skill names and instructions." }),
      limit: opt(int({ minimum: 1, maximum: 25 })),
    }),
    replay: "safe",
    execute: async (args, _api, context) => ({
      output: [
        {
          type: "text",
          text: JSON.stringify(
            await getManager().search(args.query, args.limit ?? 8, context),
            null,
            2,
          ),
        },
      ],
    }),
  });
  const skillShow = defineTool({
    name: "skill_show",
    description: "Read a skill's SKILL.md instructions without executing its optional entrypoint.",
    parameters: obj({ name: str({ description: "Skill name." }) }),
    replay: "safe",
    execute: async (args, _api, context) => {
      const skill = await getManager().show(args.name, context);
      return { output: [{ type: "text", text: skill.content }] };
    },
  });
  const skillInvoke = defineTool({
    name: "skill_invoke",
    description:
      "Invoke a published skill. Prose skills return their parameterized steps; typed skill.ts entrypoints execute with a JSON object.",
    parameters: obj({
      name: str({ description: "Published skill name." }),
      parameters: opt(str({ description: "JSON object with skill parameters." })),
    }),
    execute: async (args, _api, context) => {
      const result = await getManager().invoke(
        args.name,
        parseParameters(args.parameters),
        context,
      );
      return { output: [{ type: "text", text: result.text }] };
    },
  });
  const skillDrafts = defineTool({
    name: "skill_drafts",
    description: "List staged skill drafts captured from verified, failure-recovering workflows.",
    parameters: obj({}),
    replay: "safe",
    execute: async (_args, _api, context) => ({
      output: [
        { type: "text", text: JSON.stringify(await getManager().listDrafts(context), null, 2) },
      ],
    }),
  });

  return defineExtension({
    name: "phoenix-skills",
    tools: [skillList, skillSearch, skillShow, skillInvoke, skillDrafts],
  });
}
