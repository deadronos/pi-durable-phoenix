import { type ChildProcess, spawn } from "node:child_process";
import { createInterface } from "node:readline";
import {
  defineExtension,
  defineTool,
  type Extension,
  type Registry,
} from "@earendil-works/pi-durable";
import type { McpServerConfig, PhoenixConfigStore } from "@pi-phoenix/core";

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id?: number;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

interface McpToolDescriptor {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

interface McpCallResult {
  content?: readonly { type?: string; text?: string; data?: string; mimeType?: string }[];
  isError?: boolean;
}

export interface McpServerStatus {
  name: string;
  connected: boolean;
  tools: number;
  error?: string;
}

function sanitizeIdentifier(raw: string): string {
  return raw.replaceAll(/[^a-zA-Z0-9_]/g, "_").replaceAll(/_+/g, "_");
}

export class StdioMcpClient {
  private readonly child: ChildProcess;
  private nextId = 1;
  private readonly pending = new Map<
    number,
    {
      resolve: (value: unknown) => void;
      reject: (error: Error) => void;
      timer: NodeJS.Timeout;
    }
  >();
  private closed = false;

  constructor(config: McpServerConfig) {
    this.child = spawn(config.command, config.args ?? [], {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, ...config.env },
    });

    if (this.child.stdout) {
      const rl = createInterface({ input: this.child.stdout });
      rl.on("line", (line) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        let msg: JsonRpcResponse;
        try {
          msg = JSON.parse(trimmed) as JsonRpcResponse;
        } catch {
          return;
        }
        if (typeof msg.id !== "number") return;
        const entry = this.pending.get(msg.id);
        if (!entry) return;
        this.pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error) {
          entry.reject(new Error(`MCP error ${msg.error.code}: ${msg.error.message}`));
        } else {
          entry.resolve(msg.result);
        }
      });
    }

    this.child.once("exit", (code, signal) => {
      this.closed = true;
      const err = new Error(
        `MCP server exited unexpectedly (code=${String(code)}, signal=${String(signal)})`,
      );
      for (const entry of this.pending.values()) {
        clearTimeout(entry.timer);
        entry.reject(err);
      }
      this.pending.clear();
    });
  }

  private request<T>(method: string, params?: unknown, timeoutMs = 30_000): Promise<T> {
    if (this.closed || !this.child.stdin?.writable) {
      return Promise.reject(new Error("MCP client is closed"));
    }
    const id = this.nextId++;
    const payload = JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      ...(params !== undefined ? { params } : {}),
    });

    return new Promise<T>((resolveReq, rejectReq) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rejectReq(new Error(`MCP request "${method}" timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref();

      this.pending.set(id, {
        resolve: resolveReq as (v: unknown) => void,
        reject: rejectReq,
        timer,
      });

      this.child.stdin!.write(`${payload}\n`, (err) => {
        if (err) {
          this.pending.delete(id);
          clearTimeout(timer);
          rejectReq(err);
        }
      });
    });
  }

  private notify(method: string, params?: unknown): void {
    if (this.closed || !this.child.stdin?.writable) return;
    const payload = JSON.stringify({
      jsonrpc: "2.0",
      method,
      ...(params !== undefined ? { params } : {}),
    });
    this.child.stdin.write(`${payload}\n`);
  }

  async initialize(): Promise<void> {
    await this.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "pi-phoenix", version: "0.1.0" },
    });
    this.notify("notifications/initialized");
  }

  async listTools(): Promise<McpToolDescriptor[]> {
    const res = await this.request<{ tools?: McpToolDescriptor[] }>("tools/list", {});
    return Array.isArray(res?.tools) ? res.tools : [];
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<McpCallResult> {
    return await this.request<McpCallResult>("tools/call", {
      name,
      arguments: args,
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error("MCP client closed"));
    }
    this.pending.clear();
    if (this.child.exitCode === null) {
      this.child.kill("SIGTERM");
      const killTimer = setTimeout(() => {
        if (this.child.exitCode === null) this.child.kill("SIGKILL");
      }, 2_000);
      killTimer.unref();
    }
  }
}

export class McpManager {
  private readonly registry: Registry;
  private readonly configStore: PhoenixConfigStore;
  private readonly clients = new Map<
    string,
    { client: StdioMcpClient; extension: Extension; toolCount: number }
  >();
  private readonly errors = new Map<string, string>();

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

  async reload(): Promise<McpServerStatus[]> {
    // Tear down previous connections cleanly
    this.close();
    this.errors.clear();

    const servers = this.configStore.get().mcp?.servers ?? {};
    for (const [serverName, serverCfg] of Object.entries(servers)) {
      if (!serverCfg.enabled) continue;
      await this.connectServer(serverName, serverCfg);
    }

    return this.status();
  }

  private async connectServer(serverName: string, serverCfg: McpServerConfig): Promise<void> {
    const client = new StdioMcpClient(serverCfg);
    try {
      await client.initialize();
      const mcpTools = await client.listTools();
      const safeServer = sanitizeIdentifier(serverName);
      const isDeferred = serverCfg.deferred ?? true;

      const tools = mcpTools.map((t) => {
        const schema =
          t.inputSchema && typeof t.inputSchema === "object"
            ? t.inputSchema
            : { type: "object", properties: {} };
        return defineTool({
          name: `mcp__${safeServer}__${sanitizeIdentifier(t.name)}`,
          description: t.description ?? `MCP tool "${t.name}" from server "${serverName}".`,
          parameters: schema,
          ...(isDeferred ? { deferred: true as const } : {}),
          execute: async (args) => {
            const res = await client.callTool(t.name, (args ?? {}) as Record<string, unknown>);
            const blocks = (res.content ?? []).map((item) => {
              if (
                item.type === "image" &&
                typeof item.data === "string" &&
                typeof item.mimeType === "string"
              ) {
                return { type: "image" as const, data: item.data, mimeType: item.mimeType };
              }
              return { type: "text" as const, text: item.text ?? JSON.stringify(item) };
            });
            return {
              output: blocks.length > 0 ? blocks : [{ type: "text", text: "(empty MCP result)" }],
              isError: res.isError === true,
            };
          },
        });
      });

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
    } catch (error) {
      client.close();
      const msg = error instanceof Error ? error.message : String(error);
      this.errors.set(serverName, msg);
      console.warn(`[pi-phoenix] MCP server "${serverName}" failed to connect: ${msg}`);
    }
  }

  close(): void {
    for (const { client, extension } of this.clients.values()) {
      this.registry.uninstall(extension);
      client.close();
    }
    this.clients.clear();
  }
}
