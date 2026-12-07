import fs from 'node:fs';
import path from 'node:path';
import { Cron } from 'croner';
import { nanoid } from 'nanoid';
import {
  appendAuditLog,
  appendRawEvent,
  type ZhiyuDatabase,
} from '../db/client';
import { submitInboxItem } from '../inbox/service';
import type { MemoryService } from '../memory/memory-service';
import type { DataPaths } from '../paths';

export interface TaskRow {
  id: string;
  title: string;
  goal: string;
  owner_mode: string;
  status: string;
  checkpoint_json: string | null;
  source_event_ids_json: string;
  created_at: string;
  updated_at: string;
}

export interface ScheduleRow {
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

export interface TaskRunRow {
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

export interface TaskWithSchedule extends TaskRow {
  schedule: ScheduleRow | null;
  latestRun: TaskRunRow | null;
}

export interface TaskExecutionContext {
  task: TaskRow;
  run: TaskRunRow;
  triggerSource: 'manual' | 'schedule';
  signal: AbortSignal;
}

export interface TaskExecutionResult {
  summary: string;
  checkpoint?: Record<string, unknown>;
  sourceEventIds?: string[];
}

export type TaskExecutor = (
  ctx: TaskExecutionContext,
) => Promise<TaskExecutionResult>;

export class TaskSchedulerError extends Error {
  readonly code:
    | 'invalid_cron'
    | 'task_not_found'
    | 'task_already_running';

  constructor(code: TaskSchedulerError['code'], message: string) {
    super(message);
    this.name = 'TaskSchedulerError';
    this.code = code;
  }
}

const LEASE_TTL_MS = 60_000;
const HEARTBEAT_INTERVAL_MS = 15_000;
const MAX_CONCURRENT_RUNS = 2;

export function validateCronExpression(
  cronExpr: string,
  fromDate = new Date(),
): Date {
  const trimmed = cronExpr.trim();
  if (!trimmed) {
    throw new TaskSchedulerError('invalid_cron', 'Cron 表达式不能为空');
  }
  try {
    const job = new Cron(trimmed, { paused: true });
    const next = job.nextRun(fromDate);
    job.stop();
    if (!next) {
      throw new TaskSchedulerError(
        'invalid_cron',
        `Cron 表达式无法计算下次运行时间: ${trimmed}`,
      );
    }
    return next;
  } catch (error) {
    if (error instanceof TaskSchedulerError) throw error;
    throw new TaskSchedulerError(
      'invalid_cron',
      `无效的 Cron 表达式 "${trimmed}": ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}

export class TaskSchedulerService {
  readonly leaseOwner: string;
  private readonly db: ZhiyuDatabase;
  private readonly paths: DataPaths;
  private readonly memory?: MemoryService;
  private executor?: TaskExecutor;
  private tickTimer: NodeJS.Timeout | null = null;
  private running = false;
  private readonly activeAbortControllers = new Map<string, AbortController>();

  constructor(
    db: ZhiyuDatabase,
    paths: DataPaths,
    opts?: {
      memoryService?: MemoryService;
      executor?: TaskExecutor;
      leaseOwner?: string;
    },
  ) {
    this.db = db;
    this.paths = paths;
    this.memory = opts?.memoryService;
    this.executor = opts?.executor;
    this.leaseOwner = opts?.leaseOwner ?? `daemon_${process.pid}_${nanoid(6)}`;
  }

  setExecutor(executor: TaskExecutor): void {
    this.executor = executor;
  }

  recoverStaleLeases(now = new Date()): number {
    const nowIso = now.toISOString();
    const stale = this.db
      .prepare(
        `SELECT r.*, t.title AS task_title
         FROM task_runs r
         JOIN tasks t ON t.id = r.task_id
         WHERE r.status = 'running' AND r.lease_expires_at IS NOT NULL AND r.lease_expires_at < ?`,
      )
      .all(nowIso) as Array<TaskRunRow & { task_title: string }>;

    if (stale.length === 0) return 0;

    const updateStmt = this.db.prepare(
      `UPDATE task_runs
       SET status = 'interrupted', error_code = 'lease_expired',
           error_message = '任务执行租约已过期（进程可能重启或心跳中断）',
           finished_at = ?
       WHERE id = ? AND status = 'running'`,
    );

    for (const row of stale) {
      const changed = updateStmt.run(nowIso, row.id);
      if (changed.changes > 0) {
        submitInboxItem(this.db, {
          kind: 'attention',
          title: `后台任务中断恢复: ${row.task_title}`,
          summary: `运行 ${row.id} 原持有租约 ${row.lease_owner ?? 'unknown'} 已于 ${row.lease_expires_at} 过期，已自动标记为 interrupted，请确认是否重新触发。`,
          actionType: 'task_attention',
          actionPayload: { taskId: row.task_id, runId: row.id },
          riskLevel: 'medium',
          idempotencyKey: `stale_lease_${row.id}`,
        });
        appendAuditLog(this.db, {
          actor: 'scheduler',
          runId: row.id,
          toolName: 'task_scheduler',
          actionType: 'recover_stale_lease',
          decision: 'allow',
          targetResource: row.task_id,
          outcome: 'interrupted',
          error: 'lease_expired',
        });
      }
    }

    return stale.length;
  }

  createTask(input: {
    title: string;
    goal: string;
    cronExpr?: string;
    timezone?: string;
    enabled?: boolean;
    ownerMode?: string;
  }): { task: TaskRow; schedule: ScheduleRow | null } {
    const taskId = `tsk_${nanoid(10)}`;
    const now = new Date();
    const nowIso = now.toISOString();
    const cleanCron = input.cronExpr?.trim() || undefined;
    const nextRun = cleanCron ? validateCronExpression(cleanCron, now) : null;

    const tx = this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO tasks (id, title, goal, owner_mode, status, checkpoint_json, source_event_ids_json, created_at, updated_at)
           VALUES (?, ?, ?, ?, 'active', NULL, '[]', ?, ?)`,
        )
        .run(
          taskId,
          input.title.trim(),
          input.goal.trim(),
          input.ownerMode ?? 'chief',
          nowIso,
          nowIso,
        );

      if (cleanCron && nextRun) {
        const scheduleId = `sch_${nanoid(10)}`;
        const enabled = input.enabled === false ? 0 : 1;
        this.db
          .prepare(
            `INSERT INTO schedules (id, task_id, cron_expr, timezone, enabled, next_run_at, last_run_at, last_status, failure_streak)
             VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, 0)`,
          )
          .run(
            scheduleId,
            taskId,
            cleanCron,
            input.timezone?.trim() || 'Local',
            enabled,
            nextRun.toISOString(),
          );
      }
    });
    tx();

