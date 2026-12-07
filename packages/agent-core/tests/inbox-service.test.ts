import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  InboxError,
  addPolicyRule,
  ensureWorkspaceInitialized,
  listAuditLogs,
  openZhiyuDatabase,
  resolveDataPaths,
  resolveInboxItem,
  submitInboxItem,
  type DataPaths,
  type ZhiyuDatabase,
} from '../src/index';

describe('Inbox Service', () => {
  let tmpDir: string;
  let paths: DataPaths;
  let db: ZhiyuDatabase;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zhiyu-inbox-'));
    paths = resolveDataPaths(tmpDir);
    ensureWorkspaceInitialized(paths);
    db = openZhiyuDatabase(paths.dbPath).db;
  });

  afterEach(() => {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('deduplicates submissions sharing the same idempotencyKey', () => {
    const first = submitInboxItem(db, {
      kind: 'approval',
      title: 'Test action',
      summary: 'Summary',
      actionType: 'workspace_write',
      actionPayload: { path: path.join(tmpDir, 'out.txt'), content: 'hi' },
      riskLevel: 'high',
      idempotencyKey: 'key-123',
    });
    const second = submitInboxItem(db, {
      kind: 'approval',
      title: 'Test action',
      summary: 'Summary',
      actionType: 'workspace_write',
      actionPayload: { path: path.join(tmpDir, 'out.txt'), content: 'hi' },
      riskLevel: 'high',
      idempotencyKey: 'key-123',
    });

    expect(first.deduplicated).toBe(false);
    expect(second.deduplicated).toBe(true);
    expect(second.item.id).toBe(first.item.id);
  });

  it('prevents double-approval and executes side effect at most once', async () => {
    const { item } = submitInboxItem(db, {
      kind: 'approval',
      title: 'Write outside',
      summary: 'Needs approval',
      actionType: 'workspace_write',
      actionPayload: { path: path.join(tmpDir, 'outside.txt'), content: 'ok' },
      riskLevel: 'high',
      idempotencyKey: 'once-only-1',
    });

    let execCount = 0;
    const resolved = await resolveInboxItem(db, {
      id: item.id,
      resolution: 'approve',
      workspaceDir: paths.workspaceDir,
      dataDir: paths.dataDir,
      executor: async () => {
        execCount += 1;
        return { done: true };
      },
    });
    expect(resolved.status).toBe('executed');
    expect(execCount).toBe(1);

    await expect(
      resolveInboxItem(db, {
        id: item.id,
        resolution: 'approve',
        workspaceDir: paths.workspaceDir,
        dataDir: paths.dataDir,
        executor: async () => {
          execCount += 1;
          return { done: true };
        },
      }),
    ).rejects.toThrow(InboxError);
    expect(execCount).toBe(1);
  });

  it('marks expired items as expired without executing', async () => {
    const { item } = submitInboxItem(db, {
      kind: 'approval',
      title: 'Expired item',
      summary: 'Expired',
      actionType: 'workspace_write',
      actionPayload: { path: path.join(tmpDir, 'x.txt'), content: 'x' },
      riskLevel: 'high',
      idempotencyKey: 'exp-1',
      expiresInMs: -1000,
    });

    let executed = false;
    const resolved = await resolveInboxItem(db, {
      id: item.id,
      resolution: 'approve',
      workspaceDir: paths.workspaceDir,
      dataDir: paths.dataDir,
      executor: () => {
        executed = true;
      },
    });
    expect(resolved.status).toBe('expired');
    expect(executed).toBe(false);
  });

  it('re-validates policy on approval and blocks if a deny rule was added later', async () => {
    const target = path.join(tmpDir, 'later-denied.txt');
    const { item } = submitInboxItem(db, {
      kind: 'approval',
      title: 'Write file',
      summary: 'Pending',
      actionType: 'workspace_write',
      actionPayload: { path: target, content: 'blocked' },
      riskLevel: 'high',
      idempotencyKey: 'reval-1',
    });

    addPolicyRule(db, {
      effect: 'deny',
      actionPattern: 'workspace_write',
      resourcePattern: '*/later-denied.txt',
      priority: 1,
      reason: 'Now explicitly forbidden',
    });

    let executed = false;
    await expect(
      resolveInboxItem(db, {
        id: item.id,
        resolution: 'approve',
        workspaceDir: paths.workspaceDir,
        dataDir: paths.dataDir,
        executor: () => {
          executed = true;
        },
      }),
    ).rejects.toMatchObject({ code: 'policy_denied_on_revalidation' });

    expect(executed).toBe(false);
    const audits = listAuditLogs(db, 10);
    expect(audits.some((a) => a.outcome === 'blocked_on_revalidation')).toBe(
      true,
    );
  });
});
