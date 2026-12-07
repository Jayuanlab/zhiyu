import { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowUp,
  Check,
  ChevronDown,
  ChevronRight,
  Folder,
  Shield,
  ShieldAlert,
  Sparkles,
  Square,
  Terminal,
  Wrench,
  X,
  Zap,
} from 'lucide-react';
import {
  api,
  streamChat,
  type ApprovalMode,
  type ChatMessageItem,
  type HealthStatus,
  type InboxItem,
  type ToolCallTrace,
} from '../lib/api';

interface ChatViewProps {
  health: HealthStatus | null;
  activeSessionId?: string;
  onSessionActivated: (sessionId: string) => void;
  onNavigate: (tab: 'inbox' | 'settings') => void;
  onRefreshHealth: () => void;
}

type RenderChatMessage = ChatMessageItem & {
  approvals?: InboxItem[];
  memoryUpdates?: Array<{ path: string; action: 'create' | 'update' }>;
};

const STARTER_PROMPTS = [
  '查看我的工作区文件与当前 IDENTITY.md',
  '帮我在工作区 daily/ 里记一条今天的个人待办清单',
  '查看我的桌面目录有哪些文件（验证对话内审批继续运行）',
  '在本地执行 git status 查看仓库状态',
];

function parseJsonSafe(raw: string | undefined): Record<string, unknown> {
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

function ReasoningBlock({
  reasoning,
  isStreamingThinking,
}: {
  reasoning: string;
  isStreamingThinking: boolean;
}) {
  const [manualExpanded, setManualExpanded] = useState<boolean | null>(null);
  const expanded =
    manualExpanded !== null ? manualExpanded : isStreamingThinking;

  return (
    <div className="my-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-sidebar)] text-xs overflow-hidden">
      <button
        type="button"
        onClick={() => setManualExpanded((prev) => !(prev ?? expanded))}
        className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left hover:bg-[var(--bg-subtle)]/70 transition"
      >
        <span className="flex items-center gap-2 text-[var(--text-secondary)]">
          {expanded ? (
            <ChevronDown className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
          ) : (
            <ChevronRight className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
          )}
          <Sparkles className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
          <span className="font-medium">
            {isStreamingThinking ? '正在思考...' : '思考过程'}
          </span>
        </span>
        {isStreamingThinking && (
          <span className="h-1.5 w-1.5 rounded-full bg-[var(--text-secondary)] animate-pulse" />
        )}
      </button>
      {expanded && (
        <div className="border-t border-[var(--border-subtle)] px-3 py-2.5 whitespace-pre-wrap font-mono text-[11px] text-[var(--text-secondary)] leading-relaxed max-h-60 overflow-y-auto">
          {reasoning}
        </div>
      )}
    </div>
  );
}

function InlineApprovalCard({
  item,
  busy,
  error,
  onApprove,
  onReject,
}: {
  item: InboxItem;
  busy: boolean;
  error?: string;
  onApprove: (switchToFullAccess: boolean) => void;
  onReject: () => void;
}) {
  const payload = parseJsonSafe(item.action_payload_json);
  const targetCommand =
    typeof payload.command === 'string' ? payload.command : undefined;
  const targetPath = typeof payload.path === 'string' ? payload.path : undefined;
  const contentPreview =
    typeof payload.content === 'string' ? payload.content : undefined;
  const isPending = item.status === 'pending';

  if (!isPending) {
    const statusLabel =
      item.status === 'executed'
        ? '已批准并继续执行'
        : item.status === 'rejected'
          ? '已拒绝该操作'
          : item.status === 'expired'
            ? '审批已过期'
            : '执行失败';
    const dotColor =
      item.status === 'executed'
        ? 'var(--status-ok)'
        : item.status === 'rejected' || item.status === 'failed'
          ? 'var(--status-danger)'
          : 'var(--status-warn)';

    return (
      <div className="my-2 flex items-center justify-between gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-sidebar)] px-3 py-2 text-xs text-[var(--text-secondary)]">
        <div className="flex items-center gap-2 min-w-0">
          <span
            className="h-1.5 w-1.5 shrink-0 rounded-full"
            style={{ backgroundColor: dotColor }}
          />
          <span className="font-medium text-[var(--text-primary)] truncate">
            {item.title}
          </span>
          {(targetCommand || targetPath) && (
            <code className="truncate font-mono text-[11px] text-[var(--text-muted)]">
              {targetCommand ?? targetPath}
            </code>
          )}
        </div>
        <span className="shrink-0 text-[11px]">{statusLabel}</span>
      </div>
    );
  }

  return (
    <div
      className="my-3 rounded-2xl border bg-[var(--bg-elevated)] p-4 space-y-3"
      style={{
        borderColor: 'var(--status-warn-border)',
        boxShadow: 'var(--shadow-composer)',
      }}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span
            className="flex h-6 w-6 items-center justify-center rounded-lg"
            style={{
              backgroundColor: 'var(--status-warn-bg)',
              color: 'var(--status-warn)',
            }}
          >
            <Terminal className="h-3.5 w-3.5" />
          </span>
          <div>
            <div className="text-xs font-semibold text-[var(--text-primary)]">
              {item.title}
            </div>
            <div className="text-[11px] text-[var(--text-muted)]">
              等待你的确认，操作后智能体将继续执行
            </div>
          </div>
        </div>
        <span
          className="rounded-md border px-2 py-0.5 text-[10px] font-medium"
          style={{
            borderColor: 'var(--status-warn-border)',
            backgroundColor: 'var(--status-warn-bg)',
            color: 'var(--status-warn)',
          }}
        >
          风险: {item.risk_level}
        </span>
      </div>

      <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-code)] p-3 font-mono text-[11px] text-[var(--text-primary)] space-y-1.5">
        {targetCommand && (
          <div className="break-all">
            <span className="text-[var(--text-muted)]">$ </span>
            {targetCommand}
          </div>
        )}
        {targetPath && (
          <div className="break-all">
            <span className="text-[var(--text-muted)]">path: </span>
            {targetPath}
          </div>
        )}
        {contentPreview && (
          <pre className="mt-1 max-h-32 overflow-auto whitespace-pre-wrap border-t border-[var(--border-subtle)] pt-1.5 text-[var(--text-secondary)]">
            {contentPreview}
          </pre>
        )}
      </div>

      <p className="text-[11px] text-[var(--text-secondary)] whitespace-pre-wrap">
        {item.summary.split('\n')[0]}
      </p>

      {error && (
        <div
          className="flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-[11px]"
          style={{
            borderColor: 'var(--status-danger-border)',
            backgroundColor: 'var(--status-danger-bg)',
            color: 'var(--status-danger)',
          }}
        >
          <ShieldAlert className="h-3.5 w-3.5 shrink-0" />
          {error}
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2 pt-0.5">
        <button
          type="button"
          disabled={busy}
          onClick={() => onApprove(false)}
          className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--btn-primary-bg)] px-3 py-1.5 text-xs font-medium text-[var(--btn-primary-text)] hover:bg-[var(--btn-primary-hover)] disabled:opacity-40 transition"
        >
          <Check className="h-3.5 w-3.5" />
          {busy ? '处理中...' : '批准并继续'}
        </button>

        <button
          type="button"
          disabled={busy}
          onClick={() => onApprove(true)}
          className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border)] bg-[var(--bg-elevated)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-subtle)] disabled:opacity-40 transition"
        >
          <Zap className="h-3.5 w-3.5" />
          批准并开启完全允许
        </button>

        <button
          type="button"
          disabled={busy}
          onClick={onReject}
          className="inline-flex items-center gap-1 rounded-lg border border-[var(--border)] bg-[var(--bg-elevated)] px-3 py-1.5 text-xs font-medium text-[var(--text-secondary)] hover:text-[var(--status-danger)] hover:bg-[var(--bg-subtle)] disabled:opacity-40 transition"
        >
          <X className="h-3.5 w-3.5" />
          拒绝
        </button>
      </div>
    </div>
  );
}

