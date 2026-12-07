import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  addPolicyRule,
  ensureWorkspaceInitialized,
  evaluatePolicy,
  isInsideDirectory,
  openZhiyuDatabase,
  resolveDataPaths,
  type DataPaths,
  type ZhiyuDatabase,
} from '../src/index';

describe('Policy Engine', () => {
  let tmpDir: string;
  let paths: DataPaths;
  let db: ZhiyuDatabase;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zhiyu-policy-'));
    paths = resolveDataPaths(tmpDir);
    ensureWorkspaceInitialized(paths);
    db = openZhiyuDatabase(paths.dbPath).db;
  });

  afterEach(() => {
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('enforces immutable deny even if a DB allow rule tries to permit sensitive paths or actions', () => {
    addPolicyRule(db, {
      effect: 'allow',
      actionPattern: '*',
      resourcePattern: '*',
      priority: 1,
      reason: 'try to allow everything',
    });

    const masterKeyRead = evaluatePolicy(db, {
      actionType: 'workspace_read',
      toolName: 'workspace_read',
      resource: paths.keyPath,
      workspaceDir: paths.workspaceDir,
      dataDir: paths.dataDir,
    });
    expect(masterKeyRead.decision).toBe('deny');
    expect(masterKeyRead.immutable).toBe(true);

    const dbWrite = evaluatePolicy(db, {
      actionType: 'workspace_write',
      toolName: 'workspace_write',
      resource: paths.dbPath,
      workspaceDir: paths.workspaceDir,
      dataDir: paths.dataDir,
    });
    expect(dbWrite.decision).toBe('deny');
    expect(dbWrite.immutable).toBe(true);

    const sshRead = evaluatePolicy(db, {
      actionType: 'workspace_read',
      toolName: 'workspace_read',
      resource: path.join(os.homedir(), '.ssh', 'id_rsa'),
      workspaceDir: paths.workspaceDir,
      dataDir: paths.dataDir,
    });
    expect(sshRead.decision).toBe('deny');

    const destructiveShell = evaluatePolicy(db, {
      actionType: 'shell_exec',
      toolName: 'shell_exec',
      command: 'rm -rf /',
      workspaceDir: paths.workspaceDir,
      dataDir: paths.dataDir,
    });
    expect(destructiveShell.decision).toBe('deny');

    const financial = evaluatePolicy(db, {
      actionType: 'financial_trade',
      toolName: 'trade',
      workspaceDir: paths.workspaceDir,
      dataDir: paths.dataDir,
    });
    expect(financial.decision).toBe('deny');
  });

  it('ensures DB deny beats DB allow even when allow has lower priority number', () => {
    const target = path.join(paths.workspaceDir, 'memory', 'secret-note.md');
    addPolicyRule(db, {
      effect: 'allow',
      actionPattern: 'workspace_write',
      resourcePattern: '*',
      priority: 1,
      reason: 'broad allow',
    });
    addPolicyRule(db, {
      effect: 'deny',
      actionPattern: 'workspace_write',
      resourcePattern: '*/secret-note.md',
      priority: 500,
      reason: 'explicit deny beats allow',
    });

    const res = evaluatePolicy(db, {
      actionType: 'workspace_write',
      toolName: 'workspace_write',
      resource: target,
      workspaceDir: paths.workspaceDir,
      dataDir: paths.dataDir,
    });
    expect(res.decision).toBe('deny');
  });

  it('distinguishes workspace boundaries and traversal attempts', () => {
    const inside = path.join(paths.workspaceDir, 'daily', '2026-12-06.md');
    const escaped = path.resolve(paths.workspaceDir, '..', 'outside.txt');

    expect(isInsideDirectory(inside, paths.workspaceDir)).toBe(true);
    expect(isInsideDirectory(escaped, paths.workspaceDir)).toBe(false);

    const insideWrite = evaluatePolicy(db, {
      actionType: 'workspace_write',
      toolName: 'workspace_write',
      resource: inside,
      workspaceDir: paths.workspaceDir,
      dataDir: paths.dataDir,
    });
    expect(insideWrite.decision).toBe('allow');

    const identityWrite = evaluatePolicy(db, {
      actionType: 'workspace_write',
      toolName: 'workspace_write',
      resource: paths.identityPath,
      workspaceDir: paths.workspaceDir,
      dataDir: paths.dataDir,
    });
    expect(identityWrite.decision).toBe('confirm');

    const outsideWrite = evaluatePolicy(db, {
      actionType: 'workspace_write',
      toolName: 'workspace_write',
      resource: escaped,
      workspaceDir: paths.workspaceDir,
      dataDir: paths.dataDir,
    });
    expect(outsideWrite.decision).toBe('confirm');
  });

  it('allows safe readonly shell commands and gates mutating or chained commands', () => {
    const safeCmd = evaluatePolicy(db, {
      actionType: 'shell_exec',
      toolName: 'shell_exec',
      command: 'git status',
      workspaceDir: paths.workspaceDir,
      dataDir: paths.dataDir,
    });
    expect(safeCmd.decision).toBe('allow');

    const chainedCmd = evaluatePolicy(db, {
      actionType: 'shell_exec',
      toolName: 'shell_exec',
      command: 'git status; echo pwned',
      workspaceDir: paths.workspaceDir,
      dataDir: paths.dataDir,
    });
    expect(chainedCmd.decision).toBe('confirm');

    const mutatingCmd = evaluatePolicy(db, {
      actionType: 'shell_exec',
      toolName: 'shell_exec',
      command: 'npm install something',
      workspaceDir: paths.workspaceDir,
      dataDir: paths.dataDir,
    });
    expect(mutatingCmd.decision).toBe('confirm');
  });
});