    const task = this.db
      .prepare('SELECT * FROM tasks WHERE id = ?')
      .get(taskId) as TaskRow;
    const schedule =
      (this.db
        .prepare('SELECT * FROM schedules WHERE task_id = ?')
        .get(taskId) as ScheduleRow | undefined) ?? null;

    return { task, schedule };
  }

  listTasks(): TaskWithSchedule[] {
    const tasks = this.db
      .prepare('SELECT * FROM tasks ORDER BY updated_at DESC')
      .all() as TaskRow[];
    return tasks.map((task) => {
      const schedule =
        (this.db
          .prepare('SELECT * FROM schedules WHERE task_id = ? LIMIT 1')
          .get(task.id) as ScheduleRow | undefined) ?? null;
      const latestRun =
        (this.db
          .prepare(
            'SELECT * FROM task_runs WHERE task_id = ? ORDER BY started_at DESC LIMIT 1',
          )
          .get(task.id) as TaskRunRow | undefined) ?? null;
      return { ...task, schedule, latestRun };
    });
  }

  getTask(taskId: string): TaskWithSchedule | null {
    const task = this.db
      .prepare('SELECT * FROM tasks WHERE id = ?')
      .get(taskId) as TaskRow | undefined;
    if (!task) return null;
    const schedule =
      (this.db
        .prepare('SELECT * FROM schedules WHERE task_id = ? LIMIT 1')
        .get(task.id) as ScheduleRow | undefined) ?? null;
    const latestRun =
      (this.db
        .prepare(
          'SELECT * FROM task_runs WHERE task_id = ? ORDER BY started_at DESC LIMIT 1',
        )
        .get(task.id) as TaskRunRow | undefined) ?? null;
    return { ...task, schedule, latestRun };
  }

  pauseTask(taskId: string): boolean {
    const nowIso = new Date().toISOString();
    const tx = this.db.transaction(() => {
      const res = this.db
        .prepare("UPDATE tasks SET status = 'paused', updated_at = ? WHERE id = ?")
        .run(nowIso, taskId);
      this.db
        .prepare('UPDATE schedules SET enabled = 0 WHERE task_id = ?')
        .run(taskId);
      return res.changes > 0;
    });
    return tx();
  }

