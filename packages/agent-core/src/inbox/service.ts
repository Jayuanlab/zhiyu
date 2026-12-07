import { nanoid } from 'nanoid';
import {
  appendAuditLog,
  appendRawEvent,
  type ZhiyuDatabase,
} from '../db/client';
import { evaluatePolicy, type RiskLevel } from '../policy/engine';

export type InboxKind = 'approval' | 'briefing' | 'attention';
export type InboxStatus =
  | 'pending'
  | 'approved'
  | 'rejected'
  | 'expired'
  | 'executed'
  | 'failed';

export interface InboxItemRow {
  id: string;
  kind: InboxKind;
  status: InboxStatus;
  title: string;
  summary: string;
  action_type: string;
  action_payload_json: string;
  risk_level: RiskLevel;
  idempotency_key: string;
  expires_at: string | null;
  resolved_by: string | null;
  resolved_at: string | null;
  execution_result_json: string | null;
  created_at: string;
}

export interface SubmitInboxInput {
  kind: InboxKind;
  title: string;
  summary: string;
  actionType: string;
  actionPayload: Record<string, unknown>;
  riskLevel: RiskLevel;
  idempotencyKey: string;
  expiresInMs?: number;
}

export class InboxError extends Error {
  readonly code:
    | 'inbox_item_not_found'
    | 'inbox_item_not_pending'
    | 'inbox_item_expired'
    | 'policy_denied_on_revalidation';

  constructor(code: InboxError['code'], message: string) {
    super(message);
    this.name = 'InboxError';
    this.code = code;
  }
}

export function submitInboxItem(
  db: ZhiyuDatabase,
  input: SubmitInboxInput,
): { item: InboxItemRow; deduplicated: boolean } {
  const existing = db
    .prepare('SELECT * FROM inbox_items WHERE idempotency_key = ?')
    .get(input.idempotencyKey) as InboxItemRow | undefined;
  if (existing) {
    return { item: existing, deduplicated: true };
  }

  const id = `inb_${nanoid(12)}`;
  const now = new Date();
  const expiresAt =
    input.kind === 'approval'
      ? new Date(
          now.getTime() + (input.expiresInMs ?? 24 * 60 * 60 * 1000),
        ).toISOString()
      : null;

  db.prepare(
    `INSERT INTO inbox_items (
      id, kind, status, title, summary, action_type, action_payload_json,
      risk_level, idempotency_key, expires_at, resolved_by, resolved_at,
      execution_result_json, created_at
    ) VALUES (?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?)`,
  ).run(
    id,
    input.kind,
    input.title,
    input.summary,
    input.actionType,
    JSON.stringify(input.actionPayload ?? {}),
    input.riskLevel,
    input.idempotencyKey,
    expiresAt,
    now.toISOString(),
  );

  const created = db
    .prepare('SELECT * FROM inbox_items WHERE id = ?')
    .get(id) as InboxItemRow;
  return { item: created, deduplicated: false };
}

export function listInboxItems(
  db: ZhiyuDatabase,
  filters?: { status?: string; kind?: string; limit?: number },
): InboxItemRow[] {
  const clauses: string[] = [];
  const params: unknown[] = [];
  if (filters?.status && filters.status !== 'all') {
    clauses.push('status = ?');
    params.push(filters.status);
  }
  if (filters?.kind && filters.kind !== 'all') {
    clauses.push('kind = ?');
    params.push(filters.kind);
  }
  const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  const limit = Math.max(1, Math.min(200, Math.floor(filters?.limit ?? 100)));
  return db
    .prepare(`SELECT * FROM inbox_items ${where} ORDER BY created_at DESC LIMIT ?`)
    .all(...params, limit) as InboxItemRow[];
}

export function getInboxItem(
  db: ZhiyuDatabase,
  id: string,
): InboxItemRow | undefined {
  return db
    .prepare('SELECT * FROM inbox_items WHERE id = ?')
    .get(id) as InboxItemRow | undefined;
}

export function countPendingInboxItems(db: ZhiyuDatabase): number {
  const row = db
    .prepare("SELECT COUNT(*) AS count FROM inbox_items WHERE status = 'pending'")
    .get() as { count: number };
  return row.count;
}