function ToolCallStep({ call }: { call: ToolCallTrace }) {
  const [expanded, setExpanded] = useState(false);
  const parsed = parseJsonSafe(call.output);
  const status = typeof parsed.status === 'string' ? parsed.status : undefined;
  const isDenied =
    status === 'denied' ||
    status === 'requires_permission' ||
    status === 'rejected';
  const isPending = status === 'pending_approval';

  let dotColor = 'var(--text-muted)';
  let statusText = '执行中';
  if (isPending) {
    dotColor = 'var(--status-warn)';
    statusText = '待审批';
  } else if (isDenied) {
    dotColor = 'var(--status-danger)';
    statusText = status === 'rejected' ? '已拒绝' : '已拦截';
  } else if (call.output !== undefined) {
    dotColor = 'var(--status-ok)';
    statusText = '已完成';
  }

  return (
    <div className="my-2 rounded-xl border border-[var(--border)] bg-[var(--bg-code)] text-xs overflow-hidden">
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left hover:bg-[var(--bg-subtle)]/70 transition"
      >
        <div className="flex items-center gap-2 min-w-0">
          {expanded ? (
            <ChevronDown className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
          ) : (
            <ChevronRight className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
          )}
          <Wrench className="h-3.5 w-3.5 shrink-0 text-[var(--text-secondary)]" />
          <span className="font-mono font-medium text-[var(--text-primary)] truncate">
            {call.name}
          </span>
        </div>

        <span className="inline-flex items-center gap-1.5 shrink-0 text-[11px] text-[var(--text-secondary)]">
          <span
            className="h-1.5 w-1.5 rounded-full"
            style={{ backgroundColor: dotColor }}
          />
          {statusText}
        </span>
      </button>

      {expanded && (
        <div className="space-y-2 border-t border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3 font-mono text-[11px] text-[var(--text-secondary)]">
          <div>
            <div className="mb-1 text-[10px] uppercase tracking-wider text-[var(--text-muted)]">
              参数
            </div>
            <pre className="overflow-x-auto whitespace-pre-wrap rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-code)] p-2.5 text-[var(--text-primary)]">
              {JSON.stringify(call.input ?? {}, null, 2)}
            </pre>
          </div>
          {call.output !== undefined && (
            <div>
              <div className="mb-1 text-[10px] uppercase tracking-wider text-[var(--text-muted)]">
                返回
              </div>
              <pre className="max-h-56 overflow-auto whitespace-pre-wrap rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-code)] p-2.5 text-[var(--text-primary)]">
                {call.output}
              </pre>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export function ChatView({
  health,
  activeSessionId,
  onSessionActivated,
  onNavigate,
  onRefreshHealth,
}: ChatViewProps) {
  const [messages, setMessages] = useState<RenderChatMessage[]>([]);
  const [input, setInput] = useState('');
  const [streaming, setStreaming] = useState(false);
  const [streamingAssistantId, setStreamingAssistantId] = useState<
    string | null
  >(null);
  const [streamError, setStreamError] = useState<string | null>(null);
  const [approvalBusy, setApprovalBusy] = useState<Record<string, boolean>>({});
  const [approvalError, setApprovalError] = useState<Record<string, string>>(
    {},
  );
  const [approvalMode, setApprovalMode] = useState<ApprovalMode>(() => {
    try {
      return localStorage.getItem('zhiyu-approval-mode') === 'full_access'
        ? 'full_access'
        : 'ask';
    } catch {
      return 'ask';
    }
  });

  const abortRef = useRef<AbortController | null>(null);
  const streamingRef = useRef(false);
  const streamingSessionIdRef = useRef<string | null>(null);
  const bottomRef = useRef<HTMLDivElement | null>(null);

  const updateApprovalMode = (mode: ApprovalMode) => {
    setApprovalMode(mode);
    try {
      localStorage.setItem('zhiyu-approval-mode', mode);
    } catch {
      // Ignore storage error
    }
    const targetSession = streamingSessionIdRef.current ?? activeSessionId;
    if (targetSession) {
      void api.setSessionApprovalMode(targetSession, mode).catch(() => undefined);
    }
  };

  useEffect(() => {
    if (
      streamingRef.current &&
      activeSessionId &&
      activeSessionId === streamingSessionIdRef.current
    ) {
      return;
    }

    setStreamError(null);
    if (!activeSessionId) {
      setMessages([]);
      return;
    }
    let cancelled = false;
    api
      .getSessionMessages(activeSessionId)
      .then((res) => {
        if (!cancelled && !streamingRef.current) {
          setMessages(res.messages);
        }
      })
      .catch(() => {
        if (!cancelled && !streamingRef.current) setMessages([]);
      });
    return () => {
      cancelled = true;
    };
  }, [activeSessionId]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({
      behavior: streaming ? 'auto' : 'smooth',
    });
  }, [messages, streaming]);

  const handleInlineApproval = async (
    itemId: string,
    action: 'approve' | 'reject',
    switchToFullAccess = false,
  ) => {
    setApprovalBusy((prev) => ({ ...prev, [itemId]: true }));
    setApprovalError((prev) => {
      const next = { ...prev };
      delete next[itemId];
      return next;
    });
    try {
      if (action === 'approve') {
        if (switchToFullAccess) {
          updateApprovalMode('full_access');
        }
        await api.approveInbox(itemId, undefined, switchToFullAccess);
      } else {
        await api.rejectInbox(itemId);
      }
      onRefreshHealth();
    } catch (error) {
      setApprovalError((prev) => ({
        ...prev,
        [itemId]: error instanceof Error ? error.message : '操作失败',
      }));
    } finally {
      setApprovalBusy((prev) => ({ ...prev, [itemId]: false }));
    }
  };

  const handleSend = async (customText?: string) => {
    const text = (customText ?? input).trim();
    if (!text || streaming) return;

    setInput('');
    setStreamError(null);
    streamingRef.current = true;
    streamingSessionIdRef.current = activeSessionId ?? null;
    setStreaming(true);

    const tempUserMsg: RenderChatMessage = {
      id: `local_u_${Date.now()}`,
      sessionId: activeSessionId ?? 'pending',
      role: 'user',
      text,
      createdAt: new Date().toISOString(),
    };
    const tempAssistantId = `local_a_${Date.now()}`;
    const tempAssistantMsg: RenderChatMessage = {
      id: tempAssistantId,
      sessionId: activeSessionId ?? 'pending',
      role: 'assistant',
      text: '',
      reasoning: '',
      toolCalls: [],
      approvals: [],
      memoryUpdates: [],
      createdAt: new Date().toISOString(),
    };

    setStreamingAssistantId(tempAssistantId);
    setMessages((prev) => [...prev, tempUserMsg, tempAssistantMsg]);

    const controller = new AbortController();
    abortRef.current = controller;
    let resolvedSessionId = activeSessionId;

    try {
      await streamChat(
        { sessionId: activeSessionId, message: text, approvalMode },
        (event) => {
          if (event.type === 'session') {
            resolvedSessionId = event.sessionId;
            streamingSessionIdRef.current = event.sessionId;
            onSessionActivated(event.sessionId);
          } else if (event.type === 'text') {
            setMessages((prev) =>
              prev.map((m) =>
                m.id === tempAssistantId
                  ? { ...m, text: m.text + event.content }
                  : m,
              ),
            );
          } else if (event.type === 'reasoning') {
            setMessages((prev) =>
              prev.map((m) =>
                m.id === tempAssistantId
                  ? { ...m, reasoning: (m.reasoning ?? '') + event.content }
                  : m,
              ),
            );
          } else if (event.type === 'tool_use') {
            setMessages((prev) =>
              prev.map((m) =>
                m.id === tempAssistantId
                  ? {
                      ...m,
                      toolCalls: [
                        ...(m.toolCalls ?? []),
                        { id: event.id, name: event.name, input: event.input },
                      ],
                    }
                  : m,
              ),
            );
          } else if (event.type === 'tool_result') {
            setMessages((prev) =>
              prev.map((m) =>
                m.id === tempAssistantId
                  ? {
                      ...m,
                      toolCalls: (m.toolCalls ?? []).map((tc) =>
                        tc.id === event.toolUseId
                          ? {
                              ...tc,
                              output: event.output,
                              isError: event.isError,
                            }
                          : tc,
                      ),
                    }
                  : m,
              ),
            );
          } else if (event.type === 'approval_required') {
            setMessages((prev) =>
              prev.map((m) =>
                m.id === tempAssistantId
                  ? {
                      ...m,
                      approvals: [
                        ...(m.approvals ?? []).filter(
                          (a) => a.id !== event.item.id,
                        ),
                        event.item,
                      ],
                    }
                  : m,
              ),
            );
            onRefreshHealth();
          } else if (event.type === 'approval_resolved') {
            setMessages((prev) =>
              prev.map((m) =>
                m.id === tempAssistantId
                  ? {
                      ...m,
                      approvals: (m.approvals ?? []).map((a) =>
                        a.id === event.item.id ? event.item : a,
                      ),
                    }
                  : m,
              ),
            );
            onRefreshHealth();
          } else if (event.type === 'inbox_created') {
            onRefreshHealth();
          } else if (event.type === 'memory_updated') {
            setMessages((prev) =>
              prev.map((m) =>
                m.id === tempAssistantId
                  ? {
                      ...m,
                      memoryUpdates: [
                        ...(m.memoryUpdates ?? []),
                        { path: event.path, action: event.action },
                      ],
                    }
                  : m,
              ),
            );
            onRefreshHealth();
          } else if (event.type === 'error') {
            setStreamError(event.message);
          }
        },
        controller.signal,
      );
      if (resolvedSessionId) {
        const refreshed = await api.getSessionMessages(resolvedSessionId);
        setMessages(refreshed.messages);
      }
      onRefreshHealth();
    } catch (error) {
      if ((error as Error).name !== 'AbortError') {
        setStreamError(
          error instanceof Error ? error.message : '流式对话发生异常',
        );
      }
    } finally {
      abortRef.current = null;
      streamingRef.current = false;
      streamingSessionIdRef.current = null;
      setStreamingAssistantId(null);
      setStreaming(false);
    }
  };

  const handleStop = async () => {
    abortRef.current?.abort();
    const targetSessionId = streamingSessionIdRef.current ?? activeSessionId;
    if (targetSessionId) {
      await api.abortChat(targetSessionId).catch(() => undefined);
    }
    streamingRef.current = false;
    streamingSessionIdRef.current = null;
    setStreamingAssistantId(null);
    setStreaming(false);
    onRefreshHealth();
  };

  const renderComposer = (placeholder: string) => (
    <div
      className="rounded-2xl border border-[var(--border)] bg-[var(--bg-elevated)] transition focus-within:border-[var(--text-secondary)]"
      style={{ boxShadow: 'var(--shadow-composer)' }}
    >
      <textarea
        value={input}
        onChange={(e) => setInput(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault();
            void handleSend();
          }
        }}
        rows={messages.length === 0 ? 3 : 2}
        placeholder={placeholder}
        className="w-full resize-none bg-transparent px-4 pt-3.5 pb-2 text-sm text-[var(--text-primary)] placeholder-[var(--text-muted)] focus:outline-none"
      />
      <div className="flex flex-wrap items-center justify-between gap-2 px-3.5 pb-3 pt-1">
        <div className="flex flex-wrap items-center gap-2 min-w-0 text-[11px]">
          <span className="inline-flex items-center gap-1 rounded-md bg-[var(--bg-subtle)] px-2 py-1 text-[var(--text-secondary)] truncate max-w-[180px]">
            <Folder className="h-3 w-3 shrink-0" />
            workspace
          </span>

          {/* Codex-style Permission Mode Selector */}
          <div
            className="inline-flex items-center rounded-lg border border-[var(--border)] bg-[var(--bg-sidebar)] p-0.5"
            title="切换本对话的权限策略（不可变系统红线与显式拒绝规则始终生效）"
          >
            <button
              type="button"
              onClick={() => updateApprovalMode('ask')}
              className={`inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] font-medium transition ${
                approvalMode === 'ask'
                  ? 'bg-[var(--bg-elevated)] text-[var(--text-primary)] shadow-sm'
                  : 'text-[var(--text-muted)] hover:text-[var(--text-primary)]'
              }`}
            >
              <Shield className="h-3 w-3" />
              默认审批
            </button>
            <button
              type="button"
              onClick={() => updateApprovalMode('full_access')}
              className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] font-medium transition"
              style={
                approvalMode === 'full_access'
                  ? {
                      backgroundColor: 'var(--status-warn-bg)',
                      color: 'var(--status-warn)',
                    }
                  : { color: 'var(--text-muted)' }
              }
            >
              <Zap className="h-3 w-3" />
              完全允许
            </button>
          </div>

          {health?.activeModel && (
            <span className="font-mono text-[var(--text-muted)] truncate max-w-[160px]">
              {health.activeModel.modelId}
            </span>
          )}
        </div>

        {streaming ? (
          <button
            type="button"
            onClick={() => void handleStop()}
            title="停止生成"
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-[var(--btn-primary-bg)] text-[var(--btn-primary-text)] hover:bg-[var(--btn-primary-hover)] transition"
          >
            <Square className="h-3 w-3 fill-current" />
          </button>
        ) : (
          <button
            type="button"
            disabled={!input.trim()}
            onClick={() => void handleSend()}
            title="发送"
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-[var(--btn-primary-bg)] text-[var(--btn-primary-text)] hover:bg-[var(--btn-primary-hover)] disabled:opacity-25 transition"
          >
            <ArrowUp className="h-4 w-4" />
          </button>
        )}
      </div>
    </div>
  );

  return (
    <div className="flex h-full flex-col min-h-0 bg-[var(--bg-canvas)]">
      {health && !health.modelConfigured && (
        <div
          className="flex items-center justify-between border-b px-6 py-2.5 text-xs"
          style={{
            borderColor: 'var(--status-warn-border)',
            backgroundColor: 'var(--status-warn-bg)',
            color: 'var(--status-warn)',
          }}
        >
          <div className="flex items-center gap-2">
            <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
            <span>尚未配置可用模型连接，配置并激活后即可开始对话。</span>
          </div>
          <button
            type="button"
            onClick={() => onNavigate('settings')}
            className="rounded-lg bg-[var(--btn-primary-bg)] px-2.5 py-1 text-[11px] font-medium text-[var(--btn-primary-text)] hover:bg-[var(--btn-primary-hover)] transition"
          >
            前往配置模型
          </button>
        </div>
      )}

      {messages.length === 0 ? (
        <div className="flex flex-1 items-center justify-center px-6 py-10 overflow-y-auto">
          <div className="w-full max-w-[740px] space-y-6">
            <div className="text-center space-y-2">
              <h2 className="text-2xl font-semibold tracking-tight text-[var(--text-primary)]">
                接下来交给 Zhiyu 处理什么？
              </h2>
              <p className="text-xs text-[var(--text-secondary)]">
                默认审批模式下高风险或越界操作会暂停并在对话内等你确认后继续执行；也可在下方切换「完全允许」（不可变红线始终生效）。
              </p>
            </div>

            {renderComposer('输入指令（Enter 发送，Shift+Enter 换行）...')}

            <div className="flex flex-wrap items-center justify-center gap-2">
              {STARTER_PROMPTS.map((prompt) => (
                <button
                  key={prompt}
                  type="button"
                  onClick={() => void handleSend(prompt)}
                  className="rounded-full border border-[var(--border)] bg-[var(--bg-canvas)] px-3.5 py-1.5 text-xs text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)] transition"
                >
                  {prompt}
                </button>
              ))}
            </div>
          </div>
        </div>
      ) : (
        <>
          <div className="flex-1 overflow-y-auto px-6 py-6">
            <div className="mx-auto max-w-[760px] space-y-6">
              {messages.map((msg) => {
                const isStreamingThis =
                  streaming && msg.id === streamingAssistantId;
                const hasPendingApproval = (msg.approvals ?? []).some(
                  (a) => a.status === 'pending',
                );
                return (
                  <div
                    key={msg.id}
                    className={msg.role === 'user' ? 'flex justify-end' : ''}
                  >
                    {msg.role === 'user' ? (
                      <div className="max-w-[82%] rounded-2xl bg-[var(--bg-subtle)] px-4 py-2.5 text-sm text-[var(--text-primary)] whitespace-pre-wrap leading-relaxed">
                        {msg.text}
                      </div>
                    ) : (
                      <div className="space-y-2 text-sm text-[var(--text-primary)]">
                        {msg.reasoning && (
                          <ReasoningBlock
                            reasoning={msg.reasoning}
                            isStreamingThinking={
                              isStreamingThis &&
                              !msg.text.length &&
                              !hasPendingApproval
                            }
                          />
                        )}
                        {msg.toolCalls?.map((call) => (
                          <ToolCallStep key={call.id} call={call} />
                        ))}
                        {msg.memoryUpdates && msg.memoryUpdates.length > 0 && (
                          <div className="flex flex-wrap gap-1.5">
                            {msg.memoryUpdates.map((mu, idx) => (
                              <span
                                key={`${mu.path}-${idx}`}
                                className="inline-flex items-center gap-1 rounded-full border px-2.5 py-0.5 text-[11px]"
                                style={{
                                  borderColor: 'var(--status-ok-border)',
                                  backgroundColor: 'var(--status-ok-bg)',
                                  color: 'var(--status-ok)',
                                }}
                              >
                                已沉淀记忆: {mu.path}
                              </span>
                            ))}
                          </div>
                        )}
                        {msg.approvals?.map((item) => (
                          <InlineApprovalCard
                            key={item.id}
                            item={item}
                            busy={Boolean(approvalBusy[item.id])}
                            error={approvalError[item.id]}
                            onApprove={(switchToFull) =>
                              void handleInlineApproval(
                                item.id,
                                'approve',
                                switchToFull,
                              )
                            }
                            onReject={() =>
                              void handleInlineApproval(item.id, 'reject')
                            }
                          />
                        ))}
                        <div className="whitespace-pre-wrap leading-7">
                          {msg.text ? (
                            <>
                              {msg.text}
                              {isStreamingThis && !hasPendingApproval && (
                                <span className="ml-0.5 inline-block h-4 w-[2px] align-middle bg-[var(--text-primary)] animate-pulse" />
                              )}
                            </>
                          ) : isStreamingThis &&
                            !msg.reasoning &&
                            !hasPendingApproval ? (
                            <span className="inline-flex items-center gap-2 text-xs text-[var(--text-muted)]">
                              <span className="h-1.5 w-1.5 rounded-full bg-[var(--text-muted)] animate-pulse" />
                              思考与执行中...
                            </span>
                          ) : null}
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}

              {streamError && (
                <div
                  className="rounded-xl border px-4 py-3 text-xs"
                  style={{
                    borderColor: 'var(--status-danger-border)',
                    backgroundColor: 'var(--status-danger-bg)',
                    color: 'var(--status-danger)',
                  }}
                >
                  {streamError}
                </div>
              )}

              <div ref={bottomRef} />
            </div>
          </div>

          <div className="px-6 pb-5 pt-2">
            <div className="mx-auto max-w-[760px]">
              {renderComposer('继续提问或下达指令（Enter 发送，Shift+Enter 换行）...')}
            </div>
          </div>
        </>
      )}
    </div>
  );
}
