import fs from 'node:fs';
import { nanoid } from 'nanoid';
import {
  PiHarnessRuntimeAdapter,
  createPiRuntimeOptionsFromModelConfig,
  type ConversationMessage,
} from '../pi-runtime';
import { loadOrCreateMasterKey } from '../crypto';
import {
  appendAuditLog,
  appendRawEvent,
  getRawEventsByIds,
  listAuditLogs,
  openZhiyuDatabase,
  type AuditLogRow,
  type RawEventRow,
  type ZhiyuDatabase,
} from '../db/client';
import {
  countPendingInboxItems,
  getInboxItem,
  listInboxItems,
  resolveInboxItem,
  type InboxItemRow,
} from '../inbox/service';
import {
  activateModelProfile,
  deleteModelProfile,
  listModelProfiles,
  resolveEffectiveModelConfig,
  testModelConnection,
  upsertModelProfile,
  type SafeModelProfile,
  type UpsertModelProfileInput,
} from '../models/service';
import {
  ensureWorkspaceInitialized,
  resolveDataPaths,
  type DataPaths,
} from '../paths';
import {
  addPolicyRule,
  deletePolicyRule,
  listImmutableDenyRules,
  listPolicyRules,
  type PolicyDecision,
} from '../policy/engine';
import {
  createBuiltinTools,
  executeApprovedInboxAction,
  listMemoryRevisions,
  listWorkspaceFiles,
  readWorkspacePreviewFile,
  type ApprovalMode,
} from '../tools/builtin';
import type { MemoryKind } from '../memory/markdown';
import {
  MemoryService,
  type MemorySearchHit,
} from '../memory/memory-service';
import {
  WeChatChannelAdapter,
  type WechatIngestMessage,
} from '../channels/wechat-adapter';
import { McpManager, type McpServerConfig } from '../mcp/mcp-manager';
import {
  TaskSchedulerService,
  type TaskExecutionContext,
  type TaskExecutionResult,
} from '../scheduler/task-scheduler';
import { submitInboxItem } from '../inbox/service';

export interface SessionRow {
  id: string;
  channel: string;
  title: string;
  mode: string;
  status: string;
  created_at: string;
  updated_at: string;
}

export interface SessionMessageRow {
  id: string;
  session_id: string;
  role: 'user' | 'assistant' | 'system';
  content_json: string;
  raw_event_id: string | null;
  token_usage: number | null;
  created_at: string;
}

export type AgentStreamEvent =
  | { type: 'session'; sessionId: string; title: string }
  | { type: 'text'; content: string }
  | { type: 'reasoning'; content: string }
  | {
      type: 'tool_use';
      id: string;
      name: string;
      input: unknown;
    }
  | {
      type: 'tool_result';
      toolUseId: string;
      output: string;
      isError?: boolean;
    }
  | { type: 'inbox_created'; item: InboxItemRow }
  | { type: 'approval_required'; item: InboxItemRow }
  | { type: 'approval_resolved'; item: InboxItemRow }
  | {
      type: 'memory_updated';
      path: string;
      action: 'create' | 'update';
      sourceEventIds: string[];
    }
  | { type: 'error'; message: string; code?: string }
  | { type: 'done' };

const MAX_HISTORY_MESSAGES = 24;
const MAX_HISTORY_CHARS = 24_000;

interface ApprovalWaiter {
  sessionId: string;
  resolve: (item: InboxItemRow) => void;
  reject: (error: Error) => void;
}

function createEventChannel<T>() {
  const queue: T[] = [];
  let wake: (() => void) | undefined;
  let closed = false;
  return {
    push(item: T) {
      if (closed) return;
      queue.push(item);
      wake?.();
      wake = undefined;
    },
    close() {
      closed = true;
      wake?.();
      wake = undefined;
    },
    async *[Symbol.asyncIterator]() {
      while (!closed || queue.length > 0) {
        if (queue.length > 0) {
          yield queue.shift()!;
        } else {
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
        }
      }
    },
  };
}

