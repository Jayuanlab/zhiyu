export interface HealthStatus {
  ok: boolean;
  startedAt: string;
  uptimeSec: number;
  heartbeatAt: string;
  activeRuns: number;
  activeSessionIds: string[];
  pendingInboxCount: number;
  modelConfigured: boolean;
  activeModel: {
    id: string;
    name: string;
    protocol: string;
    modelId: string;
    baseUrl: string;
    source: string;
  } | null;
  dataDir: string;
  workspaceDir: string;
  dbPath: string;
  memoryStats?: {
    indexedFiles: number;
    indexedChunks: number;
    ftsEnabled: boolean;
    vecEnabled: boolean;
    embeddingConfigured: boolean;
    searchMode: 'hybrid' | 'fts_only';
  };
  schedulerStats?: {
    running: boolean;
    totalTasks: number;
    activeSchedules: number;
    runningRuns: number;
    leaseOwner: string;
  };
  mcpStats?: {
    totalServers: number;
    connectedServers: number;
    degradedServers: number;
    totalTools: number;
  };
  wechatServiceUrl?: string;
  warnings: string[];
}

export interface SessionInfo {
  id: string;
  channel: string;
  title: string;
  mode: string;
  status: string;
  created_at: string;
  updated_at: string;
}

export interface ToolCallTrace {
  id: string;
  name: string;
  input: unknown;
  output?: string;
  isError?: boolean;
}

export interface ChatMessageItem {
  id: string;
  sessionId: string;
  role: 'user' | 'assistant' | 'system';
  text: string;
  reasoning?: string;
  toolCalls?: ToolCallTrace[];
  createdAt: string;
}

export interface InboxItem {
  id: string;
  kind: 'approval' | 'briefing' | 'attention';
  status:
    | 'pending'
    | 'approved'
    | 'rejected'
    | 'expired'
    | 'executed'
    | 'failed';
  title: string;
  summary: string;
  action_type: string;
  action_payload_json: string;
  risk_level: 'low' | 'medium' | 'high' | 'critical';
  idempotency_key: string;
  expires_at: string | null;
  resolved_by: string | null;
  resolved_at: string | null;
  execution_result_json: string | null;
  created_at: string;
}

export interface ModelProfile {
  id: string;
  name: string;
  purpose: 'main' | 'fast' | 'embedding';
  protocol: 'openai-completions' | 'openai-responses' | 'anthropic-messages';
  baseUrl: string;
  apiKeyMasked: string;
  modelId: string;
  isActive: boolean;
  revision: number;
  updatedAt: string;
}

export interface PolicyRule {
  id: string;
  scope: string;
  effect: 'deny' | 'confirm' | 'allow';
  action_pattern: string;
  resource_pattern: string;
  priority: number;
  reason: string;
  enabled: number;
  created_at: string;
}

export interface ImmutableRuleInfo {
  id: string;
  category: string;
  description: string;
}