export async function resolveInboxItem(
  db: ZhiyuDatabase,
  input: {
    id: string;
    resolution: 'approve' | 'reject';
    note?: string;
    workspaceDir: string;
    dataDir: string;
    executor?: (item: InboxItemRow) => Promise<unknown> | unknown;
  },
): Promise<InboxItemRow> {
  const item = getInboxItem(db, input.id);
  if (!item) {
    throw new InboxError('inbox_item_not_found', `未找到收件箱条目 ${input.id}`);
  }
  if (item.status !== 'pending') {
    throw new InboxError(
      'inbox_item_not_pending',
      `该条目当前状态为 ${item.status}，不可重复处理`,
    );
  }

  const nowIso = new Date().toISOString();
  if (item.expires_at && new Date(item.expires_at).getTime() < Date.now()) {
    db.prepare(
      `UPDATE inbox_items
       SET status = 'expired', resolved_by = 'system', resolved_at = ?,
           execution_result_json = ?
       WHERE id = ? AND status = 'pending'`,
    ).run(
      nowIso,
      JSON.stringify({ reason: 'expired_before_resolution', note: input.note ?? null }),
      item.id,
    );
    appendAuditLog(db, {
      actor: 'owner',
      toolName: item.action_type,
      actionType: item.action_type,
      decision: 'deny',
      idempotencyKey: item.idempotency_key,
      targetResource: extractTargetResource(item),
      outcome: 'expired',
      error: 'Approval item expired before resolution',
    });
    return getInboxItem(db, item.id)!;
  }

  if (input.resolution === 'reject') {
    const resultJson = JSON.stringify({
      rejected: true,
      note: input.note ?? null,
    });
    const update = db
      .prepare(
        `UPDATE inbox_items
         SET status = 'rejected', resolved_by = 'owner', resolved_at = ?,
             execution_result_json = ?
         WHERE id = ? AND status = 'pending'`,
      )
      .run(nowIso, resultJson, item.id);
    if (update.changes === 0) {
      throw new InboxError('inbox_item_not_pending', '条目状态已被并发修改');
    }
    appendRawEvent(db, {
      source: 'inbox_feedback',
      externalId: item.id,
      payload: {
        resolution: 'reject',
        actionType: item.action_type,
        note: input.note ?? null,
      },
    });
    appendAuditLog(db, {
      actor: 'owner',
      toolName: item.action_type,
      actionType: item.action_type,
      decision: 'deny',
      idempotencyKey: item.idempotency_key,
      targetResource: extractTargetResource(item),
      inputSummary: input.note ?? item.summary,
      outcome: 'rejected_by_owner',
    });
    return getInboxItem(db, item.id)!;
  }

  // Approval path: re-validate policy before execution!
  const payload = safeParsePayload(item.action_payload_json);
  const resource =
    typeof payload.path === 'string'
      ? payload.path
      : typeof payload.resource === 'string'
        ? payload.resource
        : undefined;
  const command =
    typeof payload.command === 'string' ? payload.command : undefined;

  if (item.kind === 'approval') {
    const recheck = evaluatePolicy(db, {
      actionType: item.action_type,
      toolName: item.action_type,
      resource,
      command,
      workspaceDir: input.workspaceDir,
      dataDir: input.dataDir,
    });
    if (recheck.decision === 'deny') {
      db.prepare(
        `UPDATE inbox_items
         SET status = 'rejected', resolved_by = 'policy_revalidation', resolved_at = ?,
             execution_result_json = ?
         WHERE id = ? AND status = 'pending'`,
      ).run(
        nowIso,
        JSON.stringify({
          blocked: true,
          reason: 'policy_denied_on_revalidation',
          policyReason: recheck.reason,
          matchedRuleId: recheck.matchedRuleId,
        }),
        item.id,
      );
      appendAuditLog(db, {
        actor: 'policy_revalidation',
        toolName: item.action_type,
        actionType: item.action_type,
        decision: 'deny',
        idempotencyKey: item.idempotency_key,
        targetResource: resource ?? command ?? null,
        outcome: 'blocked_on_revalidation',
        error: recheck.reason,
      });
      throw new InboxError(
        'policy_denied_on_revalidation',
        `批准后重验被安全规则阻断: ${recheck.reason}`,
      );
    }
  }

  // Atomically claim the pending item so concurrent requests cannot execute twice.
  const claim = db
    .prepare(
      `UPDATE inbox_items
       SET status = 'approved', resolved_by = 'owner', resolved_at = ?
       WHERE id = ? AND status = 'pending'`,
    )
    .run(nowIso, item.id);
  if (claim.changes === 0) {
    throw new InboxError('inbox_item_not_pending', '该条目已被其他请求处理');
  }

  try {
    const executionResult = input.executor
      ? await input.executor(item)
      : { acknowledged: true, note: input.note ?? null };

    db.prepare(
      `UPDATE inbox_items SET status = 'executed', execution_result_json = ? WHERE id = ?`,
    ).run(
      JSON.stringify({ ok: true, note: input.note ?? null, result: executionResult }),
      item.id,
    );
    appendRawEvent(db, {
      source: 'inbox_resolution',
      externalId: item.id,
      payload: {
        resolution: 'approve',
        actionType: item.action_type,
        note: input.note ?? null,
      },
    });
    appendAuditLog(db, {
      actor: 'owner',
      toolName: item.action_type,
      actionType: item.action_type,
      decision: 'allow',
      idempotencyKey: item.idempotency_key,
      targetResource: resource ?? command ?? null,
      inputSummary: input.note ?? item.summary,
      outcome: 'executed_after_approval',
    });
  } catch (error) {
    const errMsg = error instanceof Error ? error.message : String(error);
    db.prepare(
      `UPDATE inbox_items SET status = 'failed', execution_result_json = ? WHERE id = ?`,
    ).run(
      JSON.stringify({ ok: false, error: errMsg, note: input.note ?? null }),
      item.id,
    );
    appendAuditLog(db, {
      actor: 'owner',
      toolName: item.action_type,
      actionType: item.action_type,
      decision: 'allow',
      idempotencyKey: item.idempotency_key,
      targetResource: resource ?? command ?? null,
      outcome: 'execution_failed',
      error: errMsg,
    });
  }

  return getInboxItem(db, item.id)!;
}

function safeParsePayload(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function extractTargetResource(item: InboxItemRow): string | null {
  const payload = safeParsePayload(item.action_payload_json);
  if (typeof payload.path === 'string') return payload.path;
  if (typeof payload.command === 'string') return payload.command;
  if (typeof payload.resource === 'string') return payload.resource;
  return null;
}