export class PersonalAgentService {
  readonly paths: DataPaths;
  readonly db: ZhiyuDatabase;
  readonly masterKey: Buffer;
  readonly memory: MemoryService;
  readonly tasks: TaskSchedulerService;
  readonly mcp: McpManager;
  readonly wechat: WeChatChannelAdapter;
  readonly startedAt: string;
  private readonly activeRuns = new Map<string, AbortController>();
  private readonly approvalWaiters = new Map<string, ApprovalWaiter>();
  private readonly sessionApprovalModes = new Map<string, ApprovalMode>();

  constructor(customDataDir?: string) {
    this.paths = resolveDataPaths(customDataDir);
    ensureWorkspaceInitialized(this.paths);
    this.masterKey = loadOrCreateMasterKey(this.paths.keyPath);
    const opened = openZhiyuDatabase(this.paths.dbPath);
    this.db = opened.db;
    this.memory = new MemoryService(this.db, this.paths, this.masterKey, {
      ftsEnabled: opened.ftsEnabled,
      vecEnabled: opened.vecEnabled,
    });
    this.memory.syncWorkspaceIndex();
    this.memory.startWatcher();

    this.mcp = new McpManager(this.paths.dataDir);
    this.wechat = new WeChatChannelAdapter(this.db);
    this.tasks = new TaskSchedulerService(this.db, this.paths, {
      memoryService: this.memory,
      executor: (ctx) => this.executeScheduledTask(ctx),
    });
    this.tasks.start();
    void this.mcp.refreshAll();
    this.startedAt = new Date().toISOString();
  }

  close(): void {
    this.tasks.stop();
    this.memory.stopWatcher();
    void this.mcp.closeAll();
    for (const controller of this.activeRuns.values()) {
      controller.abort();
    }
    this.activeRuns.clear();
    for (const [id, waiter] of this.approvalWaiters.entries()) {
      waiter.reject(new Error('daemon_closing'));
      this.approvalWaiters.delete(id);
    }
    this.db.close();
  }

  setSessionApprovalMode(sessionId: string, mode: ApprovalMode): void {
    this.sessionApprovalModes.set(sessionId, mode);
  }

  getSessionApprovalMode(sessionId: string): ApprovalMode {
    return this.sessionApprovalModes.get(sessionId) ?? 'ask';
  }

  getHealthStatus() {
    const activeModel = resolveEffectiveModelConfig(
      this.db,
      this.masterKey,
      'main',
    );
    const warnings: string[] = [];
    if (!activeModel) {
      warnings.push('model_not_configured');
    }
    return {
      ok: true,
      startedAt: this.startedAt,
      uptimeSec: Math.floor(
        (Date.now() - new Date(this.startedAt).getTime()) / 1000,
      ),
      heartbeatAt: new Date().toISOString(),
      activeRuns: this.activeRuns.size,
      activeSessionIds: [...this.activeRuns.keys()],
      pendingInboxCount: countPendingInboxItems(this.db),
      modelConfigured: Boolean(activeModel),
      activeModel: activeModel
        ? {
            id: activeModel.id,
            name: activeModel.name,
            protocol: activeModel.protocol,
            modelId: activeModel.modelId,
            baseUrl: activeModel.baseUrl,
            source: activeModel.source,
          }
        : null,
      dataDir: this.paths.dataDir,
      workspaceDir: this.paths.workspaceDir,
      dbPath: this.paths.dbPath,
      memoryStats: this.memory.getStats(),
      schedulerStats: this.tasks.getStats(),
      mcpStats: this.mcp.getStats(),
      wechatServiceUrl: this.wechat.serviceUrl,
      warnings,
    };
  }

  // --- Sessions & Messages ---

  listSessions(): SessionRow[] {
    return this.db
      .prepare('SELECT * FROM sessions ORDER BY updated_at DESC LIMIT 100')
      .all() as SessionRow[];
  }

  createSession(title?: string): SessionRow {
    const id = `ses_${nanoid(12)}`;
    const now = new Date().toISOString();
    const safeTitle = title?.trim() || '新对话';
    this.db
      .prepare(
        `INSERT INTO sessions (id, channel, title, mode, status, created_at, updated_at)
         VALUES (?, 'console', ?, 'chief', 'active', ?, ?)`,
      )
      .run(id, safeTitle, now, now);
    return this.db
      .prepare('SELECT * FROM sessions WHERE id = ?')
      .get(id) as SessionRow;
  }