export interface AuditLogItem {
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

export interface WorkspaceFileEntry {
  relativePath: string;
  fullPath: string;
  sizeBytes: number;
  updatedAt: string;
}

export interface MemoryRevisionItem {
  id: string;
  file_path: string;
  actor: string;
  action: string;
  before_snapshot: string | null;
  after_snapshot: string | null;
  reason: string | null;
  created_at: string;
}

export type MemoryKind =
  | 'identity'
  | 'fact'
  | 'preference'
  | 'person'
  | 'project'
  | 'daily'
  | 'knowledge'
  | 'artifact';

export type MemoryTrustLevel = 'auto' | 'verified' | 'owner_override';

export interface MemoryItemSummary {
  relativePath: string;
  kind: MemoryKind;
  trustLevel: MemoryTrustLevel;
  sourceEventIds: string[];
  chunkCount: number;
  summary: string;
  updatedAt: string;
  sizeBytes: number;
}

export interface MemorySearchHit {
  memoryId: string;
  filePath: string;
  sectionAnchor: string;
  kind: MemoryKind;
  trustLevel: MemoryTrustLevel;
  summary: string;
  snippet: string;
  sourceEventIds: string[];
  score: number;
  updatedAt: string;
  validUntil: string | null;
}

export interface MemorySearchResponse {
  query: string;
  searchMode: 'hybrid' | 'fts_only';
  warning: string | null;
  hits: MemorySearchHit[];
}

export interface RawEventItem {
  id: string;
  source: string;
  external_id: string | null;
  payload_json: string;
  observed_at: string;
  provider_status: string;
  warning: string | null;
}

export interface TaskScheduleInfo {
  id: string;
  task_id: string;
  cron_expr: string;
  timezone: string;
  enabled: number;
  next_run_at: string | null;
  last_run_at: string | null;
  last_status: string | null;
  failure_streak: number;
}

export interface TaskRunInfo {
  id: string;
  task_id: string;
  schedule_id: string | null;
  status: string;
  lease_owner: string | null;
  lease_expires_at: string | null;
  heartbeat_at: string | null;
  input_snapshot_json: string | null;
  result_summary: string | null;
  error_code: string | null;
  error_message: string | null;
  started_at: string;
  finished_at: string | null;
}

export interface TaskItem {
  id: string;
  title: string;
  goal: string;
  owner_mode: string;
  status: string;
  checkpoint_json: string | null;
  source_event_ids_json: string;
  created_at: string;
  updated_at: string;
  schedule: TaskScheduleInfo | null;
  latestRun: TaskRunInfo | null;
}

export interface McpServerInfo {
  name: string;
  transport: 'stdio' | 'http' | 'sse';
  command?: string;
  args?: string[];
  url?: string;
  enabled: boolean;
  status: 'connected' | 'degraded' | 'disconnected';
  tools: Array<{
    serverName: string;
    toolName: string;
    description: string;
  }>;
  lastError: string | null;
  lastCheckedAt: string | null;
}

export interface WechatStatusInfo {
  available: boolean;
  status: 'online' | 'offline' | 'degraded';
  serviceUrl: string;
  warning: string | null;
  recentEventCount: number;
  details?: Record<string, unknown>;
}

export type ApprovalMode = 'ask' | 'full_access';

export type StreamEvent =
  | { type: 'session'; sessionId: string; title: string }
  | { type: 'text'; content: string }
  | { type: 'reasoning'; content: string }
  | { type: 'tool_use'; id: string; name: string; input: unknown }
  | { type: 'tool_result'; toolUseId: string; output: string; isError?: boolean }
  | { type: 'inbox_created'; item: InboxItem }
  | { type: 'approval_required'; item: InboxItem }
  | { type: 'approval_resolved'; item: InboxItem }
  | {
      type: 'memory_updated';
      path: string;
      action: 'create' | 'update';
      sourceEventIds: string[];
    }
  | { type: 'error'; message: string; code?: string }
  | { type: 'done' };

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(init?.headers ?? {}),
    },
  });
  const data = (await res.json().catch(() => ({}))) as T & {
    error?: string;
    message?: string;
  };
  if (!res.ok) {
    throw new Error(data.message || data.error || `HTTP ${res.status}`);
  }
  return data;
}

