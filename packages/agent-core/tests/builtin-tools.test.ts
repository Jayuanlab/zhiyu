import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  addPolicyRule,
  createBuiltinTools,
  ensureWorkspaceInitialized,
  executeApprovedInboxAction,
  listAuditLogs,
  listInboxItems,
  listMemoryRevisions,
  openZhiyuDatabase,
  resolveDataPaths,
  resolveInboxItem,
  type DataPaths,
  type InboxItemRow,
  type ZhiyuDatabase,
} from '../src/index';

describe('Builtin Tools & Approval Flow', () => {
  let tmpDir: string;
  let paths: DataPaths;
  let db: ZhiyuDatabase;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zhiyu-tools-'));
    paths = resolveDataPaths(tmpDir);
    ensureWorkspaceInitialized(paths);
    db = openZhiyuDatabase(paths.dbPath).db;
  });

  afterEach(() => {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('writes inside workspace directly with memory_revisions snapshot and audit log', async () => {
    const tools = createBuiltinTools({
      db,
      dataDir: paths.dataDir,
      workspaceDir: paths.workspaceDir,
      sessionId: 'ses_test',
      runId: 'run_test',
    });
    const writeTool = tools.find((t) => t.name === 'workspace_write')!;

    const res = await writeTool.execute('call_1', {
      path: 'daily/2026-12-06.md',
      content: '# 今日记录\n- 完成 Phase 1 搭建\n',
      reason: '日常记录',
    });
    const details = res.details as { status: string; path: string };
    expect(details.status).toBe('ok');
    expect(fs.existsSync(details.path)).toBe(true);

    const revisions = listMemoryRevisions(db, 10);
    expect(revisions.length).toBe(1);
    expect(revisions[0].action).toBe('create');
    expect(revisions[0].after_snapshot).toContain('完成 Phase 1 搭建');

    const audits = listAuditLogs(db, 10);
    expect(audits[0].decision).toBe('allow');
    expect(audits[0].outcome).toBe('ok');
  });

  it('queues IDENTITY.md and outside-workspace writes to inbox without touching disk until approved', async () => {
    const outsideTarget = path.join(tmpDir, 'outside-secret.txt');
    const tools = createBuiltinTools({
      db,
      dataDir: paths.dataDir,
      workspaceDir: paths.workspaceDir,
      sessionId: 'ses_test',
      runId: 'run_test',
    });
    const writeTool = tools.find((t) => t.name === 'workspace_write')!;

    const res = await writeTool.execute('call_2', {
      path: outsideTarget,
      content: 'approved content',
      reason: 'test outside approval',
    });
    const details = res.details as { status: string; inboxItemId: string };
    expect(details.status).toBe('pending_approval');
    expect(fs.existsSync(outsideTarget)).toBe(false);

    const pending = listInboxItems(db, { status: 'pending' });
    expect(pending.length).toBe(1);
    expect(pending[0].id).toBe(details.inboxItemId);

    const executed = await resolveInboxItem(db, {
      id: details.inboxItemId,
      resolution: 'approve',
      workspaceDir: paths.workspaceDir,
      dataDir: paths.dataDir,
      executor: (item) =>
        executeApprovedInboxAction(
          { db, workspaceDir: paths.workspaceDir },
          item,
        ),
    });
    expect(executed.status).toBe('executed');
    expect(fs.readFileSync(outsideTarget, 'utf8')).toBe('approved content');
  });

  it('blocks reading sensitive daemon files immediately and audits denial', async () => {
    const tools = createBuiltinTools({
      db,
      dataDir: paths.dataDir,
      workspaceDir: paths.workspaceDir,
      sessionId: 'ses_test',
      runId: 'run_test',
    });
    const readTool = tools.find((t) => t.name === 'workspace_read')!;

    const res = await readTool.execute('call_3', {
      path: paths.keyPath,
    });
    const details = res.details as { status: string };
    expect(details.status).toBe('denied');

    const audits = listAuditLogs(db, 10);
    expect(audits[0].decision).toBe('deny');
    expect(audits[0].outcome).toBe('blocked_by_policy');
  });

  it('pauses via waitForApproval and resumes with real output once approved or rejected', async () => {
    const outsideDir = path.join(tmpDir, 'desktop-sim');
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(path.join(outsideDir, 'notes.txt'), 'hello', 'utf8');

    const waiters = new Map<string, (item: InboxItemRow) => void>();
    const tools = createBuiltinTools({
      db,
      dataDir: paths.dataDir,
      workspaceDir: paths.workspaceDir,
      sessionId: 'ses_inline',
      runId: 'run_inline_1',
      getApprovalMode: () => 'ask',
      waitForApproval: (item) =>
        new Promise<InboxItemRow>((resolve) => {
          waiters.set(item.id, resolve);
        }),
    });

    const listTool = tools.find((t) => t.name === 'workspace_list')!;
    const shellTool = tools.find((t) => t.name === 'shell_exec')!;

    // Start outside list (pauses until approved)
    const listPromise = listTool.execute('call_list_1', { path: outsideDir });
    await new Promise((r) => setTimeout(r, 20));
    expect(waiters.size).toBe(1);
    const [pendingListId] = [...waiters.keys()];

    const approvedList = await resolveInboxItem(db, {
      id: pendingListId,
      resolution: 'approve',
      workspaceDir: paths.workspaceDir,
      dataDir: paths.dataDir,
      executor: (item) =>
        executeApprovedInboxAction(
          { db, workspaceDir: paths.workspaceDir },
          item,
        ),
    });
    waiters.get(pendingListId)!(approvedList);
    waiters.delete(pendingListId);

    const listResult = await listPromise;
    const listDetails = listResult.details as {
      status: string;
      approvedViaInbox: boolean;
      entries: Array<{ name: string; type: string }>;
    };
    expect(listDetails.status).toBe('ok');
    expect(listDetails.approvedViaInbox).toBe(true);
    expect(listDetails.entries.some((e) => e.name === 'notes.txt')).toBe(true);

    // Start mutating shell command and reject it
    const shellPromise = shellTool.execute('call_shell_1', {
      command: 'echo should-not-run',
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(waiters.size).toBe(1);
    const [pendingShellId] = [...waiters.keys()];

    const rejectedShell = await resolveInboxItem(db, {
      id: pendingShellId,
      resolution: 'reject',
      workspaceDir: paths.workspaceDir,
      dataDir: paths.dataDir,
    });
    waiters.get(pendingShellId)!(rejectedShell);
    waiters.delete(pendingShellId);

    const shellResult = await shellPromise;
    expect((shellResult.details as { status: string }).status).toBe('rejected');
  });

  it('skips confirm prompts in full_access mode while still enforcing immutable and DB deny rules', async () => {
    const outsideDir = path.join(tmpDir, 'desktop-full');
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(path.join(outsideDir, 'report.md'), 'content', 'utf8');

    addPolicyRule(db, {
      effect: 'deny',
      actionPattern: 'shell_exec',
      resourcePattern: 'echo forbidden*',
      priority: 1,
      reason: 'DB deny still beats full_access',
    });

    const tools = createBuiltinTools({
      db,
      dataDir: paths.dataDir,
      workspaceDir: paths.workspaceDir,
      sessionId: 'ses_full',
      runId: 'run_full_1',
      getApprovalMode: () => 'full_access',
    });

    const listTool = tools.find((t) => t.name === 'workspace_list')!;
    const readTool = tools.find((t) => t.name === 'workspace_read')!;
    const shellTool = tools.find((t) => t.name === 'shell_exec')!;

    // Outside workspace list executes directly without queuing inbox item
    const listRes = await listTool.execute('fa_1', { path: outsideDir });
    expect((listRes.details as { status: string }).status).toBe('ok');
    expect(listInboxItems(db, { status: 'pending' }).length).toBe(0);

    // Sensitive .master.key STILL denied in full_access
    const keyRes = await readTool.execute('fa_2', { path: paths.keyPath });
    expect((keyRes.details as { status: string }).status).toBe('denied');

    // Destructive shell STILL denied in full_access
    const rmRes = await shellTool.execute('fa_3', { command: 'rm -rf /' });
    expect((rmRes.details as { status: string }).status).toBe('denied');

    // Explicit DB deny STILL denied in full_access
    const dbDenyRes = await shellTool.execute('fa_4', {
      command: 'echo forbidden-action',
    });
    expect((dbDenyRes.details as { status: string }).status).toBe('denied');

    const audits = listAuditLogs(db, 10);
    expect(audits.some((a) => a.outcome === 'ok_full_access')).toBe(true);
  });

  it('aborts cleanly when signal aborts while waiting for approval', async () => {
    const outsideDir = path.join(tmpDir, 'abort-wait');
    fs.mkdirSync(outsideDir, { recursive: true });
    const controller = new AbortController();

    const tools = createBuiltinTools({
      db,
      dataDir: paths.dataDir,
      workspaceDir: paths.workspaceDir,
      sessionId: 'ses_abort',
      runId: 'run_abort_1',
      getApprovalMode: () => 'ask',
      waitForApproval: (_item, signal) =>
        new Promise<InboxItemRow>((_resolve, reject) => {
          signal?.addEventListener(
            'abort',
            () => {
              const err = new Error('Aborted');
              err.name = 'AbortError';
              reject(err);
            },
            { once: true },
          );
        }),
    });

    const listTool = tools.find((t) => t.name === 'workspace_list')!;
    const pendingPromise = listTool.execute(
      'abort_1',
      { path: outsideDir },
      controller.signal,
    );
    await new Promise((r) => setTimeout(r, 20));
    controller.abort();

    await expect(pendingPromise).rejects.toMatchObject({ name: 'AbortError' });
  });
});
