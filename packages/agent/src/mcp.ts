import {
  defineExtension,
  defineTool,
  type Extension,
  type Registry,
} from "@earendil-works/pi-durable";
import { McpClient, StdioTransport, toLlmContent } from "@earendil-works/pi-mcp";
import type { McpServerConfig, PhoenixConfigStore } from "@pi-phoenix/core";

export interface McpServerStatus {
  name: string;
  connected: boolean;
  tools: number;
  error?: string;
}

function sanitizeIdentifier(raw: string): string {
  return raw.replaceAll(/[^a-zA-Z0-9_]/g, "_").replaceAll(/_+/g, "_");
}

export class McpManager {
  private readonly registry: Registry;
  private readonly configStore: PhoenixConfigStore;
  private readonly clients = new Map<
    string,
    { client: McpClient; extension: Extension; toolCount: number }
  >();
  private readonly errors = new Map<string, string>();
  private lifecycle: Promise<unknown> = Promise.resolve();

  constructor(registry: Registry, configStore: PhoenixConfigStore) {
    this.registry = registry;
    this.configStore = configStore;
  }

  status(): McpServerStatus[] {
    const configured = this.configStore.get().mcp?.servers ?? {};
    const names = new Set([...Object.keys(configured), ...this.clients.keys()]);
    const result: McpServerStatus[] = [];

    for (const name of [...names].toSorted()) {
      const live = this.clients.get(name);
      if (live) {
        result.push({ name, connected: true, tools: live.toolCount });
      } else {
        result.push({
          name,
          connected: false,
          tools: 0,
          error:
            this.errors.get(name) ?? (configured[name]?.enabled === false ? "disabled" : undefined),
        });
      }
    }
    return result;
  }

  reload(): Promise<McpServerStatus[]> {
    return this.queueLifecycle(async () => {
      await this.disconnectAll();
      this.errors.clear();

      const servers = this.configStore.get().mcp?.servers ?? {};
      // #117: connecting is one long stdio handshake per server. Sequentially, N servers cost the
      // sum of N handshakes; they share nothing but the registry, and `connectServer()` records its
      // own failure instead of throwing, so they run together.
      await Promise.all(
        Object.entries(servers)
          .filter(([, serverCfg]) => serverCfg.enabled)
          .map(([serverName, serverCfg]) => this.connectServer(serverName, serverCfg)),
      );

      return this.status();
    });
  }

  private async connectServer(serverName: string, serverCfg: McpServerConfig): Promise<void> {
    const client = new McpClient({ name: "pi-phoenix", version: "0.1.0" });
    try {
      await client.connect(
        new StdioTransport({
          command: serverCfg.command,
          args: serverCfg.args,
          env: serverCfg.env,
        }),
      );
      const mcpTools = await client.listTools();
      if (client.connectionState !== "connected") {
        throw new Error("MCP connection closed before tool registration");
      }
      const safeServer = sanitizeIdentifier(serverName);
      const isDeferred = serverCfg.deferred ?? true;

      const tools = mcpTools.map((t) =>
        defineTool({
          name: `mcp__${safeServer}__${sanitizeIdentifier(t.name)}`,
          description: t.description ?? `MCP tool "${t.name}" from server "${serverName}".`,
          parameters: t.inputSchema,
          ...(isDeferred ? { deferred: true as const } : {}),
          execute: async (args, _api, context) => {
            const result = await client.callTool(t.name, (args ?? {}) as Record<string, unknown>, {
              signal: context.abortSignal,
            });
            const blocks = toLlmContent(result);
            return {
              output: blocks.length > 0 ? blocks : [{ type: "text", text: "(empty MCP result)" }],
              isError: result.isError === true,
            };
          },
        }),
      );

      const extension = defineExtension({
        name: `mcp:${serverName}`,
        namespace: {
          name: safeServer,
          description:
            serverCfg.description ?? `MCP server "${serverName}" (${tools.length} tools).`,
        },
        tools,
      });

      this.registry.install(extension);
      this.clients.set(serverName, { client, extension, toolCount: tools.length });
      client.onClose(() => {
        if (this.clients.get(serverName)?.client !== client) return;
        this.clients.delete(serverName);
        this.errors.set(serverName, "MCP connection closed");
        this.registry.uninstall(extension);
      });
    } catch (error) {
      await client.close().catch(() => undefined);
      const msg = error instanceof Error ? error.message : String(error);
      this.errors.set(serverName, msg);
      console.warn(`[pi-phoenix] MCP server "${serverName}" failed to connect: ${msg}`);
    }
  }

  close(): Promise<void> {
    return this.queueLifecycle(() => this.disconnectAll());
  }

  private queueLifecycle<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.lifecycle.then(operation);
    this.lifecycle = next.catch(() => undefined);
    return next;
  }

  private async disconnectAll(): Promise<void> {
    const clients = [...this.clients.values()];
    this.clients.clear();
    await Promise.all(
      clients.map(({ client, extension }) => {
        this.registry.uninstall(extension);
        return client.close();
      }),
    );
  }
}
