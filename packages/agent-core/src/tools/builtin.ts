import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type { AgentTool } from '@earendil-works/pi-agent-core';
import { Type } from '@earendil-works/pi-ai';
import { nanoid } from 'nanoid';
import { appendAuditLog, type ZhiyuDatabase } from '../db/client';
import {
  submitInboxItem,
  type InboxItemRow,
} from '../inbox/service';
import { isInsideDirectory, resolveWorkspacePath } from '../paths';
import {
  inferMemoryKind,
  normalizeRelativePath,
  parseMemoryMarkdown,
  serializeMemoryMarkdown,
  type MemoryKind,
} from '../memory/markdown';
import type { MemoryService } from '../memory/memory-service';
import type { WeChatChannelAdapter } from '../channels/wechat-adapter';
import { createMcpAgentTools, type McpManager } from '../mcp/mcp-manager';
import type { TaskSchedulerService } from '../scheduler/task-scheduler';
import { evaluatePolicy } from '../policy/engine';

const execFileAsync = promisify(execFile);
const MAX_READ_BYTES = 64 * 1024;
const MAX_SHELL_OUTPUT_CHARS = 32 * 1024;

export type ApprovalMode = 'ask' | 'full_access';

export interface ToolRuntimeContext {
  db: ZhiyuDatabase;
  dataDir: string;
  workspaceDir: string;
  sessionId?: string;
  runId?: string;
  currentRawEventId?: string;
  memoryService?: MemoryService;
  taskScheduler?: TaskSchedulerService;
  mcpManager?: McpManager;
  wechatAdapter?: WeChatChannelAdapter;
  onInboxCreated?: (item: InboxItemRow) => void;
  onMemoryUpdated?: (info: {
    path: string;
    action: 'create' | 'update';
    sourceEventIds: string[];
  }) => void;
  getApprovalMode?: () => ApprovalMode;
  waitForApproval?: (
    item: InboxItemRow,
    signal?: AbortSignal,
  ) => Promise<InboxItemRow>;
}

export interface WorkspaceFileEntry {
  relativePath: string;
  fullPath: string;
  sizeBytes: number;
  updatedAt: string;
}

export interface MemoryRevisionRow {
  id: string;
  file_path: string;
  memory_id: string | null;
  actor: string;
  action: string;
  before_snapshot: string | null;
  after_snapshot: string | null;
  reason: string | null;
  source_event_ids_json: string;
  created_at: string;
}

