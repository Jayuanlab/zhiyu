import { useEffect, useState } from 'react';
import {
  Check,
  Clock,
  Inbox,
  RefreshCw,
  ShieldAlert,
  X,
} from 'lucide-react';
import { api, type InboxItem } from '../lib/api';

interface InboxViewProps {
  onRefreshHealth: () => void;
}

const FILTER_TABS = [
  { id: 'pending', label: '待处理' },
  { id: 'executed', label: '已执行' },
  { id: 'rejected', label: '已驳回' },
  { id: 'all', label: '全部' },
] as const;

function parseJsonSafe(raw: string | null): Record<string, unknown> {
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

export function InboxView({ onRefreshHealth }: InboxViewProps) {
  const [filter, setFilter] = useState<string>('pending');
  const [items, setItems] = useState<InboxItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [busyId, setBusyId] = useState<string | null>(null);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);

  const loadItems = async (status = filter) => {
    setLoading(true);
    setErrorBanner(null);
    try {
      const res = await api.listInbox(status);
      setItems(res.items);
    } catch (error) {
      setErrorBanner(
        error instanceof Error ? error.message : '加载收件箱失败',
      );
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadItems(filter);
  }, [filter]);

  const handleResolve = async (id: string, action: 'approve' | 'reject') => {
    setBusyId(id);
    setErrorBanner(null);
    try {
      const note = notes[id]?.trim() || undefined;
      if (action === 'approve') {
        await api.approveInbox(id, note);
      } else {
        await api.rejectInbox(id, note);
      }
      await loadItems(filter);
      onRefreshHealth();
    } catch (error) {
      setErrorBanner(
        error instanceof Error ? error.message : '处理审批事项失败',
      );
      await loadItems(filter);
      onRefreshHealth();
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="h-full overflow-y-auto px-6 py-6 bg-[var(--bg-canvas)]">
      <div className="mx-auto max-w-[820px] space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold text-[var(--text-primary)]">
              统一收件箱
            </h2>
            <p className="mt-0.5 text-xs text-[var(--text-secondary)]">
              高风险审批、定时简报与异常接管汇总；批准后会重新校验安全边界并按幂等键执行。
            </p>
          </div>
          <button
            type="button"
            onClick={() => void loadItems(filter)}
            className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border)] bg-[var(--bg-elevated)] px-3 py-1.5 text-xs font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-subtle)] transition"
          >
            <RefreshCw
              className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`}
            />
            刷新
          </button>
        </div>

        {/* Segmented Filter */}
        <div className="inline-flex items-center rounded-xl border border-[var(--border)] bg-[var(--bg-sidebar)] p-1 gap-0.5">
          {FILTER_TABS.map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => setFilter(tab.id)}
              className={`rounded-lg px-3 py-1.5 text-xs font-medium transition ${
                filter === tab.id
                  ? 'bg-[var(--bg-elevated)] text-[var(--text-primary)] shadow-sm'
                  : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>

        {errorBanner && (
          <div
            className="rounded-xl border p-3 text-xs"
            style={{
              borderColor: 'var(--status-danger-border)',
              backgroundColor: 'var(--status-danger-bg)',
              color: 'var(--status-danger)',
            }}
          >
            {errorBanner}
          </div>
        )}

        {items.length === 0 ? (
          <div className="rounded-2xl border border-dashed border-[var(--border)] py-16 text-center text-xs text-[var(--text-muted)]">
            <Inbox className="mx-auto mb-2.5 h-7 w-7 stroke-[1.5]" />
            当前筛选下没有收件箱条目
          </div>
        ) : (
          <div className="space-y-3.5">
            {items.map((item) => {
              const payload = parseJsonSafe(item.action_payload_json);
              const result = parseJsonSafe(item.execution_result_json);
              const isPending = item.status === 'pending';

              const riskStyle =
                item.risk_level === 'high' || item.risk_level === 'critical'
                  ? {
                      borderColor: 'var(--status-danger-border)',
                      backgroundColor: 'var(--status-danger-bg)',
                      color: 'var(--status-danger)',
                    }
                  : item.risk_level === 'medium'
                    ? {
                        borderColor: 'var(--status-warn-border)',
                        backgroundColor: 'var(--status-warn-bg)',
                        color: 'var(--status-warn)',
                      }
                    : {
                        borderColor: 'var(--status-ok-border)',
                        backgroundColor: 'var(--status-ok-bg)',
                        color: 'var(--status-ok)',
                      };

              return (
                <div
                  key={item.id}
                  className="rounded-2xl border border-[var(--border)] bg-[var(--bg-elevated)] p-4 space-y-3"
                >
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="space-y-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="rounded-md bg-[var(--bg-subtle)] px-2 py-0.5 text-[11px] font-medium text-[var(--text-secondary)]">
                          {item.kind === 'approval'
                            ? '审批'
                            : item.kind === 'briefing'
                              ? '简报'
                              : '关注'}
                        </span>
                        <span
                          className="rounded-md border px-2 py-0.5 text-[11px] font-medium"
                          style={riskStyle}
                        >
                          {item.risk_level}
                        </span>
                        <span className="font-mono text-[11px] text-[var(--text-muted)]">
                          {item.action_type}
                        </span>
                        <span className="rounded-md border border-[var(--border)] px-2 py-0.5 text-[11px] text-[var(--text-secondary)]">
                          {item.status}
                        </span>
                      </div>
                      <h3 className="text-sm font-semibold text-[var(--text-primary)]">
                        {item.title}
                      </h3>
                    </div>

                    <div className="text-right text-[11px] text-[var(--text-muted)] space-y-0.5">
                      <div>{new Date(item.created_at).toLocaleString()}</div>
                      {item.expires_at && (
                        <div className="inline-flex items-center gap-1">
                          <Clock className="h-3 w-3" />
                          过期 {new Date(item.expires_at).toLocaleString()}
                        </div>
                      )}
                    </div>
                  </div>

                  <p className="whitespace-pre-wrap text-xs text-[var(--text-secondary)] leading-relaxed">
                    {item.summary}
                  </p>

                  <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-code)] p-3 font-mono text-[11px] text-[var(--text-primary)] space-y-1">
                    <div className="text-[10px] text-[var(--text-muted)]">
                      idempotency_key: {item.idempotency_key}
                    </div>
                    <pre className="max-h-48 overflow-auto whitespace-pre-wrap">
                      {JSON.stringify(payload, null, 2)}
                    </pre>
                  </div>

                  {item.execution_result_json && (
                    <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-code)] p-3 font-mono text-[11px] text-[var(--text-secondary)]">
                      <div className="mb-1 text-[10px] text-[var(--text-muted)]">
                        结果 ({item.resolved_by ?? 'system'} ·{' '}
                        {item.resolved_at
                          ? new Date(item.resolved_at).toLocaleString()
                          : ''}
                        )
                      </div>
                      <pre className="max-h-40 overflow-auto whitespace-pre-wrap text-[var(--text-primary)]">
                        {JSON.stringify(result, null, 2)}
                      </pre>
                    </div>
                  )}

                  {isPending && (
                    <div className="flex flex-wrap items-center gap-2 pt-1">
                      <input
                        type="text"
                        value={notes[item.id] ?? ''}
                        onChange={(e) =>
                          setNotes((prev) => ({
                            ...prev,
                            [item.id]: e.target.value,
                          }))
                        }
                        placeholder="可选备注（写入审计与反馈事件）"
                        className="flex-1 min-w-[200px] rounded-lg border border-[var(--border)] bg-[var(--bg-canvas)] px-3 py-1.5 text-xs text-[var(--text-primary)] placeholder-[var(--text-muted)] focus:border-[var(--text-secondary)] focus:outline-none"
                      />
                      <button
                        type="button"
                        disabled={busyId === item.id}
                        onClick={() => void handleResolve(item.id, 'approve')}
                        className="inline-flex items-center gap-1 rounded-lg bg-[var(--btn-primary-bg)] px-3 py-1.5 text-xs font-medium text-[var(--btn-primary-text)] hover:bg-[var(--btn-primary-hover)] disabled:opacity-40 transition"
                      >
                        <Check className="h-3.5 w-3.5" /> 批准并执行
                      </button>
                      <button
                        type="button"
                        disabled={busyId === item.id}
                        onClick={() => void handleResolve(item.id, 'reject')}
                        className="inline-flex items-center gap-1 rounded-lg border border-[var(--border)] bg-[var(--bg-elevated)] px-3 py-1.5 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-subtle)] disabled:opacity-40 transition"
                      >
                        <X className="h-3.5 w-3.5" /> 驳回
                      </button>
                    </div>
                  )}

                  {item.status === 'failed' && (
                    <div
                      className="flex items-center gap-1.5 text-xs"
                      style={{ color: 'var(--status-danger)' }}
                    >
                      <ShieldAlert className="h-3.5 w-3.5" />
                      执行失败，请检查目标路径或命令输出后重新评估。
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
