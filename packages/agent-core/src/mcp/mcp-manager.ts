import fs from 'node:fs';
import path from 'node:path';
import type { AgentTool } from '@earendil-works/pi-agent-core';
import { Type } from '@earendil-works/pi-ai';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { appendAuditLog, type ZhiyuDatabase } from '../db/client';
import { submitInboxItem, type InboxItemRow } from '../inbox/service';
import { evaluatePolicy } from '../policy/engine';
import type { ApprovalMode } from '../tools/builtin';

export type McpServerConfig =
  | {
      name: string;
      transport: 'stdio';
      command: string;
      args?: string[];
      env?: Record<string, string>;
      enabled: boolean;
    }
  | {
      name: string;
      transport: 'http' | 'sse';
      url: string;
      headers?: Record<string, string>;
      enabled: boolean;
    };

export interface DiscoveredMcpTool {
  serverName: string;
  toolName: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface McpServerStatus {
  name: string;
  transport: 'stdio' | 'http' | 'sse';
  command?: string;
  args?: string[];
  url?: string;
  enabled: boolean;
  status: 'connected' | 'degraded' | 'disconnected';
  tools: DiscoveredMcpTool[];
  lastError: string | null;
  lastCheckedAt: string | null;
}

const CONNECT_TIMEOUT_MS = 15_000;

interface ActiveMcpConnection {
  client: Client;
  transport: { close: () => Promise<void> };
  tools: DiscoveredMcpTool[];
}

function sanitizeToolIdentifier(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 26);
}

export class McpManager {
  private readonly configPath: string;
  private configs = new Map<string, McpServerConfig>();
  private connections = new Map<string, ActiveMcpConnection>();
  private errors = new Map<string, string | null>();
  private checkedAt = new Map<string, string | null>();

  constructor(dataDir: string) {
    this.configPath = path.join(dataDir, 'mcp-servers.json');
    this.loadFromDisk();
  }

  private loadFromDisk(): void {
    if (!fs.existsSync(this.configPath)) {
      this.configs.clear();
      return;
    }
    try {
      const raw = JSON.parse(fs.readFileSync(this.configPath, 'utf8')) as {
        servers?: Record<string, McpServerConfig>;
      };
      this.configs.clear();
      if (raw.servers && typeof raw.servers === 'object') {
        for (const [name, entry] of Object.entries(raw.servers)) {
          if (entry && typeof entry === 'object') {
            this.configs.set(name, { ...entry, name });
          }
        }
      }
    } catch {
      this.configs.clear();
    }
  }

  private saveToDisk(): void {
    fs.mkdirSync(path.dirname(this.configPath), { recursive: true });
    const servers: Record<string, McpServerConfig> = {};
    for (const [name, entry] of this.configs.entries()) {
      servers[name] = entry;
    }
    fs.writeFileSync(
      this.configPath,
      JSON.stringify({ servers }, null, 2),
      'utf8',
    );
  }

  listServers(): McpServerStatus[] {
    const list: McpServerStatus[] = [];
    for (const cfg of this.configs.values()) {
      const conn = this.connections.get(cfg.name);
      const err = this.errors.get(cfg.name) ?? null;
      const checked = this.checkedAt.get(cfg.name) ?? null;
      list.push({
        name: cfg.name,
        transport: cfg.transport,
        ...(cfg.transport === 'stdio'
          ? { command: cfg.command, args: cfg.args ?? [] }
          : { url: cfg.url }),
        enabled: cfg.enabled,
        status: !cfg.enabled
          ? 'disconnected'
          : conn
            ? 'connected'
            : err
              ? 'degraded'
              : 'disconnected',
        tools: conn?.tools ?? [],
        lastError: err,
        lastCheckedAt: checked,
      });
    }
    return list;
  }

  async upsertServer(entry: McpServerConfig): Promise<McpServerStatus> {
    this.configs.set(entry.name, entry);
    this.saveToDisk();
    if (entry.enabled) {
      return this.refreshServer(entry.name);
    }
    await this.closeServer(entry.name);
    return this.listServers().find((s) => s.name === entry.name)!;
  }

  async deleteServer(name: string): Promise<boolean> {
    if (!this.configs.has(name)) return false;
    await this.closeServer(name);
    this.configs.delete(name);
    this.errors.delete(name);
    this.checkedAt.delete(name);
    this.saveToDisk();
    return true;
  }

  async closeServer(name: string): Promise<void> {
    const conn = this.connections.get(name);
    if (!conn) return;
    this.connections.delete(name);
    try {
      await conn.client.close();
    } catch {
      try {
        await conn.transport.close();
      } catch {
        // Ignore close error
      }
    }
  }

