import { defineExtension, defineTool, type Extension } from "@earendil-works/pi-durable";
import { obj } from "@earendil-works/pi-schema";

const currentTimeTool = defineTool({
  name: "current_time",
  description: "Return the current ISO-8601 timestamp and local timezone of the host machine.",
  parameters: obj({}),
  replay: "safe",
  execute: async () => {
    const now = new Date();
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return {
      output: [{ type: "text", text: `${now.toISOString()} (${tz})` }],
    };
  },
});

/**
 * Custom extensions authored by the user or self-modified by pi-phoenix.
 * Add new extensions to this array and call `phoenix_request_swap`.
 */
export const customExtensions: readonly Extension[] = [
  defineExtension({
    name: "phoenix-custom-builtins",
    tools: [currentTimeTool],
  }),
];
