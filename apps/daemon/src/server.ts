import http, {
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import { URL } from 'node:url';
import {
  InboxError,
  PersonalAgentService,
  TaskSchedulerError,
  type AgentStreamEvent,
  type MemoryKind,
} from '@zhiyu/agent-core';
import { z } from 'zod';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);
const MAX_BODY_BYTES = 2 * 1024 * 1024;

const CreateSessionSchema = z.object({
  title: z.string().max(120).optional(),
});

const ChatStreamSchema = z.object({
  sessionId: z.string().min(1).optional(),
  message: z.string().min(1),
  approvalMode: z.enum(['ask', 'full_access']).optional(),
});

const ChatAbortSchema = z.object({
  sessionId: z.string().min(1),
});

const ApprovalModeSchema = z.object({
  approvalMode: z.enum(['ask', 'full_access']),
});

const InboxResolveSchema = z.object({
  note: z.string().max(500).optional(),
  switchSessionToFullAccess: z.boolean().optional(),
});

const ModelUpsertSchema = z.object({
  id: z.string().min(1).optional(),
  name: z.string().min(1).max(120),
  purpose: z.enum(['main', 'fast', 'embedding']).optional(),
  protocol: z.enum([
    'openai-completions',
    'openai-responses',
    'anthropic-messages',
  ]),
  baseUrl: z.string().url(),
  apiKey: z.string().optional(),
  modelId: z.string().min(1).max(200),
  isActive: z.boolean().optional(),
});

const ModelTestSchema = z.object({
  id: z.string().min(1).optional(),
  protocol: z
    .enum(['openai-completions', 'openai-responses', 'anthropic-messages'])
    .optional(),
  baseUrl: z.string().optional(),
  apiKey: z.string().optional(),
  modelId: z.string().optional(),
});

const PolicyRuleCreateSchema = z.object({
  scope: z.string().min(1).max(40).optional(),
  effect: z.enum(['deny', 'confirm', 'allow']),
  actionPattern: z.string().min(1).max(120),
  resourcePattern: z.string().min(1).max(260),
  priority: z.number().int().min(1).max(1000).optional(),
  reason: z.string().min(1).max(300),
});

const WorkspaceFileSaveSchema = z.object({
  path: z.string().min(1).max(300),
  content: z.string(),
  reason: z.string().max(300).optional(),
});

const TaskCreateSchema = z.object({
  title: z.string().min(1).max(160),
  goal: z.string().min(1).max(4000),
  cronExpr: z.string().max(100).optional(),
  timezone: z.string().max(60).optional(),
  enabled: z.boolean().optional(),
});

const McpServerUpsertSchema = z.discriminatedUnion('transport', [
  z.object({
    name: z.string().min(1).max(80),
    transport: z.literal('stdio'),
    command: z.string().min(1).max(300),
    args: z.array(z.string()).optional(),
    env: z.record(z.string(), z.string()).optional(),
    enabled: z.boolean().default(true),
  }),
  z.object({
    name: z.string().min(1).max(80),
    transport: z.enum(['http', 'sse']),
    url: z.string().url(),
    headers: z.record(z.string(), z.string()).optional(),
    enabled: z.boolean().default(true),
  }),
]);

const WechatIngestSchema = z.object({
  messages: z
    .array(
      z.object({
        externalId: z.string().min(1).max(200),
        sender: z.string().min(1).max(120),
        chatName: z.string().max(120).optional(),
        content: z.string().min(1).max(10000),
        observedAt: z.string().optional(),
      }),
    )
    .min(1)
    .max(100),
});

const WechatDraftSchema = z.object({
  recipientName: z.string().min(1).max(120),
  message: z.string().min(1).max(4000),
  reason: z.string().max(300).optional(),
});

function isLoopbackOrigin(origin: string | undefined): boolean {
  if (!origin) return false;
  try {
    const url = new URL(origin);
    return (
      (url.protocol === 'http:' || url.protocol === 'https:') &&
      (url.hostname === '127.0.0.1' ||
        url.hostname === 'localhost' ||
        url.hostname === '[::1]')
    );
  } catch {
    return false;
  }
}

function applyCors(req: IncomingMessage, res: ServerResponse): void {
  const origin = req.headers.origin;
  if (isLoopbackOrigin(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin!);
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader(
    'Access-Control-Allow-Methods',
    'GET, POST, PUT, DELETE, OPTIONS',
  );
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
}

function sendJson(
  res: ServerResponse,
  statusCode: number,
  body: unknown,
): void {
  const payload = JSON.stringify(body);
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(payload);
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_BODY_BYTES) {
      throw new Error('payload_too_large');
    }
    chunks.push(buf);
  }
  if (chunks.length === 0) return {};
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new Error('invalid_json');
  }
}

