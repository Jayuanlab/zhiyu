import type Database from 'better-sqlite3';

export const SCHEMA_VERSION = 2;

export const CORE_TABLES_SQL = `
CREATE TABLE IF NOT EXISTS schema_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS raw_events (
  id TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  external_id TEXT,
  payload_json TEXT NOT NULL,
  observed_at TEXT NOT NULL,
  freshness_ttl_sec INTEGER,
  provider_status TEXT NOT NULL DEFAULT 'ok',
  warning TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  channel TEXT NOT NULL DEFAULT 'console',
  title TEXT NOT NULL,
  mode TEXT NOT NULL DEFAULT 'chief',
  status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  role TEXT NOT NULL,
  content_json TEXT NOT NULL,
  raw_event_id TEXT REFERENCES raw_events(id),
  token_usage INTEGER,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  goal TEXT NOT NULL,
  owner_mode TEXT NOT NULL DEFAULT 'chief',
  status TEXT NOT NULL DEFAULT 'active',
  checkpoint_json TEXT,
  source_event_ids_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS task_runs (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  schedule_id TEXT,
  status TEXT NOT NULL,
  lease_owner TEXT,
  lease_expires_at TEXT,
  heartbeat_at TEXT,
  input_snapshot_json TEXT,
  result_summary TEXT,
  error_code TEXT,
  error_message TEXT,
  started_at TEXT NOT NULL,
  finished_at TEXT
);

CREATE TABLE IF NOT EXISTS schedules (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  cron_expr TEXT NOT NULL,
  timezone TEXT NOT NULL DEFAULT 'Local',
  enabled INTEGER NOT NULL DEFAULT 1,
  next_run_at TEXT,
  last_run_at TEXT,
  last_status TEXT,
  failure_streak INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS memory_index (
  id TEXT PRIMARY KEY,
  file_path TEXT NOT NULL,
  section_anchor TEXT,
  kind TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  summary TEXT NOT NULL,
  source_event_ids_json TEXT NOT NULL DEFAULT '[]',
  confidence REAL NOT NULL DEFAULT 0.8,
  trust_level TEXT NOT NULL DEFAULT 'auto',
  valid_until TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS memory_revisions (
  id TEXT PRIMARY KEY,
  file_path TEXT NOT NULL,
  memory_id TEXT,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  before_snapshot TEXT,
  after_snapshot TEXT,
  reason TEXT,
  source_event_ids_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS memory_vectors (
  memory_id TEXT PRIMARY KEY,
  dimensions INTEGER NOT NULL,
  embedding_blob BLOB NOT NULL,
  model_id TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS inbox_items (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  action_type TEXT NOT NULL,
  action_payload_json TEXT NOT NULL,
  risk_level TEXT NOT NULL,
  idempotency_key TEXT UNIQUE NOT NULL,
  expires_at TEXT,
  resolved_by TEXT,
  resolved_at TEXT,
  execution_result_json TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS policy_rules (
  id TEXT PRIMARY KEY,
  scope TEXT NOT NULL DEFAULT 'global',
  effect TEXT NOT NULL,
  action_pattern TEXT NOT NULL,
  resource_pattern TEXT NOT NULL,
  condition_json TEXT,
  priority INTEGER NOT NULL DEFAULT 100,
  reason TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS audit_logs (
  id TEXT PRIMARY KEY,
  actor TEXT NOT NULL,
  run_id TEXT,
  session_id TEXT,
  tool_name TEXT NOT NULL,
  action_type TEXT NOT NULL,
  decision TEXT NOT NULL,
  idempotency_key TEXT,
  target_resource TEXT,
  input_summary TEXT,
  outcome TEXT NOT NULL,
  error TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS model_profiles (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  purpose TEXT NOT NULL DEFAULT 'main',
  protocol TEXT NOT NULL,
  base_url TEXT NOT NULL,
  api_key_encrypted TEXT NOT NULL,
  model_id TEXT NOT NULL,
  is_active INTEGER NOT NULL DEFAULT 0,
  revision INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_raw_events_source_observed ON raw_events(source, observed_at);
CREATE INDEX IF NOT EXISTS idx_messages_session_created ON messages(session_id, created_at);
CREATE INDEX IF NOT EXISTS idx_inbox_status_created ON inbox_items(status, created_at);
CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_logs(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_policy_enabled_priority ON policy_rules(enabled, priority);
CREATE INDEX IF NOT EXISTS idx_revisions_created ON memory_revisions(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_memory_index_file ON memory_index(file_path);
CREATE UNIQUE INDEX IF NOT EXISTS idx_memory_index_file_anchor ON memory_index(file_path, section_anchor);
`;

const DEFAULT_POLICY_RULES = [
  {
    id: 'default-confirm-identity-write',
    scope: 'tool',
    effect: 'confirm',
    action_pattern: 'workspace_write',
    resource_pattern: '*/IDENTITY.md',
    priority: 10,
    reason: '修改主人画像与核心规则 (IDENTITY.md) 必须进入收件箱审批',
  },
  {
    id: 'default-confirm-external-send',
    scope: 'channel',
    effect: 'confirm',
    action_pattern: 'external_send*',
    resource_pattern: '*',
    priority: 10,
    reason: '对外发送消息必须经过收件箱确认',
  },
];

export function initializeSchema(db: Database.Database): { ftsEnabled: boolean } {
  db.exec(CORE_TABLES_SQL);

  const prevMeta = db
    .prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'")
    .get() as { value: string } | undefined;
  const prevVersion = prevMeta ? Number(prevMeta.value) : 0;

  let ftsEnabled = false;
  try {
    if (prevVersion > 0 && prevVersion < 2) {
      db.exec('DROP TABLE IF EXISTS memory_fts;');
    }
    db.exec(`
      CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(
        memory_id UNINDEXED,
        file_path,
        summary,
        content,
        cjk_tokens
      );
    `);
    ftsEnabled = true;
  } catch {
    ftsEnabled = false;
  }

  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO schema_meta (key, value, updated_at)
     VALUES ('schema_version', ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  ).run(String(SCHEMA_VERSION), now);

  const policyCount = db
    .prepare('SELECT COUNT(*) AS count FROM policy_rules')
    .get() as { count: number };
  if (policyCount.count === 0) {
    const insert = db.prepare(
      `INSERT INTO policy_rules (id, scope, effect, action_pattern, resource_pattern, condition_json, priority, reason, enabled, created_at)
       VALUES (?, ?, ?, ?, ?, NULL, ?, ?, 1, ?)`,
    );
    for (const rule of DEFAULT_POLICY_RULES) {
      insert.run(
        rule.id,
        rule.scope,
        rule.effect,
        rule.action_pattern,
        rule.resource_pattern,
        rule.priority,
        rule.reason,
        now,
      );
    }
  }

  return { ftsEnabled };
}
