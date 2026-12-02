import type { McpManager } from "../mcp.ts";
import type { PhoenixRuntime } from "../runtime.ts";

/** The MCP surface: server status and a manual reload (#122 criterion 3). */
export function createMcpApi(
  mcpManager: McpManager,
): Pick<PhoenixRuntime, "mcpStatus" | "reloadMcp"> {
  return {
    mcpStatus() {
      return mcpManager.status();
    },

    reloadMcp() {
      return mcpManager.reload();
    },
  };
}