function writeSseEvent(
  res: ServerResponse,
  event: AgentStreamEvent,
): void {
  res.write(`event: ${event.type}\n`);
  res.write(`data: ${JSON.stringify(event)}\n\n`);
}

export interface DaemonServerOptions {
  dataDir?: string;
  host?: string;
  port?: number;
}

export function createDaemonServer(options: DaemonServerOptions = {}) {
  const host = options.host ?? '127.0.0.1';
  if (!LOOPBACK_HOSTS.has(host)) {
    throw new Error(
      `Refusing to bind Zhiyu Daemon to non-loopback host "${host}".`,
    );
  }
  const port = options.port ?? 4315;
  const service = new PersonalAgentService(options.dataDir);

  const server = http.createServer(async (req, res) => {
    applyCors(req, res);

    if (req.method === 'OPTIONS') {
      res.statusCode = 204;
      res.end();
      return;
    }

    const url = new URL(req.url ?? '/', `http://${host}:${port}`);
    const pathname = url.pathname;
    const method = req.method ?? 'GET';

    try {
      // Health
      if (method === 'GET' && pathname === '/api/health') {
        sendJson(res, 200, service.getHealthStatus());
        return;
      }

      // Sessions
      if (method === 'GET' && pathname === '/api/sessions') {
        sendJson(res, 200, { sessions: service.listSessions() });
        return;
      }
      if (method === 'POST' && pathname === '/api/sessions') {
        const parsed = CreateSessionSchema.parse(await readJsonBody(req));
        const session = service.createSession(parsed.title);
        sendJson(res, 201, { session });
        return;
      }

      const sessionMsgMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/messages$/);
      if (method === 'GET' && sessionMsgMatch) {
        const sessionId = decodeURIComponent(sessionMsgMatch[1]);
        const session = service.getSession(sessionId);
        if (!session) {
          sendJson(res, 404, { error: 'session_not_found' });
          return;
        }
        sendJson(res, 200, {
          session,
          messages: service.getSessionMessages(sessionId),
        });
        return;
      }

      const sessionDeleteMatch = pathname.match(/^\/api\/sessions\/([^/]+)$/);
      if (method === 'DELETE' && sessionDeleteMatch) {
        const sessionId = decodeURIComponent(sessionDeleteMatch[1]);
        const deleted = service.deleteSession(sessionId);
        if (!deleted) {
          sendJson(res, 404, { error: 'session_not_found' });
          return;
        }
        sendJson(res, 200, { ok: true });
        return;
      }

      const sessionModeMatch = pathname.match(
        /^\/api\/sessions\/([^/]+)\/approval-mode$/,
      );
      if (method === 'POST' && sessionModeMatch) {
        const sessionId = decodeURIComponent(sessionModeMatch[1]);
        const parsed = ApprovalModeSchema.parse(await readJsonBody(req));
        service.setSessionApprovalMode(sessionId, parsed.approvalMode);
        sendJson(res, 200, { ok: true, approvalMode: parsed.approvalMode });
        return;
      }

      // Chat stream & abort
      if (method === 'POST' && pathname === '/api/chat/stream') {
        const parsed = ChatStreamSchema.parse(await readJsonBody(req));
        res.socket?.setNoDelay(true);
        res.statusCode = 200;
        res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
        res.setHeader('Cache-Control', 'no-cache, no-transform');
        res.setHeader('Connection', 'keep-alive');
        res.setHeader('X-Accel-Buffering', 'no');
        res.flushHeaders?.();
        res.write(': connected\n\n');

        let clientClosed = false;
        let activeStreamSessionId: string | undefined = parsed.sessionId;
        const keepalive = setInterval(() => {
          if (!clientClosed && !res.writableEnded) {
            res.write(': keepalive\n\n');
          }
        }, 15_000);

        res.on('close', () => {
          if (!res.writableEnded) {
            clientClosed = true;
            if (activeStreamSessionId) {
              service.abortSession(activeStreamSessionId);
            }
          }
        });

        try {
          for await (const event of service.streamChat({
            sessionId: parsed.sessionId,
            message: parsed.message,
            approvalMode: parsed.approvalMode,
          })) {
            if (event.type === 'session') {
              activeStreamSessionId = event.sessionId;
            }
            if (clientClosed) break;
            writeSseEvent(res, event);
          }
          if (!clientClosed && !res.writableEnded) {
            res.end();
          }
        } finally {
          clearInterval(keepalive);
        }
        return;
      }

      if (method === 'POST' && pathname === '/api/chat/abort') {
        const parsed = ChatAbortSchema.parse(await readJsonBody(req));
        const aborted = service.abortSession(parsed.sessionId);
        sendJson(res, 200, { ok: true, aborted });
        return;
      }

      // Inbox
      if (method === 'GET' && pathname === '/api/inbox') {
        const status = url.searchParams.get('status') ?? undefined;
        const kind = url.searchParams.get('kind') ?? undefined;
        sendJson(res, 200, {
          items: service.listInbox({ status, kind }),
        });
        return;
      }

      const inboxApproveMatch = pathname.match(/^\/api\/inbox\/([^/]+)\/approve$/);
      if (method === 'POST' && inboxApproveMatch) {
        const id = decodeURIComponent(inboxApproveMatch[1]);
        const parsed = InboxResolveSchema.parse(await readJsonBody(req));
        const item = await service.approveInbox(id, parsed.note, {
          switchSessionToFullAccess: parsed.switchSessionToFullAccess,
        });
        sendJson(res, 200, { item });
        return;
      }

      const inboxRejectMatch = pathname.match(/^\/api\/inbox\/([^/]+)\/reject$/);
      if (method === 'POST' && inboxRejectMatch) {
        const id = decodeURIComponent(inboxRejectMatch[1]);
        const parsed = InboxResolveSchema.parse(await readJsonBody(req));
        const item = await service.rejectInbox(id, parsed.note);
        sendJson(res, 200, { item });
        return;
      }

      // Workspace & revisions
      if (method === 'GET' && pathname === '/api/workspace/files') {
        sendJson(res, 200, {
          workspaceDir: service.paths.workspaceDir,
          files: service.listWorkspaceFiles(),
        });
        return;
      }

      if (method === 'GET' && pathname === '/api/workspace/file') {
        const relPath = url.searchParams.get('path') ?? '';
        if (!relPath) {
          sendJson(res, 400, { error: 'path_required' });
          return;
        }
        sendJson(res, 200, service.readWorkspaceFile(relPath));
        return;
      }

      if (method === 'PUT' && pathname === '/api/workspace/file') {
        const parsed = WorkspaceFileSaveSchema.parse(await readJsonBody(req));
        const saved = service.saveOwnerWorkspaceFile({
          relativePath: parsed.path,
          content: parsed.content,
          reason: parsed.reason,
        });
        sendJson(res, 200, saved);
        return;
      }

      if (method === 'GET' && pathname === '/api/workspace/revisions') {
        const limit = Number(url.searchParams.get('limit') ?? '50');
        sendJson(res, 200, {
          revisions: service.listRevisions(
            Number.isFinite(limit) ? limit : 50,
          ),
        });
        return;
      }

      const revisionRollbackMatch = pathname.match(
        /^\/api\/workspace\/revisions\/([^/]+)\/rollback$/,
      );
      if (method === 'POST' && revisionRollbackMatch) {
        const id = decodeURIComponent(revisionRollbackMatch[1]);
        const rolled = service.rollbackMemoryRevision(id);
        sendJson(res, 200, rolled);
        return;
      }

      // Memory search, items, reindex & provenance
      if (method === 'GET' && pathname === '/api/memory/search') {
        const q = url.searchParams.get('q') ?? '';
        const kindParam = url.searchParams.get('kind') || undefined;
        const limit = Number(url.searchParams.get('limit') ?? '10');
        const result = await service.searchMemory({
          query: q,
          kind: kindParam as MemoryKind | undefined,
          limit: Number.isFinite(limit) ? limit : 10,
        });
        sendJson(res, 200, result);
        return;
      }

      if (method === 'GET' && pathname === '/api/memory/items') {
        const kindParam = url.searchParams.get('kind') || undefined;
        sendJson(res, 200, {
          stats: service.memory.getStats(),
          items: service.listMemoryItems(kindParam as MemoryKind | undefined),
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/memory/reindex') {
        const result = service.reindexMemory();
        sendJson(res, 200, {
          ...result,
          stats: service.memory.getStats(),
        });
        return;
      }

      if (method === 'GET' && pathname === '/api/raw-events') {
        const idsParam = url.searchParams.get('ids') ?? '';
        const ids = idsParam
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
        sendJson(res, 200, {
          events: service.getRawEventsByIds(ids),
        });
        return;
      }

      // Audit logs
      if (method === 'GET' && pathname === '/api/audit') {
        const limit = Number(url.searchParams.get('limit') ?? '50');
        sendJson(res, 200, {
          logs: service.listAudit(Number.isFinite(limit) ? limit : 50),
        });
        return;
      }

      // Model settings
      if (method === 'GET' && pathname === '/api/settings/models') {
        sendJson(res, 200, {
          models: service.listModels(),
          effective: service.getHealthStatus().activeModel,
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/settings/models') {
        const parsed = ModelUpsertSchema.parse(await readJsonBody(req));
        const model = service.upsertModel(parsed);
        sendJson(res, 200, { model });
        return;
      }

      if (method === 'POST' && pathname === '/api/settings/models/test') {
        const parsed = ModelTestSchema.parse(await readJsonBody(req));
        const result = await service.testModel(parsed);
        sendJson(res, 200, result);
        return;
      }

      const modelActivateMatch = pathname.match(
        /^\/api\/settings\/models\/([^/]+)\/activate$/,
      );
      if (method === 'POST' && modelActivateMatch) {
        const id = decodeURIComponent(modelActivateMatch[1]);
        const model = service.activateModel(id);
        if (!model) {
          sendJson(res, 404, { error: 'model_profile_not_found' });
          return;
        }
        sendJson(res, 200, { model });
        return;
      }

      const modelDeleteMatch = pathname.match(
        /^\/api\/settings\/models\/([^/]+)$/,
      );
      if (method === 'DELETE' && modelDeleteMatch) {
        const id = decodeURIComponent(modelDeleteMatch[1]);
        const deleted = service.deleteModel(id);
        if (!deleted) {
          sendJson(res, 404, { error: 'model_profile_not_found' });
          return;
        }
        sendJson(res, 200, { ok: true });
        return;
      }

      // Policy rules
      if (method === 'GET' && pathname === '/api/settings/policies') {
        sendJson(res, 200, service.getPolicies());
        return;
      }

      if (method === 'POST' && pathname === '/api/settings/policies') {
        const parsed = PolicyRuleCreateSchema.parse(await readJsonBody(req));
        const rule = service.addPolicyRule(parsed);
        sendJson(res, 201, { rule });
        return;
      }

      const policyDeleteMatch = pathname.match(
        /^\/api\/settings\/policies\/([^/]+)$/,
      );
      if (method === 'DELETE' && policyDeleteMatch) {
        const id = decodeURIComponent(policyDeleteMatch[1]);
        const deleted = service.deletePolicyRule(id);
        if (!deleted) {
          sendJson(res, 404, { error: 'policy_rule_not_found' });
          return;
        }
        sendJson(res, 200, { ok: true });
        return;
      }

      // Tasks & Scheduler
      if (method === 'GET' && pathname === '/api/tasks') {
        sendJson(res, 200, {
          stats: service.tasks.getStats(),
          tasks: service.listTasks(),
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/tasks') {
        const parsed = TaskCreateSchema.parse(await readJsonBody(req));
        const created = service.createTask(parsed);
        sendJson(res, 201, created);
        return;
      }

      const taskRunMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/run$/);
      if (method === 'POST' && taskRunMatch) {
        const id = decodeURIComponent(taskRunMatch[1]);
        const run = await service.runTaskNow(id);
        sendJson(res, 200, { run });
        return;
      }

      const taskPauseMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/pause$/);
      if (method === 'POST' && taskPauseMatch) {
        const id = decodeURIComponent(taskPauseMatch[1]);
        const ok = service.pauseTask(id);
        if (!ok) {
          sendJson(res, 404, { error: 'task_not_found' });
          return;
        }
        sendJson(res, 200, { ok: true });
        return;
      }

      const taskResumeMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/resume$/);
      if (method === 'POST' && taskResumeMatch) {
        const id = decodeURIComponent(taskResumeMatch[1]);
        const ok = service.resumeTask(id);
        if (!ok) {
          sendJson(res, 404, { error: 'task_not_found' });
          return;
        }
        sendJson(res, 200, { ok: true });
        return;
      }

      const taskRunsMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/runs$/);
      if (method === 'GET' && taskRunsMatch) {
        const id = decodeURIComponent(taskRunsMatch[1]);
        sendJson(res, 200, { runs: service.listTaskRuns(id, 30) });
        return;
      }

      const taskDeleteMatch = pathname.match(/^\/api\/tasks\/([^/]+)$/);
      if (method === 'DELETE' && taskDeleteMatch) {
        const id = decodeURIComponent(taskDeleteMatch[1]);
        const deleted = service.deleteTask(id);
        if (!deleted) {
          sendJson(res, 404, { error: 'task_not_found' });
          return;
        }
        sendJson(res, 200, { ok: true });
        return;
      }

      // MCP Servers
      if (method === 'GET' && pathname === '/api/mcp/servers') {
        sendJson(res, 200, {
          stats: service.mcp.getStats(),
          servers: service.listMcpServers(),
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/mcp/servers') {
        const parsed = McpServerUpsertSchema.parse(await readJsonBody(req));
        const serverStatus = await service.upsertMcpServer(parsed);
        sendJson(res, 200, { server: serverStatus });
        return;
      }

      const mcpRefreshMatch = pathname.match(
        /^\/api\/mcp\/servers\/([^/]+)\/refresh$/,
      );
      if (method === 'POST' && mcpRefreshMatch) {
        const name = decodeURIComponent(mcpRefreshMatch[1]);
        const serverStatus = await service.refreshMcpServer(name);
        sendJson(res, 200, { server: serverStatus });
        return;
      }

      const mcpDeleteMatch = pathname.match(/^\/api\/mcp\/servers\/([^/]+)$/);
      if (method === 'DELETE' && mcpDeleteMatch) {
        const name = decodeURIComponent(mcpDeleteMatch[1]);
        const deleted = await service.deleteMcpServer(name);
        if (!deleted) {
          sendJson(res, 404, { error: 'mcp_server_not_found' });
          return;
        }
        sendJson(res, 200, { ok: true });
        return;
      }

      // WeChat Channel
      if (method === 'GET' && pathname === '/api/channels/wechat/status') {
        sendJson(res, 200, await service.getWechatStatus());
        return;
      }

      if (method === 'GET' && pathname === '/api/channels/wechat/events') {
        const limit = Number(url.searchParams.get('limit') ?? '50');
        sendJson(res, 200, {
          events: service.listWechatEvents(Number.isFinite(limit) ? limit : 50),
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/channels/wechat/ingest') {
        const parsed = WechatIngestSchema.parse(await readJsonBody(req));
        sendJson(res, 200, service.ingestWechatMessages(parsed.messages));
        return;
      }

      if (method === 'POST' && pathname === '/api/channels/wechat/draft') {
        const parsed = WechatDraftSchema.parse(await readJsonBody(req));
        sendJson(res, 201, service.draftWechatReply(parsed));
        return;
      }

      sendJson(res, 404, { error: 'not_found', path: pathname });
    } catch (error) {
      if (error instanceof z.ZodError) {
        sendJson(res, 400, {
          error: 'validation_error',
          issues: error.issues,
        });
        return;
      }
      if (error instanceof TaskSchedulerError) {
        const status =
          error.code === 'task_not_found'
            ? 404
            : error.code === 'invalid_cron'
              ? 400
              : 409;
        sendJson(res, status, { error: error.code, message: error.message });
        return;
      }
      if (error instanceof InboxError) {
        const status =
          error.code === 'inbox_item_not_found'
            ? 404
            : error.code === 'policy_denied_on_revalidation'
              ? 403
              : 409;
        sendJson(res, status, { error: error.code, message: error.message });
        return;
      }
      const message = error instanceof Error ? error.message : String(error);
      if (message === 'payload_too_large') {
        sendJson(res, 413, { error: message });
        return;
      }
      if (message === 'invalid_json') {
        sendJson(res, 400, { error: message });
        return;
      }
      if (message === 'path_outside_workspace') {
        sendJson(res, 403, { error: message });
        return;
      }
      if (message === 'file_not_found' || message === 'revision_not_found') {
        sendJson(res, 404, { error: message });
        return;
      }
      if (message === 'api_key_required_for_new_profile') {
        sendJson(res, 400, { error: message });
        return;
      }
      sendJson(res, 500, { error: 'internal_error', message });
    }
  });

  return {
    server,
    service,
    async start(): Promise<{ host: string; port: number }> {
      return new Promise((resolve, reject) => {
        const onError = (err: Error) => reject(err);
        server.once('error', onError);
        server.listen(port, host, () => {
          server.removeListener('error', onError);
          const addr = server.address();
          const boundPort =
            typeof addr === 'object' && addr ? addr.port : port;
          resolve({ host, port: boundPort });
        });
      });
    },
    async stop(): Promise<void> {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
      service.close();
    },
  };
}