function recordRevision(
  db: ZhiyuDatabase,
  input: {
    filePath: string;
    actor: string;
    action: 'create' | 'update';
    beforeSnapshot: string | null;
    afterSnapshot: string;
    reason?: string;
    sourceEventIds?: string[];
  },
): void {
  db.prepare(
    `INSERT INTO memory_revisions (
      id, file_path, memory_id, actor, action, before_snapshot, after_snapshot,
      reason, source_event_ids_json, created_at
    ) VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    `rev_${nanoid(12)}`,
    input.filePath,
    input.actor,
    input.action,
    input.beforeSnapshot,
    input.afterSnapshot,
    input.reason ?? null,
    JSON.stringify(input.sourceEventIds ?? []),
    new Date().toISOString(),
  );
}

export function listMemoryRevisions(
  db: ZhiyuDatabase,
  limit = 50,
): MemoryRevisionRow[] {
  const safeLimit = Math.max(1, Math.min(200, Math.floor(limit)));
  return db
    .prepare('SELECT * FROM memory_revisions ORDER BY created_at DESC LIMIT ?')
    .all(safeLimit) as MemoryRevisionRow[];
}

export function listWorkspaceFiles(workspaceDir: string): WorkspaceFileEntry[] {
  const results: WorkspaceFileEntry[] = [];
  function walk(dir: string) {
    if (!fs.existsSync(dir)) return;
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile()) {
        const stat = fs.statSync(fullPath);
        results.push({
          relativePath: path
            .relative(workspaceDir, fullPath)
            .replace(/\\/g, '/'),
          fullPath,
          sizeBytes: stat.size,
          updatedAt: stat.mtime.toISOString(),
        });
      }
    }
  }
  walk(workspaceDir);
  results.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
  return results;
}

export function readWorkspacePreviewFile(
  workspaceDir: string,
  relativePath: string,
): { relativePath: string; content: string; truncated: boolean } {
  const resolved = path.resolve(workspaceDir, relativePath);
  if (!isInsideDirectory(resolved, workspaceDir)) {
    throw new Error('path_outside_workspace');
  }
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
    throw new Error('file_not_found');
  }
  const raw = fs.readFileSync(resolved, 'utf8');
  const truncated = raw.length > MAX_READ_BYTES;
  return {
    relativePath: path.relative(workspaceDir, resolved).replace(/\\/g, '/'),
    content: truncated ? raw.slice(0, MAX_READ_BYTES) : raw,
    truncated,
  };
}

function listDirectory(targetPath: string) {
  if (!fs.existsSync(targetPath)) {
    return { status: 'not_found', path: targetPath, entries: [] };
  }
  const entries = fs.readdirSync(targetPath, { withFileTypes: true }).map((e) => ({
    name: e.name,
    type: e.isDirectory() ? 'dir' : 'file',
  }));
  return { status: 'ok', path: targetPath, entries };
}

function readTextFile(targetPath: string) {
  if (!fs.existsSync(targetPath) || !fs.statSync(targetPath).isFile()) {
    return { status: 'not_found', path: targetPath };
  }
  const raw = fs.readFileSync(targetPath, 'utf8');
  const truncated = raw.length > MAX_READ_BYTES;
  return {
    status: 'ok',
    path: targetPath,
    truncated,
    content: truncated ? raw.slice(0, MAX_READ_BYTES) : raw,
  };
}

function writeFileWithRevision(
  db: ZhiyuDatabase,
  input: {
    targetPath: string;
    content: string;
    actor: string;
    reason?: string;
    sourceEventIds?: string[];
  },
): { action: 'create' | 'update'; bytesWritten: number } {
  const existed = fs.existsSync(input.targetPath);
  const before = existed ? fs.readFileSync(input.targetPath, 'utf8') : null;
  fs.mkdirSync(path.dirname(input.targetPath), { recursive: true });
  fs.writeFileSync(input.targetPath, input.content, 'utf8');
  const action = existed ? 'update' : 'create';
  recordRevision(db, {
    filePath: input.targetPath,
    actor: input.actor,
    action,
    beforeSnapshot: before,
    afterSnapshot: input.content,
    reason: input.reason,
    sourceEventIds: input.sourceEventIds,
  });
  return {
    action,
    bytesWritten: Buffer.byteLength(input.content, 'utf8'),
  };
}

async function runShellCommand(
  command: string,
  cwd: string,
): Promise<{ status: string; command: string; stdout: string; stderr: string; exitCode: number }> {
  const shellBin =
    process.platform === 'win32' ? 'powershell.exe' : '/bin/sh';
  const shellArgs =
    process.platform === 'win32'
      ? ['-NoProfile', '-NonInteractive', '-Command', command]
      : ['-lc', command];

  try {
    const { stdout, stderr } = await execFileAsync(shellBin, shellArgs, {
      cwd,
      timeout: 15_000,
      maxBuffer: 1024 * 1024,
      windowsHide: true,
    });
    return {
      status: 'ok',
      command,
      stdout: stdout.slice(0, MAX_SHELL_OUTPUT_CHARS),
      stderr: stderr.slice(0, MAX_SHELL_OUTPUT_CHARS),
      exitCode: 0,
    };
  } catch (error: unknown) {
    const err = error as {
      stdout?: string;
      stderr?: string;
      code?: number;
      message?: string;
    };
    return {
      status: 'command_error',
      command,
      stdout: (err.stdout ?? '').slice(0, MAX_SHELL_OUTPUT_CHARS),
      stderr: (err.stderr ?? err.message ?? 'command_failed').slice(
        0,
        MAX_SHELL_OUTPUT_CHARS,
      ),
      exitCode: typeof err.code === 'number' ? err.code : 1,
    };
  }
}

function makeIdempotencyKey(parts: unknown[]): string {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify(parts))
    .digest('hex')
    .slice(0, 24);
}

function textResult(payload: unknown) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(payload, null, 2) }],
    details: payload,
  };
}

function safeParseJsonObject(raw: string | null): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object'
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

export async function executeApprovedInboxAction(
  ctx: Pick<
    ToolRuntimeContext,
    | 'db'
    | 'workspaceDir'
    | 'memoryService'
    | 'taskScheduler'
    | 'mcpManager'
    | 'wechatAdapter'
  >,
  item: InboxItemRow,
): Promise<unknown> {
  const payload = safeParseJsonObject(item.action_payload_json);

  if (item.action_type === 'workspace_list') {
    const targetPath = String(payload.path ?? '');
    if (!targetPath) throw new Error('missing_target_path');
    return listDirectory(targetPath);
  }

  if (item.action_type === 'workspace_read') {
    const targetPath = String(payload.path ?? '');
    if (!targetPath) throw new Error('missing_target_path');
    return readTextFile(targetPath);
  }

  if (
    item.action_type === 'workspace_write' ||
    item.action_type === 'memory_write'
  ) {
    const targetPath = String(payload.path ?? '');
    const content = String(payload.content ?? '');
    const reason =
      typeof payload.reason === 'string'
        ? payload.reason
        : `经收件箱批准 (${item.id})`;
    const sourceEventIds = Array.isArray(payload.sourceEventIds)
      ? payload.sourceEventIds.filter((s): s is string => typeof s === 'string')
      : [];
    if (!targetPath) {
      throw new Error('missing_target_path');
    }
    const insideWorkspace = isInsideDirectory(targetPath, ctx.workspaceDir);
    const relPath = insideWorkspace
      ? normalizeRelativePath(path.relative(ctx.workspaceDir, targetPath))
      : '';
    if (relPath) {
      ctx.memoryService?.markInternalWrite(relPath);
    }
    const writeInfo = writeFileWithRevision(ctx.db, {
      targetPath,
      content,
      actor: 'owner_approved',
      reason,
      sourceEventIds,
    });
    if (relPath && relPath.toLowerCase().endsWith('.md')) {
      ctx.memoryService?.syncSingleFile(relPath, { sourceEventIds });
      void ctx.memoryService?.indexEmbeddingsForFile(relPath);
    }
    return {
      executed: true,
      path: targetPath,
      ...writeInfo,
    };
  }

  if (item.action_type === 'shell_exec') {
    const command = String(payload.command ?? '');
    const cwd =
      typeof payload.cwd === 'string' && fs.existsSync(payload.cwd)
        ? payload.cwd
        : ctx.workspaceDir;
    if (!command) {
      throw new Error('missing_command');
    }
    return runShellCommand(command, cwd);
  }

  if (item.action_type === 'mcp_tool') {
    if (!ctx.mcpManager) {
      throw new Error('mcp_manager_unavailable');
    }
    const serverName = String(payload.serverName ?? '');
    const toolName = String(payload.toolName ?? '');
    const args =
      payload.args && typeof payload.args === 'object'
        ? (payload.args as Record<string, unknown>)
        : {};
    if (!serverName || !toolName) {
      throw new Error('missing_mcp_tool_target');
    }
    return ctx.mcpManager.callTool(serverName, toolName, args);
  }

  if (item.action_type === 'external_send_wechat') {
    if (!ctx.wechatAdapter) {
      throw new Error('wechat_adapter_unavailable');
    }
    const recipientName = String(payload.recipientName ?? '');
    const message = String(payload.message ?? '');
    if (!recipientName || !message) {
      throw new Error('missing_wechat_recipient_or_message');
    }
    return ctx.wechatAdapter.sendApprovedMessage({
      commandId: item.idempotency_key,
      recipientName,
      message,
    });
  }

  if (item.action_type === 'task_spawn') {
    if (!ctx.taskScheduler) {
      throw new Error('task_scheduler_unavailable');
    }
    const title = String(payload.title ?? '');
    const goal = String(payload.goal ?? '');
    const cronExpr =
      typeof payload.cronExpr === 'string' && payload.cronExpr.trim()
        ? payload.cronExpr.trim()
        : undefined;
    if (!title || !goal) {
      throw new Error('missing_task_title_or_goal');
    }
    return ctx.taskScheduler.createTask({ title, goal, cronExpr });
  }

  return {
    acknowledged: true,
    actionType: item.action_type,
  };
}

export function createBuiltinTools(ctx: ToolRuntimeContext): AgentTool<any>[] {
  async function executeWithPolicy(input: {
    callId: string;
    signal?: AbortSignal;
    actionType: string;
    toolName: string;
    resource?: string;
    command?: string;
    inboxTitle: string;
    inboxSummary: string;
    actionPayload: Record<string, unknown>;
    inputSummary?: string;
    alwaysConfirm?: boolean;
    execute: (actor: 'agent' | 'agent_full_access') => Promise<{
      payload: Record<string, unknown>;
      outcome?: string;
      error?: string | null;
    }>;
  }) {
    let policy = evaluatePolicy(ctx.db, {
      actionType: input.actionType,
      toolName: input.toolName,
      resource: input.resource,
      command: input.command,
      workspaceDir: ctx.workspaceDir,
      dataDir: ctx.dataDir,
      sessionId: ctx.sessionId,
    });

    if (
      (input.actionType === 'workspace_write' ||
        input.actionType === 'memory_write') &&
      policy.decision === 'allow' &&
      ctx.memoryService &&
      input.resource &&
      isInsideDirectory(input.resource, ctx.workspaceDir)
    ) {
      const relPath = normalizeRelativePath(
        path.relative(ctx.workspaceDir, input.resource),
      );
      if (ctx.memoryService.getFileTrustLevel(relPath) === 'owner_override') {
        policy = {
          decision: 'confirm',
          riskLevel: 'high',
          matchedRuleId: 'memory-owner-override-protection',
          reason:
            '该记忆文件已被主人手工纠错 (owner_override)，Agent 覆写需经主人批准',
          immutable: false,
        };
      }
    }

    const targetResource = input.resource ?? input.command ?? null;

    // 1. Denied always wins, even in full_access mode.
    if (policy.decision === 'deny') {
      appendAuditLog(ctx.db, {
        actor: 'agent',
        runId: ctx.runId,
        sessionId: ctx.sessionId,
        toolName: input.toolName,
        actionType: input.actionType,
        decision: 'deny',
        idempotencyKey: input.callId,
        targetResource,
        inputSummary: input.inputSummary ?? null,
        outcome: 'blocked_by_policy',
        error: policy.reason,
      });
      return textResult({
        status: 'denied',
        ...(targetResource ? { target: targetResource } : {}),
        reason: policy.reason,
      });
    }

    // 2. Confirm decision: skip prompt in full_access mode unless immutable/alwaysConfirm, otherwise route to Inbox.
    if (policy.decision === 'confirm') {
      const mode = ctx.getApprovalMode?.() ?? 'ask';
      if (mode === 'full_access' && !input.alwaysConfirm && !policy.immutable) {
        const res = await input.execute('agent_full_access');
        appendAuditLog(ctx.db, {
          actor: 'agent_full_access',
          runId: ctx.runId,
          sessionId: ctx.sessionId,
          toolName: input.toolName,
          actionType: input.actionType,
          decision: 'allow',
          idempotencyKey: input.callId,
          targetResource,
          inputSummary: input.inputSummary ?? null,
          outcome: res.outcome ? `${res.outcome}_full_access` : 'ok_full_access',
          error: res.error ?? null,
        });
        return textResult(res.payload);
      }

      const idempotencyKey = `${input.actionType}_${makeIdempotencyKey([
        ctx.sessionId ?? 'nosess',
        ctx.runId ?? 'norun',
        input.callId,
        targetResource ?? '',
        input.actionPayload,
      ])}`;

      const { item } = submitInboxItem(ctx.db, {
        kind: 'approval',
        title: input.inboxTitle,
        summary: `${policy.reason}\n${input.inboxSummary}`,
        actionType: input.actionType,
        actionPayload: input.actionPayload,
        riskLevel: policy.riskLevel,
        idempotencyKey,
      });
      ctx.onInboxCreated?.(item);
      appendAuditLog(ctx.db, {
        actor: 'agent',
        runId: ctx.runId,
        sessionId: ctx.sessionId,
        toolName: input.toolName,
        actionType: input.actionType,
        decision: 'confirm',
        idempotencyKey,
        targetResource,
        inputSummary: input.inputSummary ?? null,
        outcome: 'queued_to_inbox',
      });

      if (!ctx.waitForApproval) {
        return textResult({
          status: 'pending_approval',
          inboxItemId: item.id,
          ...(targetResource ? { target: targetResource } : {}),
          reason: policy.reason,
          message:
            '操作已提交至收件箱，等待主人在控制台点击「批准并执行」后才会真正执行。',
        });
      }

      const resolved = await ctx.waitForApproval(item, input.signal);
      const execJson = safeParseJsonObject(resolved.execution_result_json);

      if (resolved.status === 'executed') {
        const inner =
          execJson.result && typeof execJson.result === 'object'
            ? (execJson.result as Record<string, unknown>)
            : {};
        return textResult({
          status: 'ok',
          approvedViaInbox: true,
          inboxItemId: resolved.id,
          ...inner,
        });
      }

      if (resolved.status === 'rejected' || resolved.status === 'expired') {
        return textResult({
          status: resolved.status,
          inboxItemId: resolved.id,
          reason:
            typeof execJson.policyReason === 'string'
              ? execJson.policyReason
              : resolved.status === 'expired'
                ? '审批超时已过期，未执行该操作。'
                : '主人已拒绝该操作，未执行。',
        });
      }

      return textResult({
        status: 'execution_failed',
        inboxItemId: resolved.id,
        error:
          typeof execJson.error === 'string'
            ? execJson.error
            : '批准后执行失败',
      });
    }

    // 3. Allowed by policy.
    const res = await input.execute('agent');
    appendAuditLog(ctx.db, {
      actor: 'agent',
      runId: ctx.runId,
      sessionId: ctx.sessionId,
      toolName: input.toolName,
      actionType: input.actionType,
      decision: 'allow',
      idempotencyKey: input.callId,
      targetResource,
      inputSummary: input.inputSummary ?? null,
      outcome: res.outcome ?? 'ok',
      error: res.error ?? null,
    });
    return textResult(res.payload);
  }

  const workspaceListTool: AgentTool<any> = {
    name: 'workspace_list',
    label: '列出目录内容',
    description:
      '列出工作区或指定本机目录下的文件与子目录。工作区外目录需要主人批准后才会读取。',
    parameters: Type.Object({
      path: Type.Optional(
        Type.String({ description: '相对工作区的路径或绝对路径，默认为工作区根目录' }),
      ),
    }),
    execute: async (id: string, rawParams: unknown, signal?: AbortSignal) => {
      const params = (rawParams ?? {}) as { path?: string };
      const target = resolveWorkspacePath(ctx.workspaceDir, params?.path ?? '.');
      return executeWithPolicy({
        callId: id,
        signal,
        actionType: 'workspace_list',
        toolName: 'workspace_list',
        resource: target,
        inboxTitle: `申请列出目录: ${path.basename(target) || target}`,
        inboxSummary: `目标路径: ${target}`,
        actionPayload: { path: target },
        execute: async () => ({
          payload: listDirectory(target),
        }),
      });
    },
  };

  const workspaceReadTool: AgentTool<any> = {
    name: 'workspace_read',
    label: '读取文件',
    description:
      '读取工作区或指定路径的文本文件内容（最多 64 KB）。读取工作区外文件需主人批准；敏感系统路径永远禁止。',
    parameters: Type.Object({
      path: Type.String({ description: '相对工作区的路径或绝对路径' }),
    }),
    execute: async (id: string, rawParams: unknown, signal?: AbortSignal) => {
      const params = rawParams as { path: string };
      const target = resolveWorkspacePath(ctx.workspaceDir, params.path);
      return executeWithPolicy({
        callId: id,
        signal,
        actionType: 'workspace_read',
        toolName: 'workspace_read',
        resource: target,
        inboxTitle: `申请读取文件: ${path.basename(target)}`,
        inboxSummary: `目标路径: ${target}`,
        actionPayload: { path: target },
        execute: async () => ({
          payload: readTextFile(target),
        }),
      });
    },
  };

  const workspaceWriteTool: AgentTool<any> = {
    name: 'workspace_write',
    label: '写入工作区文件',
    description:
      '创建或更新文本/Markdown 文件并保存版本快照。写入 IDENTITY.md 或工作区外路径需主人批准后才会落盘。',
    parameters: Type.Object({
      path: Type.String({ description: '相对工作区的路径或绝对路径' }),
      content: Type.String({ description: '完整文件内容' }),
      reason: Type.Optional(Type.String({ description: '本次写入的原因或来源说明' })),
    }),
    execute: async (id: string, rawParams: unknown, signal?: AbortSignal) => {
      const params = rawParams as {
        path: string;
        content: string;
        reason?: string;
      };
      const target = resolveWorkspacePath(ctx.workspaceDir, params.path);
      return executeWithPolicy({
        callId: id,
        signal,
        actionType: 'workspace_write',
        toolName: 'workspace_write',
        resource: target,
        inboxTitle: `申请写入文件: ${path.basename(target)}`,
        inboxSummary: `目标路径: ${target}`,
        actionPayload: {
          path: target,
          content: params.content,
          reason: params.reason ?? undefined,
        },
        inputSummary: params.reason ?? `bytes=${params.content.length}`,
        execute: async (actor) => {
          const inside = isInsideDirectory(target, ctx.workspaceDir);
          const relPath = inside
            ? normalizeRelativePath(path.relative(ctx.workspaceDir, target))
            : '';
          if (relPath) {
            ctx.memoryService?.markInternalWrite(relPath);
          }
          const writeInfo = writeFileWithRevision(ctx.db, {
            targetPath: target,
            content: params.content,
            actor,
            reason: params.reason,
            sourceEventIds: ctx.currentRawEventId
              ? [ctx.currentRawEventId]
              : [],
          });
          if (relPath && relPath.toLowerCase().endsWith('.md')) {
            ctx.memoryService?.syncSingleFile(relPath, {
              sourceEventIds: ctx.currentRawEventId
                ? [ctx.currentRawEventId]
                : [],
            });
            void ctx.memoryService?.indexEmbeddingsForFile(relPath);
          }
          return {
            payload: { status: 'ok', path: target, ...writeInfo },
            outcome: 'ok',
          };
        },
      });
    },
  };

  const shellExecTool: AgentTool<any> = {
    name: 'shell_exec',
    label: '执行本机命令',
    description:
      '受控执行本机命令。只读白名单命令（如 git status/diff/log, ls, dir, pwd, whoami）直接执行；其他命令需主人审批后继续执行；高危破坏性命令永久禁止。',
    parameters: Type.Object({
      command: Type.String({ description: '待执行的单条命令' }),
      reason: Type.Optional(Type.String({ description: '执行目的' })),
    }),
    execute: async (id: string, rawParams: unknown, signal?: AbortSignal) => {
      const params = rawParams as { command: string; reason?: string };
      const command = params.command.trim();
      return executeWithPolicy({
        callId: id,
        signal,
        actionType: 'shell_exec',
        toolName: 'shell_exec',
        command,
        inboxTitle: '申请执行本机命令',
        inboxSummary: `命令: ${command}`,
        actionPayload: {
          command,
          cwd: ctx.workspaceDir,
          reason: params.reason ?? undefined,
        },
        inputSummary: params.reason ?? command,
        execute: async () => {
          const result = await runShellCommand(command, ctx.workspaceDir);
          return {
            payload: result,
            outcome: result.exitCode === 0 ? 'ok' : `exit_${result.exitCode}`,
            error: result.exitCode === 0 ? null : result.stderr,
          };
        },
      });
    },
  };

  const inboxSubmitTool: AgentTool<any> = {
    name: 'inbox_submit',
    label: '发送简报或提醒到收件箱',
    description:
      '向主人的统一收件箱提交一份简报（briefing）或需关注提醒（attention）。',
    parameters: Type.Object({
      kind: Type.Union([Type.Literal('briefing'), Type.Literal('attention')]),
      title: Type.String({ description: '标题' }),
      summary: Type.String({ description: '摘要正文' }),
    }),
    execute: async (_id: string, rawParams: unknown) => {
      const params = rawParams as {
        kind: 'briefing' | 'attention';
        title: string;
        summary: string;
      };
      const idempotencyKey = `notice_${makeIdempotencyKey([
        ctx.sessionId ?? 'nosess',
        params.kind,
        params.title,
        params.summary,
      ])}`;
      const { item, deduplicated } = submitInboxItem(ctx.db, {
        kind: params.kind,
        title: params.title,
        summary: params.summary,
        actionType: 'inbox_submit',
        actionPayload: {
          kind: params.kind,
          title: params.title,
          summary: params.summary,
        },
        riskLevel: 'low',
        idempotencyKey,
      });
      if (!deduplicated) {
        ctx.onInboxCreated?.(item);
      }
      appendAuditLog(ctx.db, {
        actor: 'agent',
        runId: ctx.runId,
        sessionId: ctx.sessionId,
        toolName: 'inbox_submit',
        actionType: 'inbox_submit',
        decision: 'allow',
        idempotencyKey,
        targetResource: item.id,
        outcome: deduplicated ? 'deduplicated' : 'ok',
      });
      return textResult({
        status: 'ok',
        inboxItemId: item.id,
        deduplicated,
      });
    },
  };

  const memorySearchTool: AgentTool<any> = {
    name: 'memory_search',
    label: '检索个人记忆与知识',
    description:
      '使用全文检索与向量混合检索查询工作区内的个人记忆、人物、项目、每日记录与知识文档，返回匹配片段及原始事件来源 (sourceEventIds)。',
    parameters: Type.Object({
      query: Type.String({ description: '搜索关键词或自然语言问题' }),
      kind: Type.Optional(
        Type.Union([
          Type.Literal('identity'),
          Type.Literal('fact'),
          Type.Literal('preference'),
          Type.Literal('person'),
          Type.Literal('project'),
          Type.Literal('daily'),
          Type.Literal('knowledge'),
        ]),
      ),
      limit: Type.Optional(Type.Number({ description: '最多返回条数，默认 6' })),
    }),
    execute: async (id: string, rawParams: unknown) => {
      const params = rawParams as {
        query: string;
        kind?: MemoryKind;
        limit?: number;
      };
      if (!ctx.memoryService) {
        return textResult({
          status: 'unavailable',
          reason: 'memory_service_not_initialized',
          hits: [],
        });
      }
      const result = await ctx.memoryService.searchMemory({
        query: params.query,
        kind: params.kind,
        limit: params.limit ?? 6,
      });
      appendAuditLog(ctx.db, {
        actor: 'agent',
        runId: ctx.runId,
        sessionId: ctx.sessionId,
        toolName: 'memory_search',
        actionType: 'memory_search',
        decision: 'allow',
        idempotencyKey: id,
        targetResource: params.query,
        inputSummary: `hits=${result.hits.length} mode=${result.searchMode}`,
        outcome: 'ok',
      });
      return textResult({
        status: 'ok',
        ...result,
      });
    },
  };

  const memoryWriteTool: AgentTool<any> = {
    name: 'memory_write',
    label: '沉淀个人记忆或知识',
    description:
      '将经过确认的个人事实、偏好、人物、项目、每日记录或研究知识写入 workspace/memory/、daily/ 或 knowledge/，自动关联当前对话原始事件来源并建立检索索引。若目标已被主人手工纠错 (owner_override)，需经主人批准。',
    parameters: Type.Object({
      path: Type.String({
        description:
          '目标 Markdown 文件相对路径，建议在 memory/、daily/ 或 knowledge/ 下，例如 memory/facts.md、memory/people/alice.md、daily/2026-12-06.md',
      }),
      content: Type.String({ description: '要写入或追加的 Markdown 内容' }),
      mode: Type.Optional(
        Type.Union([Type.Literal('append'), Type.Literal('replace')]),
      ),
      kind: Type.Optional(
        Type.Union([
          Type.Literal('fact'),
          Type.Literal('preference'),
          Type.Literal('person'),
          Type.Literal('project'),
          Type.Literal('daily'),
          Type.Literal('knowledge'),
        ]),
      ),
      reason: Type.Optional(Type.String({ description: '记录原因' })),
      validUntil: Type.Optional(
        Type.String({ description: '可选有效期 ISO 时间（如临时状态）' }),
      ),
    }),
    execute: async (id: string, rawParams: unknown, signal?: AbortSignal) => {
      const params = rawParams as {
        path: string;
        content: string;
        mode?: 'append' | 'replace';
        kind?: MemoryKind;
        reason?: string;
        validUntil?: string;
      };
      let relInput = normalizeRelativePath(params.path.trim());
      if (!relInput.endsWith('.md')) {
        relInput = `${relInput}.md`;
      }
      if (
        !relInput.includes('/') &&
        relInput.toLowerCase() !== 'identity.md'
      ) {
        relInput = `memory/${relInput}`;
      }
      const target = resolveWorkspacePath(ctx.workspaceDir, relInput);
      const sourceEventIds = ctx.currentRawEventId
        ? [ctx.currentRawEventId]
        : [];
      const mode = params.mode ?? 'append';

      const existed = fs.existsSync(target);
      const existingRaw = existed ? fs.readFileSync(target, 'utf8') : '';
      const parsed = existingRaw
        ? parseMemoryMarkdown(existingRaw, relInput)
        : {
            frontmatter: { kind: params.kind ?? inferMemoryKind(relInput) },
            body: '',
            hasFrontmatter: false,
          };

      const nextBody =
        mode === 'append' && parsed.body.trim().length > 0
          ? `${parsed.body.trimEnd()}\n\n${params.content.trim()}`
          : params.content.trim();
      const mergedSources = [
        ...new Set([...(parsed.frontmatter.sources ?? []), ...sourceEventIds]),
      ];
      const nextContent = serializeMemoryMarkdown(
        {
          id: parsed.frontmatter.id ?? `memdoc_${nanoid(8)}`,
          kind: params.kind ?? parsed.frontmatter.kind ?? inferMemoryKind(relInput),
          trust_level: parsed.frontmatter.trust_level ?? 'auto',
          sources: mergedSources,
          updated_at: new Date().toISOString(),
          valid_until: params.validUntil ?? parsed.frontmatter.valid_until,
        },
        nextBody,
      );

      // Map memory_write through workspace_write policy so IDENTITY.md, outside paths, and owner_override protection apply uniformly!
      return executeWithPolicy({
        callId: id,
        signal,
        actionType: 'workspace_write',
        toolName: 'memory_write',
        resource: target,
        inboxTitle: `申请修改记忆文件: ${path.basename(target)}`,
        inboxSummary: `目标路径: ${relInput}`,
        actionPayload: {
          path: target,
          content: nextContent,
          reason: params.reason ?? '智能体沉淀个人记忆',
          sourceEventIds: mergedSources,
        },
        inputSummary: params.reason ?? `${mode}:${relInput}`,
        execute: async (actor) => {
          ctx.memoryService?.markInternalWrite(relInput);
          const writeInfo = writeFileWithRevision(ctx.db, {
            targetPath: target,
            content: nextContent,
            actor,
            reason: params.reason ?? '自动沉淀个人记忆',
            sourceEventIds: mergedSources,
          });
          ctx.memoryService?.syncSingleFile(relInput, {
            sourceEventIds: mergedSources,
            kindOverride: params.kind,
            validUntil: params.validUntil,
          });
          void ctx.memoryService?.indexEmbeddingsForFile(relInput);
          ctx.onMemoryUpdated?.({
            path: relInput,
            action: writeInfo.action,
            sourceEventIds: mergedSources,
          });
          return {
            payload: {
              status: 'ok',
              path: relInput,
              sourceEventIds: mergedSources,
              ...writeInfo,
            },
            outcome: 'ok',
          };
        },
      });
    },
  };

  const taskSpawnTool: AgentTool<any> = {
    name: 'task_spawn',
    label: '创建持续或定时任务',
    description:
      '创建一个由后台调度器（带执行租约与简报推送）管理的长期研究或定期检查任务。',
    parameters: Type.Object({
      title: Type.String({ description: '任务名称' }),
      goal: Type.String({ description: '任务目标与执行说明' }),
      cronExpr: Type.Optional(
        Type.String({
          description: '可选 Cron 表达式（例如 "0 9 * * *" 表示每天早9点）；省略则为仅手动任务',
        }),
      ),
    }),
    execute: async (id: string, rawParams: unknown, signal?: AbortSignal) => {
      const params = rawParams as {
        title: string;
        goal: string;
        cronExpr?: string;
      };
      if (!ctx.taskScheduler) {
        return textResult({
          status: 'unavailable',
          reason: 'task_scheduler_not_initialized',
        });
      }
      return executeWithPolicy({
        callId: id,
        signal,
        actionType: 'task_spawn',
        toolName: 'task_spawn',
        resource: params.title,
        inboxTitle: `申请创建定时/持续任务: ${params.title}`,
        inboxSummary: `目标: ${params.goal}\n计划: ${params.cronExpr || '仅手动运行'}`,
        actionPayload: {
          title: params.title,
          goal: params.goal,
          cronExpr: params.cronExpr,
        },
        execute: async () => {
          const created = ctx.taskScheduler!.createTask({
            title: params.title,
            goal: params.goal,
            cronExpr: params.cronExpr,
          });
          return {
            payload: { status: 'ok', ...created },
            outcome: 'ok',
          };
        },
      });
    },
  };

  const wechatDraftReplyTool: AgentTool<any> = {
    name: 'wechat_draft_reply',
    label: '草拟微信外发消息',
    description:
      '为指定微信联系人草拟一条待发送消息并提交到收件箱审批。无论处于何种权限模式，对外发送微信都必须经主人明确批准后才会真正发出。',
    parameters: Type.Object({
      recipientName: Type.String({ description: '微信联系人或群聊显示名称' }),
      message: Type.String({ description: '拟发送的消息正文' }),
      reason: Type.Optional(Type.String({ description: '发送原因或依据' })),
    }),
    execute: async (id: string, rawParams: unknown, signal?: AbortSignal) => {
      const params = rawParams as {
        recipientName: string;
        message: string;
        reason?: string;
      };
      if (!ctx.wechatAdapter) {
        return textResult({
          status: 'unavailable',
          reason: 'wechat_adapter_not_initialized',
        });
      }
      return executeWithPolicy({
        callId: id,
        signal,
        actionType: 'external_send_wechat',
        toolName: 'wechat_draft_reply',
        resource: `wechat:${params.recipientName}`,
        inboxTitle: `申请发送微信消息给: ${params.recipientName}`,
        inboxSummary: `正文: ${params.message}`,
        actionPayload: {
          recipientName: params.recipientName,
          message: params.message,
          reason: params.reason ?? undefined,
        },
        inputSummary: `to=${params.recipientName}`,
        alwaysConfirm: true,
        execute: async () => {
          throw new Error('external_send_cannot_bypass_approval');
        },
      });
    },
  };

  const mcpTools = ctx.mcpManager
    ? createMcpAgentTools({
        db: ctx.db,
        dataDir: ctx.dataDir,
        workspaceDir: ctx.workspaceDir,
        mcpManager: ctx.mcpManager,
        sessionId: ctx.sessionId,
        runId: ctx.runId,
        getApprovalMode: ctx.getApprovalMode,
        onInboxCreated: ctx.onInboxCreated,
        waitForApproval: ctx.waitForApproval,
      })
    : [];

  return [
    workspaceListTool,
    workspaceReadTool,
    workspaceWriteTool,
    memorySearchTool,
    memoryWriteTool,
    taskSpawnTool,
    wechatDraftReplyTool,
    shellExecTool,
    inboxSubmitTool,
    ...mcpTools,
  ];
}