export const api = {
  getHealth: () => requestJson<HealthStatus>('/api/health'),
  listSessions: () => requestJson<{ sessions: SessionInfo[] }>('/api/sessions'),
  createSession: (title?: string) =>
    requestJson<{ session: SessionInfo }>('/api/sessions', {
      method: 'POST',
      body: JSON.stringify({ title }),
    }),
  getSessionMessages: (sessionId: string) =>
    requestJson<{ session: SessionInfo; messages: ChatMessageItem[] }>(
      `/api/sessions/${encodeURIComponent(sessionId)}/messages`,
    ),
  deleteSession: (sessionId: string) =>
    requestJson<{ ok: boolean }>(
      `/api/sessions/${encodeURIComponent(sessionId)}`,
      { method: 'DELETE' },
    ),
  abortChat: (sessionId: string) =>
    requestJson<{ ok: boolean; aborted: boolean }>('/api/chat/abort', {
      method: 'POST',
      body: JSON.stringify({ sessionId }),
    }),
  setSessionApprovalMode: (sessionId: string, approvalMode: ApprovalMode) =>
    requestJson<{ ok: boolean; approvalMode: ApprovalMode }>(
      `/api/sessions/${encodeURIComponent(sessionId)}/approval-mode`,
      {
        method: 'POST',
        body: JSON.stringify({ approvalMode }),
      },
    ),
  listInbox: (status = 'all') =>
    requestJson<{ items: InboxItem[] }>(
      `/api/inbox?status=${encodeURIComponent(status)}`,
    ),
  approveInbox: (
    id: string,
    note?: string,
    switchSessionToFullAccess?: boolean,
  ) =>
    requestJson<{ item: InboxItem }>(
      `/api/inbox/${encodeURIComponent(id)}/approve`,
      {
        method: 'POST',
        body: JSON.stringify({ note, switchSessionToFullAccess }),
      },
    ),
  rejectInbox: (id: string, note?: string) =>
    requestJson<{ item: InboxItem }>(
      `/api/inbox/${encodeURIComponent(id)}/reject`,
      { method: 'POST', body: JSON.stringify({ note }) },
    ),
  listWorkspaceFiles: () =>
    requestJson<{ workspaceDir: string; files: WorkspaceFileEntry[] }>(
      '/api/workspace/files',
    ),
  readWorkspaceFile: (path: string) =>
    requestJson<{ relativePath: string; content: string; truncated: boolean }>(
      `/api/workspace/file?path=${encodeURIComponent(path)}`,
    ),
  listRevisions: (limit = 50) =>
    requestJson<{ revisions: MemoryRevisionItem[] }>(
      `/api/workspace/revisions?limit=${limit}`,
    ),
  saveWorkspaceFile: (input: {
    path: string;
    content: string;
    reason?: string;
  }) =>
    requestJson<{
      relativePath: string;
      trustLevel: MemoryTrustLevel;
      rawEventId: string;
      revisionId: string;
    }>('/api/workspace/file', {
      method: 'PUT',
      body: JSON.stringify(input),
    }),
  rollbackRevision: (revisionId: string) =>
    requestJson<{
      revisionId: string;
      filePath: string;
      restoredAction: string;
    }>(
      `/api/workspace/revisions/${encodeURIComponent(revisionId)}/rollback`,
      { method: 'POST', body: JSON.stringify({}) },
    ),
  searchMemory: (input: { q: string; kind?: string; limit?: number }) => {
    const params = new URLSearchParams();
    params.set('q', input.q);
    if (input.kind && input.kind !== 'all') params.set('kind', input.kind);
    if (input.limit) params.set('limit', String(input.limit));
    return requestJson<MemorySearchResponse>(
      `/api/memory/search?${params.toString()}`,
    );
  },
  listMemoryItems: (kind?: string) =>
    requestJson<{
      stats: NonNullable<HealthStatus['memoryStats']>;
      items: MemoryItemSummary[];
    }>(
      `/api/memory/items${
        kind && kind !== 'all' ? `?kind=${encodeURIComponent(kind)}` : ''
      }`,
    ),
  reindexMemory: () =>
    requestJson<{
      indexedFiles: number;
      indexedChunks: number;
      updatedFiles: string[];
      removedFiles: string[];
      stats: NonNullable<HealthStatus['memoryStats']>;
    }>('/api/memory/reindex', { method: 'POST', body: JSON.stringify({}) }),
  getRawEvents: (ids: string[]) =>
    requestJson<{ events: RawEventItem[] }>(
      `/api/raw-events?ids=${encodeURIComponent(ids.join(','))}`,
    ),
  listAudit: (limit = 50) =>
    requestJson<{ logs: AuditLogItem[] }>(`/api/audit?limit=${limit}`),
  listModels: () =>
    requestJson<{
      models: ModelProfile[];
      effective: HealthStatus['activeModel'];
    }>('/api/settings/models'),
  upsertModel: (input: {
    id?: string;
    name: string;
    purpose?: 'main' | 'fast' | 'embedding';
    protocol: 'openai-completions' | 'openai-responses' | 'anthropic-messages';
    baseUrl: string;
    apiKey?: string;
    modelId: string;
    isActive?: boolean;
  }) =>
    requestJson<{ model: ModelProfile }>('/api/settings/models', {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  activateModel: (id: string) =>
    requestJson<{ model: ModelProfile }>(
      `/api/settings/models/${encodeURIComponent(id)}/activate`,
      { method: 'POST' },
    ),
  deleteModel: (id: string) =>
    requestJson<{ ok: boolean }>(
      `/api/settings/models/${encodeURIComponent(id)}`,
      { method: 'DELETE' },
    ),
  testModel: (input: {
    id?: string;
    protocol?: 'openai-completions' | 'openai-responses' | 'anthropic-messages';
    baseUrl?: string;
    apiKey?: string;
    modelId?: string;
  }) =>
    requestJson<{
      ok: boolean;
      latencyMs: number;
      replyPreview?: string;
      error?: string;
    }>('/api/settings/models/test', {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  getPolicies: () =>
    requestJson<{
      immutableDenyRules: ImmutableRuleInfo[];
      rules: PolicyRule[];
    }>('/api/settings/policies'),
  addPolicyRule: (input: {
    effect: 'deny' | 'confirm' | 'allow';
    actionPattern: string;
    resourcePattern: string;
    priority?: number;
    reason: string;
  }) =>
    requestJson<{ rule: PolicyRule }>('/api/settings/policies', {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  deletePolicyRule: (id: string) =>
    requestJson<{ ok: boolean }>(
      `/api/settings/policies/${encodeURIComponent(id)}`,
      { method: 'DELETE' },
    ),
  listTasks: () =>
    requestJson<{
      stats: NonNullable<HealthStatus['schedulerStats']>;
      tasks: TaskItem[];
    }>('/api/tasks'),
  createTask: (input: {
    title: string;
    goal: string;
    cronExpr?: string;
    enabled?: boolean;
  }) =>
    requestJson<{ task: TaskItem; schedule: TaskScheduleInfo | null }>(
      '/api/tasks',
      {
        method: 'POST',
        body: JSON.stringify(input),
      },
    ),
  runTaskNow: (id: string) =>
    requestJson<{ run: TaskRunInfo }>(
      `/api/tasks/${encodeURIComponent(id)}/run`,
      { method: 'POST', body: '{}' },
    ),
  pauseTask: (id: string) =>
    requestJson<{ ok: boolean }>(
      `/api/tasks/${encodeURIComponent(id)}/pause`,
      { method: 'POST', body: '{}' },
    ),
  resumeTask: (id: string) =>
    requestJson<{ ok: boolean }>(
      `/api/tasks/${encodeURIComponent(id)}/resume`,
      { method: 'POST', body: '{}' },
    ),
  deleteTask: (id: string) =>
    requestJson<{ ok: boolean }>(`/api/tasks/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),
  listTaskRuns: (id: string) =>
    requestJson<{ runs: TaskRunInfo[] }>(
      `/api/tasks/${encodeURIComponent(id)}/runs`,
    ),
  listMcpServers: () =>
    requestJson<{
      stats: NonNullable<HealthStatus['mcpStats']>;
      servers: McpServerInfo[];
    }>('/api/mcp/servers'),
  upsertMcpServer: (
    input:
      | {
          name: string;
          transport: 'stdio';
          command: string;
          args?: string[];
          enabled?: boolean;
        }
      | {
          name: string;
          transport: 'http' | 'sse';
          url: string;
          enabled?: boolean;
        },
  ) =>
    requestJson<{ server: McpServerInfo }>('/api/mcp/servers', {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  refreshMcpServer: (name: string) =>
    requestJson<{ server: McpServerInfo }>(
      `/api/mcp/servers/${encodeURIComponent(name)}/refresh`,
      { method: 'POST', body: '{}' },
    ),
  deleteMcpServer: (name: string) =>
    requestJson<{ ok: boolean }>(
      `/api/mcp/servers/${encodeURIComponent(name)}`,
      { method: 'DELETE' },
    ),
  getWechatStatus: () =>
    requestJson<WechatStatusInfo>('/api/channels/wechat/status'),
  listWechatEvents: (limit = 30) =>
    requestJson<{ events: RawEventItem[] }>(
      `/api/channels/wechat/events?limit=${limit}`,
    ),
  draftWechatReply: (input: {
    recipientName: string;
    message: string;
    reason?: string;
  }) =>
    requestJson<{ item: InboxItem; deduplicated: boolean }>(
      '/api/channels/wechat/draft',
      { method: 'POST', body: JSON.stringify(input) },
    ),
};

export async function streamChat(
  input: { sessionId?: string; message: string; approvalMode?: ApprovalMode },
  onEvent: (event: StreamEvent) => void,
  signal?: AbortSignal,
): Promise<void> {
  const res = await fetch('/api/chat/stream', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
    signal,
  });
  if (!res.ok || !res.body) {
    throw new Error(`流式对话请求失败 (HTTP ${res.status})`);
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  const dispatchBlock = (block: string) => {
    const lines = block.split('\n');
    for (const line of lines) {
      if (line.startsWith('data:')) {
        const raw = line.slice(5).trim();
        if (!raw) continue;
        try {
          const parsed = JSON.parse(raw) as StreamEvent;
          onEvent(parsed);
        } catch {
          // Ignore malformed chunk
        }
      }
    }
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) {
      buffer += decoder.decode();
      break;
    }
    buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');

    const blocks = buffer.split('\n\n');
    buffer = blocks.pop() ?? '';
    for (const block of blocks) {
      dispatchBlock(block);
    }
  }

  if (buffer.trim()) {
    dispatchBlock(buffer.replace(/\r\n/g, '\n'));
  }
}
