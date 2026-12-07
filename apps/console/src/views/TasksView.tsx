import { useCallback, useEffect, useState } from 'react';
import {
  CalendarClock,
  ChevronDown,
  ChevronRight,
  Clock,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Trash2,
} from 'lucide-react';
import {
  api,
  type HealthStatus,
  type TaskItem,
  type TaskRunInfo,
} from '../lib/api';

interface TasksViewProps {
  onRefreshHealth: () => void;
}

const CRON_PRESETS = [
  { label: '仅手动执行', cron: '' },
  { label: '每小时整点', cron: '0 * * * *' },
  { label: '每天 09:00', cron: '0 9 * * *' },
  { label: '每周一 09:00', cron: '0 9 * * 1' },
] as const;

export function TasksView({ onRefreshHealth }: TasksViewProps) {
  const [tasks, setTasks] = useState<TaskItem[]>([]);
  const [stats, setStats] = useState<HealthStatus['schedulerStats'] | null>(
    null,
  );
  const [loading, setLoading] = useState(false);
  const [runningId, setRunningId] = useState<string | null>(null);

  const [creating, setCreating] = useState(false);
  const [title, setTitle] = useState('');
  const [goal, setGoal] = useState('');
  const [cronExpr, setCronExpr] = useState('0 9 * * *');

  const [expandedTaskId, setExpandedTaskId] = useState<string | null>(null);
  const [runsByTask, setRunsByTask] = useState<Record<string, TaskRunInfo[]>>(
    {},
  );
  const [banner, setBanner] = useState<string | null>(null);

  const loadTasks = useCallback(async () => {
    setLoading(true);
    setBanner(null);
    try {
      const res = await api.listTasks();
      setTasks(res.tasks);
      setStats(res.stats);
    } catch (err) {
      setBanner(err instanceof Error ? err.message : '加载任务列表失败');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadTasks();
  }, [loadTasks]);

  const loadRuns = async (taskId: string) => {
    try {
      const res = await api.listTaskRuns(taskId);
      setRunsByTask((prev) => ({ ...prev, [taskId]: res.runs }));
    } catch (err) {
      setBanner(err instanceof Error ? err.message : '加载运行历史失败');
    }
  };

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!title.trim() || !goal.trim()) return;
    setBanner(null);
    try {
      await api.createTask({
        title: title.trim(),
        goal: goal.trim(),
        cronExpr: cronExpr.trim() || undefined,
      });
      setTitle('');
      setGoal('');
      setCreating(false);
      await loadTasks();
      onRefreshHealth();
    } catch (err) {
      setBanner(err instanceof Error ? err.message : '创建任务失败');
    }
  };

  const handleRunNow = async (taskId: string) => {
    setRunningId(taskId);
    setBanner(null);
    try {
      await api.runTaskNow(taskId);
      await loadTasks();
      if (expandedTaskId === taskId) {
        await loadRuns(taskId);
      }
      onRefreshHealth();
    } catch (err) {
      setBanner(err instanceof Error ? err.message : '执行任务失败');
      await loadTasks();
    } finally {
      setRunningId(null);
    }
  };

  const handleToggleExpand = async (taskId: string) => {
    if (expandedTaskId === taskId) {
      setExpandedTaskId(null);
      return;
    }
    setExpandedTaskId(taskId);
    await loadRuns(taskId);
  };

  return (
    <div className="h-full overflow-y-auto px-6 py-6 bg-[var(--bg-canvas)]">
      <div className="mx-auto max-w-[860px] space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold text-[var(--text-primary)]">
              任务与定时 (Tasks &amp; Schedules)
            </h2>
            <p className="mt-0.5 text-xs text-[var(--text-secondary)]">
              每次运行均持有唯一执行租约与心跳（防重启双跑），产出自动追加至每日简报与统一收件箱。
            </p>
          </div>

          <div className="flex items-center gap-2">
            {stats && (
              <span className="rounded-full border border-[var(--border)] bg-[var(--bg-sidebar)] px-2.5 py-1 text-[11px] text-[var(--text-secondary)]">
                调度器{stats.running ? '运行中' : '已停'} · 活跃计划{' '}
                {stats.activeSchedules}
              </span>
            )}
            <button
              type="button"
              onClick={() => setCreating((v) => !v)}
              className="inline-flex items-center gap-1 rounded-lg bg-[var(--btn-primary-bg)] px-3 py-1.5 text-xs font-medium text-[var(--btn-primary-text)] hover:bg-[var(--btn-primary-hover)] transition"
            >
              <Plus className="h-3.5 w-3.5" /> 新建任务
            </button>
            <button
              type="button"
              onClick={() => void loadTasks()}
              className="inline-flex items-center gap-1 rounded-lg border border-[var(--border)] bg-[var(--bg-elevated)] px-2.5 py-1.5 text-xs text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-subtle)] transition"
            >
              <RefreshCw
                className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`}
              />
              刷新
            </button>
          </div>
        </div>

        {banner && (
          <div
            className="rounded-xl border p-3 text-xs"
            style={{
              borderColor: 'var(--status-danger-border)',
              backgroundColor: 'var(--status-danger-bg)',
              color: 'var(--status-danger)',
            }}
          >
            {banner}
          </div>
        )}

        {creating && (
          <form
            onSubmit={handleCreate}
            className="rounded-2xl border border-[var(--border)] bg-[var(--bg-elevated)] p-5 space-y-3"
          >
            <div className="flex items-center justify-between">
              <span className="text-xs font-semibold text-[var(--text-primary)]">
                新建持续或定时研究任务
              </span>
              <button
                type="button"
                onClick={() => setCreating(false)}
                className="text-xs text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              >
                取消
              </button>
            </div>
            <input
              required
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="任务名称，例如：每日 AI 工程动态简报"
              className="w-full rounded-lg border border-[var(--border)] bg-[var(--bg-canvas)] px-3 py-2 text-xs text-[var(--text-primary)]"
            />
            <textarea
              required
              rows={3}
              value={goal}
              onChange={(e) => setGoal(e.target.value)}
              placeholder="目标与指令：描述后台执行时要检索、整理和输出的内容"
              className="w-full rounded-lg border border-[var(--border)] bg-[var(--bg-canvas)] px-3 py-2 text-xs text-[var(--text-primary)]"
            />
            <div className="flex flex-wrap items-center gap-2">
              <input
                value={cronExpr}
                onChange={(e) => setCronExpr(e.target.value)}
                placeholder="Cron 表达式（留空为仅手动运行）"
                className="w-48 rounded-lg border border-[var(--border)] bg-[var(--bg-canvas)] px-3 py-1.5 font-mono text-xs text-[var(--text-primary)]"
              />
              {CRON_PRESETS.map((p) => (
                <button
                  key={p.label}
                  type="button"
                  onClick={() => setCronExpr(p.cron)}
                  className="rounded-lg border border-[var(--border)] bg-[var(--bg-sidebar)] px-2.5 py-1 text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                >
                  {p.label}
                </button>
              ))}
            </div>
            <button
              type="submit"
              className="rounded-lg bg-[var(--btn-primary-bg)] px-3.5 py-2 text-xs font-medium text-[var(--btn-primary-text)] hover:bg-[var(--btn-primary-hover)]"
            >
              保存任务
            </button>
          </form>
        )}

        {tasks.length === 0 ? (
          <div className="rounded-2xl border border-dashed border-[var(--border)] py-16 text-center text-xs text-[var(--text-muted)]">
            <CalendarClock className="mx-auto mb-2.5 h-7 w-7 stroke-[1.5]" />
            暂无持续任务，点击右上角「新建任务」或在对话中让智能体创建
          </div>
        ) : (
          <div className="space-y-3">
            {tasks.map((task) => {
              const isExpanded = expandedTaskId === task.id;
              const isPaused = task.status === 'paused';
              const runs = runsByTask[task.id] ?? [];
              const latest = task.latestRun;

              return (
                <div
                  key={task.id}
                  className="rounded-2xl border border-[var(--border)] bg-[var(--bg-elevated)] p-4 space-y-3"
                >
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="space-y-1 min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-sm font-semibold text-[var(--text-primary)]">
                          {task.title}
                        </span>
                        <span
                          className="rounded-full border px-2 py-0.5 text-[10px] font-medium"
                          style={
                            isPaused
                              ? {
                                  borderColor: 'var(--border)',
                                  color: 'var(--text-muted)',
                                }
                              : {
                                  borderColor: 'var(--status-ok-border)',
                                  backgroundColor: 'var(--status-ok-bg)',
                                  color: 'var(--status-ok)',
                                }
                          }
                        >
                          {isPaused ? '已暂停' : '启用中'}
                        </span>
                        {task.schedule && (
                          <span className="rounded bg-[var(--bg-subtle)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)]">
                            {task.schedule.cron_expr}
                          </span>
                        )}
                        {task.schedule && task.schedule.failure_streak > 0 && (
                          <span
                            className="rounded px-1.5 py-0.5 text-[10px] font-medium"
                            style={{
                              backgroundColor: 'var(--status-danger-bg)',
                              color: 'var(--status-danger)',
                            }}
                          >
                            连续失败 {task.schedule.failure_streak} 次
                          </span>
                        )}
                      </div>
                      <p className="text-xs text-[var(--text-secondary)] whitespace-pre-wrap">
                        {task.goal}
                      </p>
                    </div>

                    <div className="flex items-center gap-1.5 shrink-0">
                      <button
                        type="button"
                        disabled={runningId === task.id}
                        onClick={() => void handleRunNow(task.id)}
                        className="inline-flex items-center gap-1 rounded-lg bg-[var(--btn-primary-bg)] px-2.5 py-1 text-xs font-medium text-[var(--btn-primary-text)] hover:bg-[var(--btn-primary-hover)] disabled:opacity-40"
                      >
                        <Play className="h-3 w-3" />
                        {runningId === task.id ? '运行中...' : '立即运行'}
                      </button>

                      {isPaused ? (
                        <button
                          type="button"
                          onClick={async () => {
                            await api.resumeTask(task.id);
                            await loadTasks();
                            onRefreshHealth();
                          }}
                          className="inline-flex items-center gap-1 rounded-lg border border-[var(--border)] px-2.5 py-1 text-xs text-[var(--text-primary)] hover:bg-[var(--bg-subtle)]"
                        >
                          <Play className="h-3 w-3" /> 恢复
                        </button>
                      ) : (
                        <button
                          type="button"
                          onClick={async () => {
                            await api.pauseTask(task.id);
                            await loadTasks();
                            onRefreshHealth();
                          }}
                          className="inline-flex items-center gap-1 rounded-lg border border-[var(--border)] px-2.5 py-1 text-xs text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-subtle)]"
                        >
                          <Pause className="h-3 w-3" /> 暂停
                        </button>
                      )}

                      <button
                        type="button"
                        onClick={async () => {
                          await api.deleteTask(task.id);
                          await loadTasks();
                          onRefreshHealth();
                        }}
                        className="rounded p-1.5 text-[var(--text-muted)] hover:text-[var(--status-danger)]"
                        title="删除任务"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>

                  {/* Schedule & Latest Run Meta */}
                  <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-subtle)] pt-2.5 text-[11px] text-[var(--text-muted)]">
                    <div className="flex flex-wrap items-center gap-3">
                      {task.schedule?.next_run_at && (
                        <span className="inline-flex items-center gap-1">
                          <Clock className="h-3 w-3" />
                          下次:{' '}
                          {new Date(task.schedule.next_run_at).toLocaleString()}
                        </span>
                      )}
                      {latest && (
                        <span>
                          最近: {latest.status} (
                          {new Date(latest.started_at).toLocaleString()})
                        </span>
                      )}
                    </div>

                    <button
                      type="button"
                      onClick={() => void handleToggleExpand(task.id)}
                      className="inline-flex items-center gap-1 text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                    >
                      {isExpanded ? (
                        <ChevronDown className="h-3.5 w-3.5" />
                      ) : (
                        <ChevronRight className="h-3.5 w-3.5" />
                      )}
                      运行记录与租约
                    </button>
                  </div>

                  {isExpanded && (
                    <div className="space-y-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-code)] p-3 text-xs">
                      {runs.length === 0 ? (
                        <div className="text-[var(--text-muted)]">暂无运行记录</div>
                      ) : (
                        runs.map((r) => (
                          <div
                            key={r.id}
                            className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-2.5 space-y-1"
                          >
                            <div className="flex flex-wrap items-center justify-between gap-2 font-mono text-[11px]">
                              <span className="text-[var(--text-primary)]">
                                {r.id} · {r.status}
                              </span>
                              <span className="text-[var(--text-muted)]">
                                lease: {r.lease_owner ?? '-'} ·{' '}
                                {new Date(r.started_at).toLocaleString()}
                              </span>
                            </div>
                            {r.result_summary && (
                              <div className="whitespace-pre-wrap text-[11px] text-[var(--text-secondary)]">
                                {r.result_summary}
                              </div>
                            )}
                            {r.error_message && (
                              <div
                                className="text-[11px]"
                                style={{ color: 'var(--status-danger)' }}
                              >
                                {r.error_code}: {r.error_message}
                              </div>
                            )}
                          </div>
                        ))
                      )}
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