  resumeTask(taskId: string): boolean {
    const now = new Date();
    const nowIso = now.toISOString();
    const schedule = this.db
      .prepare('SELECT * FROM schedules WHERE task_id = ? LIMIT 1')
      .get(taskId) as ScheduleRow | undefined;

    const nextRunIso = schedule
      ? validateCronExpression(schedule.cron_expr, now).toISOString()
      : null;

    const tx = this.db.transaction(() => {
      const res = this.db
        .prepare("UPDATE tasks SET status = 'active', updated_at = ? WHERE id = ?")
        .run(nowIso, taskId);
      if (schedule && nextRunIso) {
        this.db
          .prepare(
            'UPDATE schedules SET enabled = 1, next_run_at = ? WHERE id = ?',
          )
          .run(nextRunIso, schedule.id);
      }
      return res.changes > 0;
    });
    return tx();
  }

  deleteTask(taskId: string): boolean {
    const controller = this.activeAbortControllers.get(taskId);
    if (controller) {
      controller.abort();
    }
    const res = this.db.prepare('DELETE FROM tasks WHERE id = ?').run(taskId);
    return res.changes > 0;
  }

  listTaskRuns(taskId?: string, limit = 30): TaskRunRow[] {
    const safeLimit = Math.max(1, Math.min(200, Math.floor(limit)));
    if (taskId) {
      return this.db
        .prepare(
          'SELECT * FROM task_runs WHERE task_id = ? ORDER BY started_at DESC LIMIT ?',
        )
        .all(taskId, safeLimit) as TaskRunRow[];
    }
    return this.db
      .prepare('SELECT * FROM task_runs ORDER BY started_at DESC LIMIT ?')
      .all(safeLimit) as TaskRunRow[];
  }

  claimTaskRun(
    taskId: string,
    scheduleId: string | null,
    inputSnapshot: Record<string, unknown>,
  ): { task: TaskRow; run: TaskRunRow } {
    const now = new Date();
    const nowIso = now.toISOString();
    const expiresIso = new Date(now.getTime() + LEASE_TTL_MS).toISOString();
    const runId = `trun_${nanoid(12)}`;

    const tx = this.db.transaction(() => {
      const task = this.db
        .prepare('SELECT * FROM tasks WHERE id = ?')
        .get(taskId) as TaskRow | undefined;
      if (!task) {
        throw new TaskSchedulerError('task_not_found', `未找到任务 ${taskId}`);
      }

      // First expire any stale lease for this task inside the transaction
      this.db
        .prepare(
          `UPDATE task_runs
           SET status = 'interrupted', error_code = 'lease_expired',
               error_message = '租约已过期', finished_at = ?
           WHERE task_id = ? AND status = 'running' AND lease_expires_at < ?`,
        )
        .run(nowIso, taskId, nowIso);

      const active = this.db
        .prepare(
          "SELECT id, lease_owner FROM task_runs WHERE task_id = ? AND status = 'running' LIMIT 1",
        )
        .get(taskId) as { id: string; lease_owner: string | null } | undefined;
      if (active) {
        throw new TaskSchedulerError(
          'task_already_running',
          `任务 ${task.title} 当前已由 ${active.lease_owner ?? 'worker'} 持有租约运行中 (${active.id})`,
        );
      }

      this.db
        .prepare(
          `INSERT INTO task_runs (
            id, task_id, schedule_id, status, lease_owner, lease_expires_at,
            heartbeat_at, input_snapshot_json, result_summary, error_code,
            error_message, started_at, finished_at
          ) VALUES (?, ?, ?, 'running', ?, ?, ?, ?, NULL, NULL, NULL, ?, NULL)`,
        )
        .run(
          runId,
          taskId,
          scheduleId,
          this.leaseOwner,
          expiresIso,
          nowIso,
          JSON.stringify(inputSnapshot),
          nowIso,
        );

      return {
        task,
        run: this.db
          .prepare('SELECT * FROM task_runs WHERE id = ?')
          .get(runId) as TaskRunRow,
      };
    });

    return tx();
  }

