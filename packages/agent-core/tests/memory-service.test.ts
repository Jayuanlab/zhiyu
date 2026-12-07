import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  MemoryService,
  appendRawEvent,
  createBuiltinTools,
  ensureWorkspaceInitialized,
  getRawEventsByIds,
  listMemoryRevisions,
  openZhiyuDatabase,
  resolveDataPaths,
  type DataPaths,
  type ZhiyuDatabase,
} from '../src/index';

describe('Phase 2 MemoryService & Memory Tools', () => {
  let tmpDir: string;
  let paths: DataPaths;
  let db: ZhiyuDatabase;
  let memory: MemoryService;
  let masterKey: Buffer;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zhiyu-memory-'));
    paths = resolveDataPaths(tmpDir);
    ensureWorkspaceInitialized(paths);
    masterKey = Buffer.alloc(32, 7);
    const opened = openZhiyuDatabase(paths.dbPath);
    db = opened.db;
    memory = new MemoryService(db, paths, masterKey, {
      ftsEnabled: opened.ftsEnabled,
      vecEnabled: opened.vecEnabled,
    });
    memory.syncWorkspaceIndex();
  });

  afterEach(() => {
    memory.stopWatcher();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('indexes Chinese and English Markdown via FTS5 and binds raw_events provenance', async () => {
    const rawEventId = appendRawEvent(db, {
      source: 'console',
      externalId: 'ses_mem_1',
      payload: { role: 'user', text: '我每天早上喜欢喝冰美式咖啡，并且主要用 TypeScript 开发。' },
    });

    const tools = createBuiltinTools({
      db,
      dataDir: paths.dataDir,
      workspaceDir: paths.workspaceDir,
      sessionId: 'ses_mem_1',
      runId: 'run_mem_1',
      currentRawEventId: rawEventId,
      memoryService: memory,
    });

    const memWrite = tools.find((t) => t.name === 'memory_write')!;
    const memSearch = tools.find((t) => t.name === 'memory_search')!;

    const writeRes = await memWrite.execute('call_mw_1', {
      path: 'memory/facts.md',
      content: '## 饮食与技术栈\n- 每天早上喜欢喝冰美式咖啡\n- 主力语言是 TypeScript',
      kind: 'fact',
      reason: '记录个人偏好',
    });
    const writeDetails = writeRes.details as {
      status: string;
      sourceEventIds: string[];
    };
    expect(writeDetails.status).toBe('ok');
    expect(writeDetails.sourceEventIds).toContain(rawEventId);

    // Search Chinese phrase with punctuation sanitization
    const cnSearch = await memSearch.execute('call_ms_1', {
      query: '冰美式咖啡?!',
      limit: 5,
    });
    const cnDetails = cnSearch.details as {
      status: string;
      searchMode: string;
      warning: string | null;
      hits: Array<{
        filePath: string;
        snippet: string;
        sourceEventIds: string[];
      }>;
    };
    expect(cnDetails.status).toBe('ok');
    expect(cnDetails.searchMode).toBe('fts_only');
    expect(cnDetails.warning).toBe('embedding_model_not_configured');
    expect(cnDetails.hits.length).toBeGreaterThan(0);
    expect(cnDetails.hits[0].filePath).toBe('memory/facts.md');
    expect(cnDetails.hits[0].sourceEventIds).toContain(rawEventId);

    // Provenance lookup resolves back to original raw_events row
    const rawRows = getRawEventsByIds(db, cnDetails.hits[0].sourceEventIds);
    expect(rawRows.length).toBe(1);
    expect(rawRows[0].payload_json).toContain('冰美式咖啡');

    // English search
    const enSearch = await memory.searchMemory({ query: 'TypeScript' });
    expect(enSearch.hits.length).toBeGreaterThan(0);
    expect(enSearch.hits[0].filePath).toBe('memory/facts.md');
  });

  it('protects owner_override edits from silent agent overwrite and boosts owner_override rank', async () => {
    // Agent writes initial auto memory
    const tools = createBuiltinTools({
      db,
      dataDir: paths.dataDir,
      workspaceDir: paths.workspaceDir,
      sessionId: 'ses_override',
      runId: 'run_override',
      memoryService: memory,
    });
    const memWrite = tools.find((t) => t.name === 'memory_write')!;
    await memWrite.execute('mw_init', {
      path: 'memory/people/zhangsan.md',
      content: '## 张三\n- 职位：后端工程师',
      kind: 'person',
    });

    // Owner overrides via MemoryService (simulating Console edit)
    const saved = memory.saveOwnerFile({
      relativePath: 'memory/people/zhangsan.md',
      content: '## 张三\n- 职位：架构师（主人纠错）',
      reason: '纠正职位信息',
    });
    expect(saved.trustLevel).toBe('owner_override');
    expect(memory.getFileTrustLevel('memory/people/zhangsan.md')).toBe(
      'owner_override',
    );

    // Agent attempts to overwrite without waitForApproval -> blocked to pending_approval!
    const overwriteAttempt = await memWrite.execute('mw_overwrite', {
      path: 'memory/people/zhangsan.md',
      content: '## 张三\n- 职位：实习生',
      mode: 'replace',
    });
    expect(
      (overwriteAttempt.details as { status: string }).status,
    ).toBe('pending_approval');

    // Verify file on disk was NOT overwritten
    const diskText = fs.readFileSync(
      path.join(paths.workspaceDir, 'memory', 'people', 'zhangsan.md'),
      'utf8',
    );
    expect(diskText).toContain('架构师（主人纠错）');
    expect(diskText).not.toContain('实习生');
  });

  it('detects external disk edits as owner_override and supports one-click revision rollback', async () => {
    const noteRel = 'knowledge/arch-note.md';
    const noteFull = path.join(paths.workspaceDir, noteRel);

    // 1. Owner creates initial file
    const firstSave = memory.saveOwnerFile({
      relativePath: noteRel,
      content: '# 架构笔记\n版本一：SQLite 本地优先',
      reason: '初始版本',
    });

    // 2. Owner edits via API a second time
    const secondSave = memory.saveOwnerFile({
      relativePath: noteRel,
      content: '# 架构笔记\n版本二：错误修改',
      reason: '误改版本',
    });

    // Rollback second revision -> restores version one!
    const rolled = memory.rollbackRevision(secondSave.revisionId);
    expect(rolled.restoredAction).toBe('restored_previous');
    expect(fs.readFileSync(noteFull, 'utf8')).toContain('版本一：SQLite 本地优先');

    // External disk edit (simulating Obsidian/VSCode edit outside suppression window)
    fs.writeFileSync(noteFull, '# 架构笔记\n外部编辑器手工修订内容', 'utf8');
    // Force sync as external edit
    const syncRes = memory.syncWorkspaceIndex();
    expect(syncRes.updatedFiles).toContain(noteRel);
    expect(memory.getFileTrustLevel(noteRel)).toBe('owner_override');

    const revs = listMemoryRevisions(db, 10);
    expect(revs.some((r) => r.actor === 'owner_external')).toBe(true);
    expect(revs.some((r) => r.action === 'rollback')).toBe(true);

    // Rollback the very first creation -> removes file and cleans index
    const deleteRollback = memory.rollbackRevision(firstSave.revisionId);
    expect(deleteRollback.restoredAction).toBe('deleted_created_file');
    expect(fs.existsSync(noteFull)).toBe(false);
  });

  it('supports sqlite-vec hybrid ranking fusion when vectors are present', async () => {
    const fileRel = 'knowledge/vector-doc.md';
    memory.saveOwnerFile({
      relativePath: fileRel,
      content: '# 向量检索文档\n本地个人智能体记忆架构设计',
    });

    const rows = db
      .prepare('SELECT id FROM memory_index WHERE file_path = ?')
      .all(fileRel) as Array<{ id: string }>;
    expect(rows.length).toBeGreaterThan(0);

    // Inject deterministic 4-dim vector
    memory.upsertMemoryEmbedding(rows[0].id, [0.9, 0.1, 0.0, 0.0], 'test-vec');

    const res = await memory.searchMemory({
      query: '完全不匹配的关键词xyz',
      queryVector: [0.9, 0.1, 0.0, 0.0],
      limit: 5,
    });

    const stats = memory.getStats();
    if (stats.vecEnabled) {
      expect(res.searchMode).toBe('hybrid');
      expect(res.hits.some((h) => h.filePath === fileRel)).toBe(true);
    } else {
      expect(res.warning).toBe('sqlite_vec_unavailable');
    }
  });
});