  getSession(id: string): SessionRow | undefined {
    return this.db
      .prepare('SELECT * FROM sessions WHERE id = ?')
      .get(id) as SessionRow | undefined;
  }

  deleteSession(id: string): boolean {
    this.abortSession(id);
    this.sessionApprovalModes.delete(id);
    const res = this.db.prepare('DELETE FROM sessions WHERE id = ?').run(id);
    return res.changes > 0;
  }

  getSessionMessages(sessionId: string): Array<{
    id: string;
    sessionId: string;
    role: 'user' | 'assistant' | 'system';
    text: string;
    reasoning?: string;
    toolCalls?: unknown[];
    createdAt: string;
  }> {
    const rows = this.db
      .prepare(
        'SELECT * FROM messages WHERE session_id = ? ORDER BY created_at ASC',
      )
      .all(sessionId) as SessionMessageRow[];
    return rows.map((row) => {
      const parsed = safeJsonParse(row.content_json);
      return {
        id: row.id,
        sessionId: row.session_id,
        role: row.role,
        text: typeof parsed.text === 'string' ? parsed.text : '',
        reasoning:
          typeof parsed.reasoning === 'string' && parsed.reasoning.length > 0
            ? parsed.reasoning
            : undefined,
        toolCalls: Array.isArray(parsed.toolCalls) ? parsed.toolCalls : undefined,
        createdAt: row.created_at,
      };
    });
  }

