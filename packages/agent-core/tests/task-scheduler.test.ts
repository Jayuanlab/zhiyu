import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  MemoryService,
  TaskSchedulerError,
  TaskSchedulerService,
  ensureWorkspaceInitialized,
  listInboxItems,
  openZhiyuDatabase,
  resolveDataPaths,
  validateCronExpression,
  type DataPaths,
  type ZhiyuDatabase,
} from '../src/index';

describe('Phase 3 TaskSchedulerService', () => {
  let tmpDir: string;
  let paths: DataPaths;
  let db: ZhiyuDatabase;
  let memory: MemoryService;
  let scheduler: TaskSchedulerService;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zhiyu-sched-'));
    paths = resolveDataPaths(tmpDir);
    ensureWorkspaceInitialized(paths);
    const opened = openZhiyuDatabase(paths.dbPath);
    db = opened.db;
    memory = new MemoryService(db, paths, Buffer.alloc(32, 3), {
      ftsEnabled: opened.ftsEnabled,
      vecEnabled: opened.vecEnabled,
    });
    scheduler = new TaskSchedulerService(db, paths, {
      memoryService: memory,
      leaseOwner: 'test_worker_1',
    });
  });

  afterEach(() => {
    scheduler.stop();
    memory.stopWatcher();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('validates cron expressions and creates scheduled tasks with next_run_at', () => {
    expect(() => validateCronExpression('invalid cron')).toThrow(
      TaskSchedulerError,
    );

    const { task, schedule } = scheduler.createTask({
      title: '每日简报',
      goal: '汇总今天的关键研究与待办',
      cronExpr: '0 9 * * *',
    });

    expect(task.status).toBe('active');
    expect(schedule).not.toBeNull();
    expect(schedule!.enabled).toBe(1);
    expect(schedule!.next_run_at).toBeTruthy();

    expect(scheduler.pauseTask(task.id)).toBe(true);
    expect(scheduler.getTask(task.id)!.status).toBe('paused');
    expect(scheduler.getTask(task.id)!.schedule!.enabled).toBe(0);

    expect(scheduler.resumeTask(task.id)).toBe(true);
    expect(scheduler.getTask(task.id)!.status).toBe('active');
    expect(scheduler.getTask(task.id)!.schedule!.enabled).toBe(1);
  });

  it('prevents concurrent duplicate runs using execution leases', async () => {
    const { task } = scheduler.createTask({
      title: '并发防重测试',
      goal: '测试执行租约互斥',
    });

    let releaseRun!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseRun = resolve;
    });

    scheduler.setExecutor(async () => {
      await gate;
      return { summary: 'done after gate' };
    });

    const firstRunPromise = scheduler.runTaskNow(task.id, 'manual');
    await new Promise((r) => setTimeout(r, 20));

    await expect(scheduler.runTaskNow(task.id, 'manual')).rejects.toMatchObject({
      code: 'task_already_running',
    });

    releaseRun();
    const completed = await firstRunPromise;
    expect(completed.status).toBe('completed');
    expect(completed.result_summary).toBe('done after gate');
  });

  it('recovers stale expired leases on startup and submits attention item to inbox', () => {
    const { task } = scheduler.createTask({
      title: '崩溃遗留任务',
      goal: '模拟进程崩溃未释放租约',
    });

    const past = new Date(Date.now() - 120_000).toISOString();
    db.prepare(
      `INSERT INTO task_runs (
        id, task_id, schedule_id, status, lease_owner, lease_expires_at,
        heartbeat_at, input_snapshot_json, started_at
      ) VALUES ('trun_stale_1', ?, NULL, 'running', 'dead_worker', ?, ?, '{}', ?)`,
    ).run(task.id, past, past, past);

    const recovered = scheduler.recoverStaleLeases();
    expect(recovered).toBe(1);

    const runRow = scheduler.listTaskRuns(task.id, 5)[0];
    expect(runRow.status).toBe('interrupted');
    expect(runRow.error_code).toBe('lease_expired');

    const inbox = listInboxItems(db, { kind: 'attention' });
    expect(inbox.length).toBe(1);
    expect(inbox[0].title).toContain('崩溃遗留任务');
  });

  it('writes daily briefing & inbox briefing on success and increments failure_streak on error', async () => {
    const { task, schedule } = scheduler.createTask({
      title: '研究追踪',
      goal: '检查每日动态',
      cronExpr: '0 * * * *',
    });

    scheduler.setExecutor(async () => ({
      summary: '今日研究简报：发现 2 项关键进展',
      checkpoint: { step: 'ok' },
    }));

    const okRun = await scheduler.runTaskNow(task.id, 'schedule', schedule!.id);
    expect(okRun.status).toBe('completed');

    const today = new Date().toISOString().slice(0, 10);
    const dailyFile = path.join(paths.workspaceDir, 'daily', `${today}.md`);
    expect(fs.existsSync(dailyFile)).toBe(true);
    expect(fs.readFileSync(dailyFile, 'utf8')).toContain('发现 2 项关键进展');

    const briefings = listInboxItems(db, { kind: 'briefing' });
    expect(briefings.length).toBe(1);
    expect(briefings[0].summary).toContain('发现 2 项关键进展');

    // Now simulate failure and verify failure_streak increments
    scheduler.setExecutor(async () => {
      throw new Error('upstream_timeout');
    });
    const failRun = await scheduler.runTaskNow(task.id, 'schedule', schedule!.id);
    expect(failRun.status).toBe('failed');
    expect(scheduler.getTask(task.id)!.schedule!.failure_streak).toBe(1);
    expect(listInboxItems(db, { kind: 'attention' }).length).toBe(1);
  });
});