  async closeAll(): Promise<void> {
    const names = [...this.connections.keys()];
    for (const name of names) {
      await this.closeServer(name);
    }
  }

  async refreshServer(name: string): Promise<McpServerStatus> {
    const cfg = this.configs.get(name);
    if (!cfg) {
      throw new Error(`mcp_server_not_found: ${name}`);
    }
    await this.closeServer(name);
    const nowIso = new Date().toISOString();
    this.checkedAt.set(name, nowIso);

    if (!cfg.enabled) {
      this.errors.set(name, null);
      return this.listServers().find((s) => s.name === name)!;
    }

    const client = new Client(
      { name: 'zhiyu-daemon', version: '0.2.0' },
      { capabilities: {} },
    );

    let transport: StdioClientTransport | StreamableHTTPClientTransport | SSEClientTransport;
    if (cfg.transport === 'stdio') {
      transport = new StdioClientTransport({
        command: cfg.command,
        args: cfg.args ?? [],
        env: cfg.env
          ? ({ ...process.env, ...cfg.env } as Record<string, string>)
          : undefined,
      });
    } else if (cfg.transport === 'http') {
      transport = new StreamableHTTPClientTransport(new URL(cfg.url), {
        requestInit: cfg.headers ? { headers: cfg.headers } : undefined,
      });
    } else {
      transport = new SSEClientTransport(new URL(cfg.url), {
        requestInit: cfg.headers ? { headers: cfg.headers } : undefined,
      });
    }

    try {
      await withTimeout(client.connect(transport), CONNECT_TIMEOUT_MS, 'connect');
      const listed = await withTimeout(
        client.listTools(),
        CONNECT_TIMEOUT_MS,
        'listTools',
      );
      const tools: DiscoveredMcpTool[] = (listed.tools ?? []).map((t) => ({
        serverName: cfg.name,
        toolName: t.name,
        description: t.description ?? `MCP tool ${cfg.name}:${t.name}`,
        inputSchema:
          (t.inputSchema as Record<string, unknown>) ?? {
            type: 'object',
            properties: {},
          },
      }));
      this.connections.set(cfg.name, { client, transport, tools });
      this.errors.set(cfg.name, null);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.errors.set(cfg.name, msg);
      try {
        await client.close();
      } catch {
        // Ignore cleanup failure
      }
    }

    return this.listServers().find((s) => s.name === name)!;
  }

  async refreshAll(): Promise<McpServerStatus[]> {
    const names = [...this.configs.keys()];
    for (const name of names) {
      await this.refreshServer(name);
    }
    return this.listServers();
  }

  listConnectedTools(): DiscoveredMcpTool[] {
    const all: DiscoveredMcpTool[] = [];
    for (const conn of this.connections.values()) {
      all.push(...conn.tools);
    }
    return all;
  }