  private appendSessionMessage(input: {
    sessionId: string;
    role: 'user' | 'assistant' | 'system';
    text: string;
    reasoning?: string;
    toolCalls?: unknown[];
    rawEventId?: string | null;
  }): void {
    const id = `msg_${nanoid(12)}`;
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO messages (id, session_id, role, content_json, raw_event_id, token_usage, created_at)
         VALUES (?, ?, ?, ?, ?, NULL, ?)`,
      )
      .run(
        id,
        input.sessionId,
        input.role,
        JSON.stringify({
          text: input.text,
          ...(input.reasoning && input.reasoning.trim().length > 0
            ? { reasoning: input.reasoning }
            : {}),
          ...(input.toolCalls && input.toolCalls.length > 0
            ? { toolCalls: input.toolCalls }
            : {}),
        }),
        input.rawEventId ?? null,
        now,
      );
    this.db
      .prepare('UPDATE sessions SET updated_at = ? WHERE id = ?')
      .run(now, input.sessionId);
  }

  private buildSystemPrompt(recalledHits: MemorySearchHit[] = []): string {
    let identityText = '';
    try {
      if (fs.existsSync(this.paths.identityPath)) {
        identityText = fs.readFileSync(this.paths.identityPath, 'utf8').trim();
      }
    } catch {
      identityText = '';
    }

    const recalledSection =
      recalledHits.length > 0
        ? [
            '--- 相关个人记忆（自动召回，owner_override 优先于自动沉淀）---',
            ...recalledHits.map(
              (h) =>
                `- [${h.filePath} · trust=${h.trustLevel} · sources=${
                  h.sourceEventIds.join(',') || 'none'
                }]\n  ${h.snippet.replace(/\n+/g, ' ').slice(0, 260)}`,
            ),
          ].join('\n')
        : '';

    return [
      '你是 Zhiyu Personal Agent（个人智能体主管家）。',
      `你的本地工作区目录是：${this.paths.workspaceDir}`,
      '行为原则：',
      '1. 你的所有工作与记忆沉淀都以本地可读 Markdown（workspace/）和结构化状态为依据；需要核对个人历史事实时优先调用 memory_search。',
      '2. 当主人分享持久性的个人偏好、人物关系、项目进展、重要日程或明确要求记住某事时，主动调用 memory_write 沉淀到 workspace/memory/ 或 daily/ 或 knowledge/，不得未经核实编造历史事实。',
      '3. 任何工具调用都受到宿主的 Policy Engine（denied 优先于 allowed）硬性约束；已被主人手工纠错（owner_override）的文件受到保护，修改需经主人审批。',
      '4. 在默认审批模式下，修改 IDENTITY.md、修改 owner_override 记忆、读写工作区外文件/目录或执行非只读命令时，系统会暂停当前工具调用并在对话页内请求主人审批；主人批准后工具会自动继续执行并返回真实结果。如果工具返回 rejected / expired / pending_approval，必须如实告知主人，不得假装已完成。',
      '5. 当工具返回 status: "denied" 时，说明命中系统红线或策略禁止，如实解释原因，不得尝试绕过。',
      '6. 使用中文与主人沟通（除非主人用其他语言提问），回答简洁直接、有事实依据。',
      identityText ? `\n--- 主人画像与核心规则 (IDENTITY.md) ---\n${identityText}` : '',
      recalledSection ? `\n${recalledSection}` : '',
    ]
      .filter(Boolean)
      .join('\n');
  }

  private loadConversationHistory(sessionId: string): ConversationMessage[] {
    const msgs = this.getSessionMessages(sessionId).filter(
      (m): m is typeof m & { role: 'user' | 'assistant' } =>
        (m.role === 'user' || m.role === 'assistant') && m.text.trim().length > 0,
    );
    const recent = msgs.slice(-MAX_HISTORY_MESSAGES);
    const bounded: ConversationMessage[] = [];
    let totalChars = 0;
    for (let i = recent.length - 1; i >= 0; i--) {
      const m = recent[i];
      if (totalChars + m.text.length > MAX_HISTORY_CHARS) break;
      totalChars += m.text.length;
      bounded.unshift({ role: m.role, content: m.text });
    }
    return bounded;
  }

  private cancelPendingApprovalOnAbort(itemId: string): InboxItemRow | undefined {
    const existing = getInboxItem(this.db, itemId);
    if (!existing || existing.status !== 'pending') {
      return existing;
    }
    const nowIso = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE inbox_items
         SET status = 'rejected', resolved_by = 'aborted_by_user', resolved_at = ?,
             execution_result_json = ?
         WHERE id = ? AND status = 'pending'`,
      )
      .run(
        nowIso,
        JSON.stringify({ rejected: true, reason: '对话已停止，待审批动作取消' }),
        itemId,
      );
    appendAuditLog(this.db, {
      actor: 'owner',
      toolName: existing.action_type,
      actionType: existing.action_type,
      decision: 'deny',
      idempotencyKey: existing.idempotency_key,
      outcome: 'aborted_while_pending',
    });
    return getInboxItem(this.db, itemId);
  }

  private notifyApprovalWaiter(id: string): void {
    const waiter = this.approvalWaiters.get(id);
    if (!waiter) return;
    this.approvalWaiters.delete(id);
    const updated = getInboxItem(this.db, id);
    if (updated) {
      waiter.resolve(updated);
    } else {
      waiter.reject(new Error('inbox_item_missing_after_resolution'));
    }
  }

  async *streamChat(input: {
    sessionId?: string;
    message: string;
    approvalMode?: ApprovalMode;
  }): AsyncGenerator<AgentStreamEvent> {
    const trimmedMessage = input.message.trim();
    if (!trimmedMessage) {
      yield { type: 'error', message: '消息内容不能为空', code: 'empty_message' };
      yield { type: 'done' };
      return;
    }

    let session = input.sessionId ? this.getSession(input.sessionId) : undefined;
    if (!session) {
      const autoTitle =
        trimmedMessage.length > 24
          ? `${trimmedMessage.slice(0, 24)}...`
          : trimmedMessage;
      session = this.createSession(autoTitle);
    } else if (session.title === '新对话') {
      const autoTitle =
        trimmedMessage.length > 24
          ? `${trimmedMessage.slice(0, 24)}...`
          : trimmedMessage;
      this.db
        .prepare('UPDATE sessions SET title = ? WHERE id = ?')
        .run(autoTitle, session.id);
      session = { ...session, title: autoTitle };
    }

    const activeSessionId = session.id;
    this.sessionApprovalModes.set(
      activeSessionId,
      input.approvalMode ?? 'ask',
    );

    yield { type: 'session', sessionId: activeSessionId, title: session.title };

    if (this.activeRuns.has(activeSessionId)) {
      yield {
        type: 'error',
        code: 'session_busy',
        message: '当前会话正在执行中，请等待完成或先点击停止',
      };
      yield { type: 'done' };
      return;
    }

    const history = this.loadConversationHistory(activeSessionId);

    const rawEventId = appendRawEvent(this.db, {
      source: 'console',
      externalId: activeSessionId,
      payload: { role: 'user', text: trimmedMessage },
    });
    this.appendSessionMessage({
      sessionId: activeSessionId,
      role: 'user',
      text: trimmedMessage,
      rawEventId,
    });

    const modelConfig = resolveEffectiveModelConfig(
      this.db,
      this.masterKey,
      'main',
    );
    if (!modelConfig) {
      yield {
        type: 'error',
        code: 'model_not_configured',
        message: '尚未配置可用模型连接，请先前往「设置与边界」添加并激活模型。',
      };
      yield { type: 'done' };
      return;
    }

    const controller = new AbortController();
    const runId = `run_${nanoid(10)}`;
    const channel = createEventChannel<AgentStreamEvent>();
    const toolTrace: Array<{
      id: string;
      name: string;
      input: unknown;
      output?: string;
      isError?: boolean;
    }> = [];

    this.activeRuns.set(activeSessionId, controller);

    const pumpPromise = (async () => {
      let assistantText = '';
      let reasoningText = '';
      try {
        const runtimeOptions = createPiRuntimeOptionsFromModelConfig({
          protocol: modelConfig.protocol,
          baseUrl: modelConfig.baseUrl,
          apiKey: modelConfig.apiKey,
          model: modelConfig.modelId,
        });

        const recall = await this.memory
          .searchMemory({
            query: trimmedMessage,
            limit: 5,
            excludePaths: ['IDENTITY.md'],
          })
          .catch(() => ({ hits: [] as MemorySearchHit[] }));

        const tools = createBuiltinTools({
          db: this.db,
          dataDir: this.paths.dataDir,
          workspaceDir: this.paths.workspaceDir,
          sessionId: activeSessionId,
          runId,
          currentRawEventId: rawEventId,
          memoryService: this.memory,
          taskScheduler: this.tasks,
          mcpManager: this.mcp,
          wechatAdapter: this.wechat,
          getApprovalMode: () =>
            this.sessionApprovalModes.get(activeSessionId) ?? 'ask',
          onInboxCreated: (item) => {
            channel.push({ type: 'inbox_created', item });
          },
          onMemoryUpdated: (info) => {
            channel.push({ type: 'memory_updated', ...info });
          },
          waitForApproval: (item, signal) => {
            channel.push({ type: 'approval_required', item });
            return new Promise<InboxItemRow>((resolve, reject) => {
              const onAbort = () => {
                this.approvalWaiters.delete(item.id);
                const cancelled = this.cancelPendingApprovalOnAbort(item.id);
                if (cancelled) {
                  channel.push({ type: 'approval_resolved', item: cancelled });
                }
                const abortErr = new Error('审批已取消');
                abortErr.name = 'AbortError';
                reject(abortErr);
              };

              if (signal?.aborted) {
                onAbort();
                return;
              }

              signal?.addEventListener('abort', onAbort, { once: true });
              this.approvalWaiters.set(item.id, {
                sessionId: activeSessionId,
                resolve: (resolvedItem) => {
                  signal?.removeEventListener('abort', onAbort);
                  channel.push({
                    type: 'approval_resolved',
                    item: resolvedItem,
                  });
                  resolve(resolvedItem);
                },
                reject: (err) => {
                  signal?.removeEventListener('abort', onAbort);
                  reject(err);
                },
              });
            });
          },
        });

        const adapter = new PiHarnessRuntimeAdapter({
          ...runtimeOptions,
          systemPrompt: this.buildSystemPrompt(recall.hits),
          tools,
        });

        for await (const msg of adapter.run({
          operation: 'run',
          prompt: trimmedMessage,
          options: {
            sessionId: `${activeSessionId}:${runId}`,
            conversation: history,
            abortController: controller,
          },
        })) {
          if (msg.type === 'text' && msg.content) {
            assistantText += msg.content;
            channel.push({ type: 'text', content: msg.content });
          } else if (msg.type === 'reasoning' && msg.content) {
            reasoningText += msg.content;
            channel.push({ type: 'reasoning', content: msg.content });
          } else if (msg.type === 'tool_use') {
            const entry = {
              id: msg.id ?? `tc_${nanoid(6)}`,
              name: msg.name ?? 'unknown',
              input: msg.input,
            };
            toolTrace.push(entry);
            channel.push({
              type: 'tool_use',
              id: entry.id,
              name: entry.name,
              input: entry.input,
            });
          } else if (msg.type === 'tool_result') {
            const toolUseId = msg.toolUseId ?? '';
            const match = toolTrace.find((t) => t.id === toolUseId);
            if (match) {
              match.output = msg.output;
              match.isError = msg.isError;
            }
            channel.push({
              type: 'tool_result',
              toolUseId,
              output: msg.output ?? '',
              isError: msg.isError,
            });
          } else if (msg.type === 'error') {
            channel.push({
              type: 'error',
              message: msg.message ?? '模型执行发生错误',
            });
          }
        }

        if (
          assistantText.trim() ||
          reasoningText.trim() ||
          toolTrace.length > 0
        ) {
          this.appendSessionMessage({
            sessionId: activeSessionId,
            role: 'assistant',
            text: assistantText,
            reasoning: reasoningText || undefined,
            toolCalls: toolTrace,
          });
        }
        channel.push({ type: 'done' });
      } catch (error) {
        if (
          assistantText.trim() ||
          reasoningText.trim() ||
          toolTrace.length > 0
        ) {
          this.appendSessionMessage({
            sessionId: activeSessionId,
            role: 'assistant',
            text: assistantText,
            reasoning: reasoningText || undefined,
            toolCalls: toolTrace,
          });
        }
        channel.push({
          type: 'error',
          message: error instanceof Error ? error.message : String(error),
        });
        channel.push({ type: 'done' });
      } finally {
        this.activeRuns.delete(activeSessionId);
        channel.close();
      }
    })();

    try {
      for await (const event of channel) {
        yield event;
      }
    } finally {
      await pumpPromise;
    }
  }

  abortSession(sessionId: string): boolean {
    const controller = this.activeRuns.get(sessionId);
    if (!controller) return false;
    controller.abort();
    return true;
  }

  // --- Inbox ---

  listInbox(filters?: { status?: string; kind?: string; limit?: number }) {
    return listInboxItems(this.db, filters);
  }

  getInbox(id: string) {
    return getInboxItem(this.db, id);
  }

  async approveInbox(
    id: string,
    note?: string,
    options?: { switchSessionToFullAccess?: boolean },
  ): Promise<InboxItemRow> {
    if (options?.switchSessionToFullAccess) {
      const waiter = this.approvalWaiters.get(id);
      if (waiter) {
        this.sessionApprovalModes.set(waiter.sessionId, 'full_access');
      }
    }
    try {
      return await resolveInboxItem(this.db, {
        id,
        resolution: 'approve',
        note,
        workspaceDir: this.paths.workspaceDir,
        dataDir: this.paths.dataDir,
        executor: (item) =>
          executeApprovedInboxAction(
            {
              db: this.db,
              workspaceDir: this.paths.workspaceDir,
              memoryService: this.memory,
              taskScheduler: this.tasks,
              mcpManager: this.mcp,
              wechatAdapter: this.wechat,
            },
            item,
          ),
      });
    } finally {
      this.notifyApprovalWaiter(id);
    }
  }

  async rejectInbox(id: string, note?: string): Promise<InboxItemRow> {
    try {
      return await resolveInboxItem(this.db, {
        id,
        resolution: 'reject',
        note,
        workspaceDir: this.paths.workspaceDir,
        dataDir: this.paths.dataDir,
      });
    } finally {
      this.notifyApprovalWaiter(id);
    }
  }

  // --- Workspace & Revisions ---

  listWorkspaceFiles() {
    return listWorkspaceFiles(this.paths.workspaceDir);
  }

  readWorkspaceFile(relativePath: string) {
    return readWorkspacePreviewFile(this.paths.workspaceDir, relativePath);
  }

  listRevisions(limit = 50) {
    return listMemoryRevisions(this.db, limit);
  }

  // --- Memory & Knowledge ---

  searchMemory(input: {
    query: string;
    kind?: MemoryKind;
    limit?: number;
    includeExpired?: boolean;
  }) {
    return this.memory.searchMemory(input);
  }

  listMemoryItems(kind?: MemoryKind) {
    return this.memory.listIndexedItems(kind);
  }

  reindexMemory() {
    return this.memory.syncWorkspaceIndex();
  }

  saveOwnerWorkspaceFile(input: {
    relativePath: string;
    content: string;
    reason?: string;
  }) {
    return this.memory.saveOwnerFile(input);
  }

  rollbackMemoryRevision(revisionId: string) {
    return this.memory.rollbackRevision(revisionId);
  }

  getRawEventsByIds(ids: string[]): RawEventRow[] {
    return getRawEventsByIds(this.db, ids);
  }

  // --- Tasks & Scheduler ---

  private async executeScheduledTask(
    ctx: TaskExecutionContext,
  ): Promise<TaskExecutionResult> {
    const modelConfig = resolveEffectiveModelConfig(
      this.db,
      this.masterKey,
      'main',
    );
    if (!modelConfig) {
      throw new Error('model_not_configured: 请先配置主模型后运行后台任务');
    }

    const runtimeOptions = createPiRuntimeOptionsFromModelConfig({
      protocol: modelConfig.protocol,
      baseUrl: modelConfig.baseUrl,
      apiKey: modelConfig.apiKey,
      model: modelConfig.modelId,
    });

    const tools = createBuiltinTools({
      db: this.db,
      dataDir: this.paths.dataDir,
      workspaceDir: this.paths.workspaceDir,
      runId: ctx.run.id,
      memoryService: this.memory,
      taskScheduler: this.tasks,
      mcpManager: this.mcp,
      wechatAdapter: this.wechat,
      getApprovalMode: () => 'ask',
    });

    const recall = await this.memory
      .searchMemory({ query: ctx.task.goal, limit: 5, excludePaths: ['IDENTITY.md'] })
      .catch(() => ({ hits: [] as MemorySearchHit[] }));

    const controller = new AbortController();
    const onAbort = () => controller.abort();
    ctx.signal.addEventListener('abort', onAbort, { once: true });

    const adapter = new PiHarnessRuntimeAdapter({
      ...runtimeOptions,
      systemPrompt: [
        this.buildSystemPrompt(recall.hits),
        '当前正在后台无人值守模式执行持续任务：需要主人审批的外部或越界操作会自动进入收件箱，不要假装完成。',
      ].join('\n'),
      tools,
    });

    let output = '';
    try {
      const prompt = [
        `后台任务：${ctx.task.title}`,
        `触发来源：${ctx.triggerSource}`,
        `任务目标：${ctx.task.goal}`,
        ctx.task.checkpoint_json
          ? `上次检查点：${ctx.task.checkpoint_json}`
          : '',
        '请推进本次任务并输出结构化简报摘要。',
      ]
        .filter(Boolean)
        .join('\n');

      for await (const msg of adapter.run({
        operation: 'run',
        prompt,
        options: {
          sessionId: `task:${ctx.task.id}:${ctx.run.id}`,
          abortController: controller,
        },
      })) {
        if (msg.type === 'text' && msg.content) {
          output += msg.content;
        } else if (msg.type === 'error' && msg.message) {
          throw new Error(msg.message);
        }
      }
    } finally {
      ctx.signal.removeEventListener('abort', onAbort);
    }

    return {
      summary: output.trim() || `任务「${ctx.task.title}」执行完毕`,
      checkpoint: {
        lastRunId: ctx.run.id,
        completedAt: new Date().toISOString(),
      },
    };
  }

  listTasks() {
    return this.tasks.listTasks();
  }

  createTask(input: {
    title: string;
    goal: string;
    cronExpr?: string;
    timezone?: string;
    enabled?: boolean;
  }) {
    return this.tasks.createTask(input);
  }

  runTaskNow(taskId: string) {
    return this.tasks.runTaskNow(taskId, 'manual');
  }

  pauseTask(taskId: string) {
    return this.tasks.pauseTask(taskId);
  }

  resumeTask(taskId: string) {
    return this.tasks.resumeTask(taskId);
  }

  deleteTask(taskId: string) {
    return this.tasks.deleteTask(taskId);
  }

  listTaskRuns(taskId?: string, limit = 30) {
    return this.tasks.listTaskRuns(taskId, limit);
  }

  // --- MCP Servers ---

  listMcpServers() {
    return this.mcp.listServers();
  }

  upsertMcpServer(entry: McpServerConfig) {
    return this.mcp.upsertServer(entry);
  }

  deleteMcpServer(name: string) {
    return this.mcp.deleteServer(name);
  }

  refreshMcpServer(name: string) {
    return this.mcp.refreshServer(name);
  }

  // --- WeChat Channel ---

  getWechatStatus() {
    return this.wechat.getHealth();
  }

  listWechatEvents(limit = 50) {
    return this.wechat.listRecentEvents(limit);
  }

  ingestWechatMessages(messages: WechatIngestMessage[]) {
    return this.wechat.ingestMessages(messages);
  }

  draftWechatReply(input: {
    recipientName: string;
    message: string;
    reason?: string;
  }) {
    const idempotencyKey = `wx_draft_${nanoid(12)}`;
    return submitInboxItem(this.db, {
      kind: 'approval',
      title: `申请发送微信消息给: ${input.recipientName}`,
      summary: `${input.reason || '人工或对话草拟外发消息'}\n正文: ${input.message}`,
      actionType: 'external_send_wechat',
      actionPayload: {
        recipientName: input.recipientName,
        message: input.message,
        reason: input.reason ?? null,
      },
      riskLevel: 'high',
      idempotencyKey,
    });
  }

  // --- Models ---

  listModels(): SafeModelProfile[] {
    return listModelProfiles(this.db, this.masterKey);
  }

  upsertModel(input: UpsertModelProfileInput): SafeModelProfile {
    return upsertModelProfile(this.db, this.masterKey, input);
  }

  activateModel(id: string): SafeModelProfile | null {
    return activateModelProfile(this.db, this.masterKey, id);
  }

  deleteModel(id: string): boolean {
    return deleteModelProfile(this.db, id);
  }

  async testModel(input: {
    id?: string;
    protocol?: 'openai-completions' | 'openai-responses' | 'anthropic-messages';
    baseUrl?: string;
    apiKey?: string;
    modelId?: string;
  }) {
    if (input.id) {
      const profiles = this.db
        .prepare('SELECT * FROM model_profiles WHERE id = ?')
        .all(input.id) as Array<{
        protocol: 'openai-completions' | 'openai-responses' | 'anthropic-messages';
        base_url: string;
        api_key_encrypted: string;
        model_id: string;
      }>;
      const row = profiles[0];
      if (!row) {
        return { ok: false, latencyMs: 0, error: 'model_profile_not_found' };
      }
      const effective = resolveEffectiveModelConfig(
        this.db,
        this.masterKey,
        'main',
      );
      const { decryptSecret } = await import('../crypto');
      const apiKey =
        input.apiKey?.trim() ||
        decryptSecret(row.api_key_encrypted, this.masterKey) ||
        effective?.apiKey ||
        '';
      return testModelConnection({
        protocol: input.protocol ?? row.protocol,
        baseUrl: input.baseUrl ?? row.base_url,
        apiKey,
        modelId: input.modelId ?? row.model_id,
      });
    }

    if (!input.baseUrl?.trim() || !input.apiKey?.trim() || !input.modelId?.trim()) {
      return {
        ok: false,
        latencyMs: 0,
        error: '测试连接需要填写 Base URL、API Key 与 Model ID',
      };
    }

    return testModelConnection({
      protocol: input.protocol ?? 'openai-completions',
      baseUrl: input.baseUrl,
      apiKey: input.apiKey,
      modelId: input.modelId,
    });
  }

  // --- Policies & Audit ---

  getPolicies() {
    return {
      immutableDenyRules: listImmutableDenyRules(),
      rules: listPolicyRules(this.db),
    };
  }

  addPolicyRule(input: {
    scope?: string;
    effect: PolicyDecision;
    actionPattern: string;
    resourcePattern: string;
    priority?: number;
    reason: string;
  }) {
    return addPolicyRule(this.db, input);
  }

  deletePolicyRule(id: string): boolean {
    return deletePolicyRule(this.db, id);
  }

  listAudit(limit = 50): AuditLogRow[] {
    return listAuditLogs(this.db, limit);
  }
}

function safeJsonParse(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}