  private renewLease(runId: string): void {
    const now = new Date();
    const nowIso = now.toISOString();
    const expiresIso = new Date(now.getTime() + LEASE_TTL_MS).toISOString();
    this.db
      .prepare(
        `UPDATE task_runs
         SET heartbeat_at = ?, lease_expires_at = ?
         WHERE id = ? AND status = 'running' AND lease_owner = ?`,
      )
      .run(nowIso, expiresIso, runId, this.leaseOwner);
  }

  private appendDailyBriefing(taskTitle: string, summary: string): void {
    const today = new Date().toISOString().slice(0, 10);
    const relPath = `daily/${today}.md`;
    const fullPath = path.join(this.paths.workspaceDir, 'daily', `${today}.md`);
    const entry = `\n### ${new Date().toLocaleTimeString()} · ${taskTitle}\n\n${summary.trim()}\n`;

    const existing = fs.existsSync(fullPath)
      ? fs.readFileSync(fullPath, 'utf8')
      : `# 每日简报 (${today})\n`;
    const next = `${existing.trimEnd()}\n${entry}`;

    this.memory?.markInternalWrite(relPath);
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    fs.writeFileSync(fullPath, next, 'utf8');
    this.memory?.syncSingleFile(relPath);
  }

  async runTaskNow(
    taskId: string,
    triggerSource: 'manual' | 'schedule' = 'manual',
    scheduleId: string | null = null,
  ): Promise<TaskRunRow> {
    const claimed = this.claimTaskRun(taskId, scheduleId, {
      triggerSource,
      triggeredAt: new Date().toISOString(),
    });
    const { task, run } = claimed;
    const controller = new AbortController();
    this.activeAbortControllers.set(taskId, controller);

    const heartbeat = setInterval(() => {
      this.renewLease(run.id);
    }, HEARTBEAT_INTERVAL_MS);
    heartbeat.unref?.();

    const rawEventId = appendRawEvent(this.db, {
      source: 'scheduler',
      externalId: run.id,
      payload: {
        taskId: task.id,
        title: task.title,
        triggerSource,
      },
    });

    try {
      const result: TaskExecutionResult = this.executor
        ? await this.executor({
            task,
            run,
            triggerSource,
            signal: controller.signal,
          })
        : {
            summary: `任务「${task.title}」已完成执行（未挂载模型执行器）。目标：${task.goal}`,
            checkpoint: { lastRunId: run.id, completedAt: new Date().toISOString() },
          };

      const finishedIso = new Date().toISOString();
      const sourceIds = [
        ...new Set([rawEventId, ...(result.sourceEventIds ?? [])]),
      ];

      this.db
        .prepare(
          `UPDATE task_runs
           SET status = 'completed', result_summary = ?, finished_at = ?, heartbeat_at = ?
           WHERE id = ?`,
        )
        .run(result.summary, finishedIso, finishedIso, run.id);

      this.db
        .prepare(
          `UPDATE tasks
           SET checkpoint_json = ?, source_event_ids_json = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(
          JSON.stringify(
            result.checkpoint ?? {
              lastRunId: run.id,
              lastCompletedAt: finishedIso,
            },
          ),
          JSON.stringify(sourceIds),
          finishedIso,
          task.id,
        );

      if (scheduleId) {
        const sch = this.db
          .prepare('SELECT cron_expr FROM schedules WHERE id = ?')
          .get(scheduleId) as { cron_expr: string } | undefined;
        const nextRun = sch
          ? validateCronExpression(sch.cron_expr, new Date()).toISOString()
          : null;
        this.db
          .prepare(
            `UPDATE schedules
             SET last_run_at = ?, last_status = 'completed', failure_streak = 0,
                 next_run_at = COALESCE(?, next_run_at)
             WHERE id = ?`,
          )
          .run(finishedIso, nextRun, scheduleId);
      }

      try {
        this.appendDailyBriefing(task.title, result.summary);
      } catch {
        // Keep task run completed even if daily file write fails
      }

      submitInboxItem(this.db, {
        kind: 'briefing',
        title: `简报: ${task.title}`,
        summary: result.summary,
        actionType: 'task_briefing',
        actionPayload: {
          taskId: task.id,
          runId: run.id,
          sourceEventIds: sourceIds,
        },
        riskLevel: 'low',
        idempotencyKey: `briefing_${run.id}`,
      });

      appendAuditLog(this.db, {
        actor: 'scheduler',
        runId: run.id,
        toolName: 'task_runner',
        actionType: 'task_run',
        decision: 'allow',
        idempotencyKey: run.id,
        targetResource: task.id,
        inputSummary: `${triggerSource}:${task.title}`,
        outcome: 'completed',
      });
    } catch (error) {
      const finishedIso = new Date().toISOString();
      const errMsg = error instanceof Error ? error.message : String(error);
      this.db
        .prepare(
          `UPDATE task_runs
           SET status = 'failed', error_code = 'execution_error',
               error_message = ?, finished_at = ?, heartbeat_at = ?
           WHERE id = ?`,
        )
        .run(errMsg, finishedIso, finishedIso, run.id);

      if (scheduleId) {
        const sch = this.db
          .prepare('SELECT cron_expr FROM schedules WHERE id = ?')
          .get(scheduleId) as { cron_expr: string } | undefined;
        const nextRun = sch
          ? validateCronExpression(sch.cron_expr, new Date()).toISOString()
          : null;
        this.db
          .prepare(
            `UPDATE schedules
             SET last_run_at = ?, last_status = 'failed',
                 failure_streak = failure_streak + 1,
                 next_run_at = COALESCE(?, next_run_at)
             WHERE id = ?`,
          )
          .run(finishedIso, nextRun, scheduleId);
      }

      submitInboxItem(this.db, {
        kind: 'attention',
        title: `任务执行失败: ${task.title}`,
        summary: `运行 ${run.id} 失败: ${errMsg}`,
        actionType: 'task_attention',
        actionPayload: { taskId: task.id, runId: run.id, error: errMsg },
        riskLevel: 'medium',
        idempotencyKey: `task_fail_${run.id}`,
      });

      appendAuditLog(this.db, {
        actor: 'scheduler',
        runId: run.id,
        toolName: 'task_runner',
        actionType: 'task_run',
        decision: 'allow',
        idempotencyKey: run.id,
        targetResource: task.id,
        outcome: 'failed',
        error: errMsg,
      });
    } finally {
      clearInterval(heartbeat);
      this.activeAbortControllers.delete(taskId);
    }

    return this.db
      .prepare('SELECT * FROM task_runs WHERE id = ?')
      .get(run.id) as TaskRunRow;
  }

  async tick(): Promise<number> {
    this.recoverStaleLeases();

    const activeCount = (
      this.db
        .prepare("SELECT COUNT(*) AS count FROM task_runs WHERE status = 'running'")
        .get() as { count: number }
    ).count;
    if (activeCount >= MAX_CONCURRENT_RUNS) {
      return 0;
    }

    const nowIso = new Date().toISOString();
    const dueSchedules = this.db
      .prepare(
        `SELECT s.*
         FROM schedules s
         JOIN tasks t ON t.id = s.task_id
         WHERE s.enabled = 1 AND t.status = 'active'
           AND s.next_run_at IS NOT NULL AND s.next_run_at <= ?
         ORDER BY s.next_run_at ASC
         LIMIT ?`,
      )
      .all(nowIso, MAX_CONCURRENT_RUNS - activeCount) as ScheduleRow[];

    let launched = 0;
    for (const sch of dueSchedules) {
      launched += 1;
      void this.runTaskNow(sch.task_id, 'schedule', sch.id).catch(() => undefined);
    }
    return launched;
  }

  start(tickIntervalMs = 15_000): void {
    if (this.running) return;
    this.running = true;
    this.recoverStaleLeases();
    this.tickTimer = setInterval(() => {
      void this.tick();
    }, tickIntervalMs);
    this.tickTimer.unref?.();
  }

  stop(): void {
    this.running = false;
    if (this.tickTimer) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
    for (const controller of this.activeAbortControllers.values()) {
      controller.abort();
    }
    this.activeAbortControllers.clear();
  }

  getStats() {
    const totalTasks = (
      this.db.prepare('SELECT COUNT(*) AS count FROM tasks').get() as {
        count: number;
      }
    ).count;
    const activeSchedules = (
      this.db
        .prepare('SELECT COUNT(*) AS count FROM schedules WHERE enabled = 1')
        .get() as { count: number }
    ).count;
    const runningRuns = (
      this.db
        .prepare("SELECT COUNT(*) AS count FROM task_runs WHERE status = 'running'")
        .get() as { count: number }
    ).count;
    return {
      running: this.running,
      totalTasks,
      activeSchedules,
      runningRuns,
      leaseOwner: this.leaseOwner,
    };
  }
}
