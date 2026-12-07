import Database from 'better-sqlite3';
import { nanoid } from 'nanoid';
import * as sqliteVec from 'sqlite-vec';
import { initializeSchema } from './schema';

export type ZhiyuDatabase = Database.Database;

export interface OpenedDatabase {
  db: ZhiyuDatabase;
  ftsEnabled: boolean;
  vecEnabled: boolean;
}

export function openZhiyuDatabase(dbPath: string): OpenedDatabase {
  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');

  let vecEnabled = false;
  try {
    sqliteVec.load(db);
    vecEnabled = true;
  } catch {
    vecEnabled = false;
  }

  const { ftsEnabled } = initializeSchema(db);
  return { db, ftsEnabled, vecEnabled };
}

export interface AppendRawEventInput {
  source: string;
  externalId?: string | null;
  payload: unknown;
  observedAt?: string;
  freshnessTtlSec?: number | null;
  providerStatus?: string;
  warning?: string | null;
}

export function appendRawEvent(
  db: ZhiyuDatabase,
  input: AppendRawEventInput,
): string {
  const id = `evt_${nanoid(12)}`;
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO raw_events (id, source, external_id, payload_json, observed_at, freshness_ttl_sec, provider_status, warning, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.source,
    input.externalId ?? null,
    JSON.stringify(input.payload ?? {}),
    input.observedAt ?? now,
    input.freshnessTtlSec ?? null,
    input.providerStatus ?? 'ok',
    input.warning ?? null,
    now,
  );
  return id;
}

export interface AppendAuditLogInput {
  actor: string;
  runId?: string | null;
  sessionId?: string | null;
  toolName: string;
  actionType: string;
  decision: 'allow' | 'confirm' | 'deny';
  idempotencyKey?: string | null;
  targetResource?: string | null;
  inputSummary?: string | null;
  outcome: string;
  error?: string | null;
}

export function appendAuditLog(
  db: ZhiyuDatabase,
  input: AppendAuditLogInput,
): string {
  const id = `aud_${nanoid(12)}`;
  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO audit_logs (id, actor, run_id, session_id, tool_name, action_type, decision, idempotency_key, target_resource, input_summary, outcome, error, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.actor,
    input.runId ?? null,
    input.sessionId ?? null,
    input.toolName,
    input.actionType,
    input.decision,
    input.idempotencyKey ?? null,
    input.targetResource ?? null,
    input.inputSummary ?? null,
    input.outcome,
    input.error ?? null,
    now,
  );
  return id;
}

export interface AuditLogRow {
  id: string;
  actor: string;
  run_id: string | null;
  session_id: string | null;
  tool_name: string;
  action_type: string;
  decision: 'allow' | 'confirm' | 'deny';
  idempotency_key: string | null;
  target_resource: string | null;
  input_summary: string | null;
  outcome: string;
  error: string | null;
  created_at: string;
}

export interface RawEventRow {
  id: string;
  source: string;
  external_id: string | null;
  payload_json: string;
  observed_at: string;
  freshness_ttl_sec: number | null;
  provider_status: string;
  warning: string | null;
  created_at: string;
}

export function getRawEventsByIds(
  db: ZhiyuDatabase,
  ids: string[],
): RawEventRow[] {
  const uniqueIds = [...new Set(ids.map((id) => id.trim()).filter(Boolean))];
  if (uniqueIds.length === 0) return [];
  const placeholders = uniqueIds.map(() => '?').join(',');
  return db
    .prepare(
      `SELECT * FROM raw_events WHERE id IN (${placeholders}) ORDER BY observed_at DESC`,
    )
    .all(...uniqueIds) as RawEventRow[];
}

export function listAuditLogs(db: ZhiyuDatabase, limit = 50): AuditLogRow[] {
  const safeLimit = Math.max(1, Math.min(200, Math.floor(limit)));
  return db
    .prepare('SELECT * FROM audit_logs ORDER BY created_at DESC LIMIT ?')
    .all(safeLimit) as AuditLogRow[];
}