  async callTool(
    serverName: string,
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<unknown> {
    let conn = this.connections.get(serverName);
    if (!conn) {
      await this.refreshServer(serverName);
      conn = this.connections.get(serverName);
    }
    if (!conn) {
      throw new Error(
        `mcp_server_unavailable: ${serverName} (${
          this.errors.get(serverName) ?? 'disconnected'
        })`,
      );
    }
    return withTimeout(
      conn.client.callTool({ name: toolName, arguments: args }),
      CONNECT_TIMEOUT_MS,
      `callTool:${toolName}`,
    );
  }

  getStats() {
    const servers = this.listServers();
    const connectedServers = servers.filter((s) => s.status === 'connected').length;
    const degradedServers = servers.filter((s) => s.status === 'degraded').length;
    const totalTools = servers.reduce((sum, s) => sum + s.tools.length, 0);
    return {
      totalServers: servers.length,
      connectedServers,
      degradedServers,
      totalTools,
    };
  }
}

export function createMcpAgentTools(ctx: {
  db: ZhiyuDatabase;
  dataDir: string;
  workspaceDir: string;
  mcpManager: McpManager;
  sessionId?: string;
  runId?: string;
  getApprovalMode?: () => ApprovalMode;
  onInboxCreated?: (item: InboxItemRow) => void;
  waitForApproval?: (
    item: InboxItemRow,
    signal?: AbortSignal,
  ) => Promise<InboxItemRow>;
}): AgentTool<any>[] {
  const discovered = ctx.mcpManager.listConnectedTools();
  return discovered.map((tool) => {
    const safeName = `mcp__${sanitizeToolIdentifier(
      tool.serverName,
    )}__${sanitizeToolIdentifier(tool.toolName)}`;
    const resourceId = `mcp:${tool.serverName}:${tool.toolName}`;

    return {
      name: safeName,
      label: `MCP · ${tool.serverName}:${tool.toolName}`,
      description: `[MCP ${tool.serverName}] ${tool.description}`,
      parameters: Type.Record(Type.String(), Type.Any()),
      execute: async (id: string, rawParams: unknown, signal?: AbortSignal) => {
        const args =
          rawParams && typeof rawParams === 'object'
            ? (rawParams as Record<string, unknown>)
            : {};

        const policy = evaluatePolicy(ctx.db, {
          actionType: 'mcp_tool',
          toolName: safeName,
          resource: resourceId,
          workspaceDir: ctx.workspaceDir,
          dataDir: ctx.dataDir,
          sessionId: ctx.sessionId,
        });

        if (policy.decision === 'deny') {
          appendAuditLog(ctx.db, {
            actor: 'agent',
            runId: ctx.runId,
            sessionId: ctx.sessionId,
            toolName: safeName,
            actionType: 'mcp_tool',
            decision: 'deny',
            idempotencyKey: id,
            targetResource: resourceId,
            outcome: 'blocked_by_policy',
            error: policy.reason,
          });
          return textResult({
            status: 'denied',
            resource: resourceId,
            reason: policy.reason,
          });
        }

        if (policy.decision === 'confirm') {
          const mode = ctx.getApprovalMode?.() ?? 'ask';
          if (mode === 'full_access') {
            const output = await ctx.mcpManager.callTool(
              tool.serverName,
              tool.toolName,
              args,
            );
            appendAuditLog(ctx.db, {
              actor: 'agent_full_access',
              runId: ctx.runId,
              sessionId: ctx.sessionId,
              toolName: safeName,
              actionType: 'mcp_tool',
              decision: 'allow',
              idempotencyKey: id,
              targetResource: resourceId,
              outcome: 'ok_full_access',
            });
            return textResult({ status: 'ok', result: output });
          }

          const idempotencyKey = `mcp_${ctx.sessionId ?? 'nosess'}_${ctx.runId ?? 'norun'}_${id}`;
          const { item } = submitInboxItem(ctx.db, {
            kind: 'approval',
            title: `申请调用 MCP 工具: ${tool.serverName}:${tool.toolName}`,
            summary: `${policy.reason}\n工具: ${resourceId}`,
            actionType: 'mcp_tool',
            actionPayload: {
              serverName: tool.serverName,
              toolName: tool.toolName,
              args,
              resource: resourceId,
            },
            riskLevel: policy.riskLevel,
            idempotencyKey,
          });
          ctx.onInboxCreated?.(item);
          appendAuditLog(ctx.db, {
            actor: 'agent',
            runId: ctx.runId,
            sessionId: ctx.sessionId,
            toolName: safeName,
            actionType: 'mcp_tool',
            decision: 'confirm',
            idempotencyKey,
            targetResource: resourceId,
            outcome: 'queued_to_inbox',
          });

          if (!ctx.waitForApproval) {
            return textResult({
              status: 'pending_approval',
              inboxItemId: item.id,
              resource: resourceId,
              reason: policy.reason,
            });
          }

          const resolved = await ctx.waitForApproval(item, signal);
          const execJson = safeParse(resolved.execution_result_json);
          if (resolved.status === 'executed') {
            return textResult({
              status: 'ok',
              approvedViaInbox: true,
              inboxItemId: resolved.id,
              result: execJson.result ?? null,
            });
          }
          return textResult({
            status: resolved.status,
            inboxItemId: resolved.id,
            reason: '未获得批准或执行失败',
          });
        }

        const output = await ctx.mcpManager.callTool(
          tool.serverName,
          tool.toolName,
          args,
        );
        appendAuditLog(ctx.db, {
          actor: 'agent',
          runId: ctx.runId,
          sessionId: ctx.sessionId,
          toolName: safeName,
          actionType: 'mcp_tool',
          decision: 'allow',
          idempotencyKey: id,
          targetResource: resourceId,
          outcome: 'ok',
        });
        return textResult({ status: 'ok', result: output });
      },
    };
  });
}

function textResult(payload: unknown) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(payload, null, 2) }],
    details: payload,
  };
}

function safeParse(raw: string | null): Record<string, unknown> {
  if (!raw) return {};
  try {
    const p = JSON.parse(raw);
    return p && typeof p === 'object' ? (p as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  label: string,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`mcp_timeout_${label}_${ms}ms`));
    }, ms);
    promise.then(
      (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}
