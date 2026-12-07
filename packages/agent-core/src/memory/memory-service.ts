import fs from 'node:fs';
import path from 'node:path';
import { nanoid } from 'nanoid';
import {
  appendAuditLog,
  appendRawEvent,
  type ZhiyuDatabase,
} from '../db/client';
import { isInsideDirectory, type DataPaths } from '../paths';
import {
  ensureVecTable,
  fetchEmbeddings,
  float32Buffer,
  queryVecTable,
  resolveEmbeddingConfig,
} from './embeddings';
import {
  buildSafeFtsMatchQuery,
  chunkMarkdownSections,
  inferMemoryKind,
  normalizeRelativePath,
  parseMemoryMarkdown,
  serializeMemoryMarkdown,
  sha256,
  tokenizeForFts,
  type MemoryKind,
  type MemoryTrustLevel,
} from './markdown';

export interface MemoryIndexRow {
  id: string;
  file_path: string;
  section_anchor: string;
  kind: MemoryKind;
  content_hash: string;
  summary: string;
  source_event_ids_json: string;
  confidence: number;
  trust_level: MemoryTrustLevel;
  valid_until: string | null;
  updated_at: string;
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

const TRUST_WEIGHT: Record<MemoryTrustLevel, number> = {
  owner_override: 1.45,
  verified: 1.2,
  auto: 1.0,
};

const INTERNAL_WRITE_SUPPRESSION_MS = 2500;

export class MemoryService {
  private readonly db: ZhiyuDatabase;
  private readonly paths: DataPaths;
  private readonly masterKey: Buffer;
  private readonly ftsEnabled: boolean;
  private readonly vecEnabled: boolean;
  private readonly recentInternalWrites = new Map<
    string,
    { at: number; hash?: string }
  >();
  private watcher: fs.FSWatcher | null = null;
  private watchTimers = new Map<string, NodeJS.Timeout>();

  constructor(
    db: ZhiyuDatabase,
    paths: DataPaths,
    masterKey: Buffer,
    capabilities: { ftsEnabled: boolean; vecEnabled: boolean },
  ) {
    this.db = db;
    this.paths = paths;
    this.masterKey = masterKey;
    this.ftsEnabled = capabilities.ftsEnabled;
    this.vecEnabled = capabilities.vecEnabled;
  }

  markInternalWrite(relativePath: string, contentHash?: string): void {
    const norm = normalizeRelativePath(relativePath);
    this.recentInternalWrites.set(norm, {
      at: Date.now(),
      hash: contentHash,
    });
  }

  private wasRecentlyWrittenInternally(
    relativePath: string,
    currentHash: string,
  ): boolean {
    const norm = normalizeRelativePath(relativePath);
    const entry = this.recentInternalWrites.get(norm);
    if (!entry) return false;
    if (Date.now() - entry.at > INTERNAL_WRITE_SUPPRESSION_MS) {
      this.recentInternalWrites.delete(norm);
      return false;
    }
    if (entry.hash && entry.hash !== currentHash) {
      return false;
    }
    return true;
  }

  private collectWorkspaceMarkdownPaths(): string[] {
    const results: string[] = [];
    const root = this.paths.workspaceDir;
    const walk = (dir: string) => {
      if (!fs.existsSync(dir)) return;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
        } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) {
          results.push(normalizeRelativePath(path.relative(root, full)));
        }
      }
    };
    walk(root);
    return results.sort();
  }

  getFileTrustLevel(relativePath: string): MemoryTrustLevel | null {
    const norm = normalizeRelativePath(relativePath);
    const rows = this.db
      .prepare('SELECT trust_level FROM memory_index WHERE file_path = ?')
      .all(norm) as Array<{ trust_level: MemoryTrustLevel }>;
    if (rows.length === 0) return null;
    if (rows.some((r) => r.trust_level === 'owner_override')) {
      return 'owner_override';
    }
    if (rows.some((r) => r.trust_level === 'verified')) {
      return 'verified';
    }
    return 'auto';
  }

  private removeFileFromIndex(relativePath: string): void {
    const norm = normalizeRelativePath(relativePath);
    const existing = this.db
      .prepare('SELECT id FROM memory_index WHERE file_path = ?')
      .all(norm) as Array<{ id: string }>;
    if (existing.length === 0) return;

    const tx = this.db.transaction(() => {
      if (this.ftsEnabled) {
        this.db.prepare('DELETE FROM memory_fts WHERE file_path = ?').run(norm);
      }
      for (const row of existing) {
        const vecMeta = this.db
          .prepare('SELECT dimensions FROM memory_vectors WHERE memory_id = ?')
          .get(row.id) as { dimensions: number } | undefined;
        if (vecMeta && this.vecEnabled) {
          const tbl = `memory_vec_d${vecMeta.dimensions}`;
          try {
            this.db.prepare(`DELETE FROM ${tbl} WHERE memory_id = ?`).run(row.id);
          } catch {
            // Ignore missing dimension table
          }
        }
        this.db.prepare('DELETE FROM memory_vectors WHERE memory_id = ?').run(row.id);
      }
      this.db.prepare('DELETE FROM memory_index WHERE file_path = ?').run(norm);
    });
    tx();
  }

  syncSingleFile(
    relativePath: string,
    opts?: {
      trustLevelOverride?: MemoryTrustLevel;
      sourceEventIds?: string[];
      kindOverride?: MemoryKind;
      validUntil?: string | null;
    },
  ): { memoryIds: string[]; contentHash: string } {
    const norm = normalizeRelativePath(relativePath);
    const fullPath = path.resolve(this.paths.workspaceDir, norm);
    if (!isInsideDirectory(fullPath, this.paths.workspaceDir)) {
      throw new Error('path_outside_workspace');
    }
    if (!fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) {
      this.removeFileFromIndex(norm);
      return { memoryIds: [], contentHash: '' };
    }

    const raw = fs.readFileSync(fullPath, 'utf8');
    const contentHash = sha256(raw);
    const parsed = parseMemoryMarkdown(raw, norm);
    const kind =
      opts?.kindOverride ?? parsed.frontmatter.kind ?? inferMemoryKind(norm);
    const existingTrust = this.getFileTrustLevel(norm);
    const trustLevel: MemoryTrustLevel =
      opts?.trustLevelOverride ??
      parsed.frontmatter.trust_level ??
      (existingTrust === 'owner_override' ? 'owner_override' : 'auto');

    const sourceIds = [
      ...new Set([
        ...(parsed.frontmatter.sources ?? []),
        ...(opts?.sourceEventIds ?? []),
      ]),
    ];
    const validUntil =
      opts?.validUntil !== undefined
        ? opts.validUntil
        : (parsed.frontmatter.valid_until ?? null);
    const chunks = chunkMarkdownSections(parsed.body);
    const now = new Date().toISOString();

    const memoryIds: string[] = [];
    const tx = this.db.transaction(() => {
      this.removeFileFromIndex(norm);
      const insertIndex = this.db.prepare(
        `INSERT INTO memory_index (
          id, file_path, section_anchor, kind, content_hash, summary,
          source_event_ids_json, confidence, trust_level, valid_until, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const insertFts = this.ftsEnabled
        ? this.db.prepare(
            `INSERT INTO memory_fts (memory_id, file_path, summary, content, cjk_tokens)
             VALUES (?, ?, ?, ?, ?)`,
          )
        : null;

      for (const chunk of chunks) {
        const memId = `mem_${nanoid(12)}`;
        memoryIds.push(memId);
        insertIndex.run(
          memId,
          norm,
          chunk.anchor,
          kind,
          contentHash,
          chunk.summary,
          JSON.stringify(sourceIds),
          trustLevel === 'owner_override' ? 1.0 : 0.85,
          trustLevel,
          validUntil,
          now,
        );
        if (insertFts) {
          insertFts.run(
            memId,
            norm,
            chunk.summary,
            chunk.content,
            tokenizeForFts(`${norm} ${chunk.summary} ${chunk.content}`),
          );
        }
      }
    });
    tx();

    return { memoryIds, contentHash };
  }

  async indexEmbeddingsForFile(relativePath: string): Promise<boolean> {
    if (!this.vecEnabled) return false;
    const config = resolveEmbeddingConfig(this.db, this.masterKey);
    if (!config) return false;

    const norm = normalizeRelativePath(relativePath);
    const fullPath = path.resolve(this.paths.workspaceDir, norm);
    if (!fs.existsSync(fullPath)) return false;

    const rows = this.db
      .prepare('SELECT id, section_anchor, summary FROM memory_index WHERE file_path = ? ORDER BY section_anchor ASC')
      .all(norm) as Array<{ id: string; section_anchor: string; summary: string }>;
    if (rows.length === 0) return false;

    const parsed = parseMemoryMarkdown(fs.readFileSync(fullPath, 'utf8'), norm);
    const chunks = chunkMarkdownSections(parsed.body);
    const texts = rows.map((row) => {
      const chunk = chunks.find((c) => c.anchor === row.section_anchor);
      return chunk?.content || row.summary;
    });

    try {
      const vectors = await fetchEmbeddings(config, texts);
      for (let i = 0; i < rows.length; i++) {
        if (vectors[i]) {
          this.upsertMemoryEmbedding(rows[i].id, vectors[i], config.modelId);
        }
      }
      return true;
    } catch {
      return false;
    }
  }

  upsertMemoryEmbedding(
    memoryId: string,
    vector: number[],
    modelId = 'custom',
  ): void {
    const dimensions = vector.length;
    if (dimensions === 0) return;
    const buf = float32Buffer(vector);
    const now = new Date().toISOString();

    const tx = this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO memory_vectors (memory_id, dimensions, embedding_blob, model_id, updated_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(memory_id) DO UPDATE SET
             dimensions = excluded.dimensions,
             embedding_blob = excluded.embedding_blob,
             model_id = excluded.model_id,
             updated_at = excluded.updated_at`,
        )
        .run(memoryId, dimensions, buf, modelId, now);

      if (this.vecEnabled) {
        const tableName = ensureVecTable(this.db, dimensions);
        this.db.prepare(`DELETE FROM ${tableName} WHERE memory_id = ?`).run(memoryId);
        this.db
          .prepare(`INSERT INTO ${tableName} (memory_id, embedding) VALUES (?, ?)`)
          .run(memoryId, buf);
      }
    });
    tx();
  }

  syncWorkspaceIndex(): {
    indexedFiles: number;
    indexedChunks: number;
    updatedFiles: string[];
    removedFiles: string[];
  } {
    const diskFiles = this.collectWorkspaceMarkdownPaths();
    const diskSet = new Set(diskFiles);

    const dbFiles = this.db
      .prepare('SELECT DISTINCT file_path, content_hash FROM memory_index')
      .all() as Array<{ file_path: string; content_hash: string }>;

    const removedFiles: string[] = [];
    for (const row of dbFiles) {
      if (!diskSet.has(row.file_path)) {
        this.removeFileFromIndex(row.file_path);
        removedFiles.push(row.file_path);
      }
    }

    const dbHashMap = new Map(dbFiles.map((r) => [r.file_path, r.content_hash]));
    const updatedFiles: string[] = [];

    for (const relPath of diskFiles) {
      const fullPath = path.resolve(this.paths.workspaceDir, relPath);
      const raw = fs.readFileSync(fullPath, 'utf8');
      const currentHash = sha256(raw);
      const prevHash = dbHashMap.get(relPath);

      if (!prevHash) {
        this.syncSingleFile(relPath);
        updatedFiles.push(relPath);
      } else if (prevHash !== currentHash) {
        const isInternal = this.wasRecentlyWrittenInternally(
          relPath,
          currentHash,
        );
        if (!isInternal) {
          // External human edit (e.g. Obsidian/VSCode) -> promote to owner_override
          this.db
            .prepare(
              `INSERT INTO memory_revisions (
                id, file_path, memory_id, actor, action, before_snapshot, after_snapshot,
                reason, source_event_ids_json, created_at
              ) VALUES (?, ?, NULL, 'owner_external', 'override', NULL, ?, '检测到工作区外部直接编辑，自动标记为主人纠错 (owner_override)', '[]', ?)`,
            )
            .run(`rev_${nanoid(12)}`, fullPath, raw, new Date().toISOString());
          this.syncSingleFile(relPath, { trustLevelOverride: 'owner_override' });
        } else {
          this.syncSingleFile(relPath);
        }
        updatedFiles.push(relPath);
      }
    }

    const totalChunks = (
      this.db.prepare('SELECT COUNT(*) AS count FROM memory_index').get() as {
        count: number;
      }
    ).count;

    return {
      indexedFiles: diskFiles.length,
      indexedChunks: totalChunks,
      updatedFiles,
      removedFiles,
    };
  }

  startWatcher(): void {
    if (this.watcher) return;
    try {
      this.watcher = fs.watch(
        this.paths.workspaceDir,
        { recursive: true },
        (_eventType, filename) => {
          if (!filename) return;
          const rel = normalizeRelativePath(String(filename));
          if (!rel.toLowerCase().endsWith('.md')) return;
          const existingTimer = this.watchTimers.get(rel);
          if (existingTimer) clearTimeout(existingTimer);
          const timer = setTimeout(() => {
            this.watchTimers.delete(rel);
            try {
              this.syncWorkspaceIndex();
            } catch {
              // Ignore transient file lock races while user edits
            }
          }, 300);
          this.watchTimers.set(rel, timer);
        },
      );
      this.watcher.on('error', () => {
        // Keep watcher errors non-fatal
      });
    } catch {
      // Some platforms do not support recursive watch
      this.watcher = null;
    }
  }

  stopWatcher(): void {
    for (const timer of this.watchTimers.values()) {
      clearTimeout(timer);
    }
    this.watchTimers.clear();
    if (this.watcher) {
      this.watcher.close();
      this.watcher = null;
    }
  }

  async searchMemory(input: {
    query: string;
    kind?: MemoryKind;
    limit?: number;
    includeExpired?: boolean;
    excludePaths?: string[];
    queryVector?: number[];
  }): Promise<MemorySearchResponse> {
    const query = input.query.trim();
    const limit = Math.max(1, Math.min(25, Math.floor(input.limit ?? 8)));
    const excludeSet = new Set(
      (input.excludePaths ?? []).map((p) => normalizeRelativePath(p)),
    );
    const nowIso = new Date().toISOString();

    if (!query) {
      return {
        query,
        searchMode: 'fts_only',
        warning: null,
        hits: [],
      };
    }

    const rrfScores = new Map<string, number>();
    const snippetById = new Map<string, string>();
    const rowById = new Map<string, MemoryIndexRow>();

    // 1. FTS5 search
    const ftsQuery = buildSafeFtsMatchQuery(query);
    if (this.ftsEnabled && ftsQuery) {
      try {
        const ftsRows = this.db
          .prepare(
            `SELECT m.*, f.content AS chunk_content, bm25(memory_fts) AS rank
             FROM memory_fts f
             JOIN memory_index m ON m.id = f.memory_id
             WHERE memory_fts MATCH ?
             ORDER BY rank
             LIMIT ?`,
          )
          .all(ftsQuery, limit * 4) as Array<
          MemoryIndexRow & { chunk_content: string; rank: number }
        >;

        let rankPos = 0;
        for (const row of ftsRows) {
          if (input.kind && row.kind !== input.kind) continue;
          if (excludeSet.has(row.file_path)) continue;
          if (!input.includeExpired && row.valid_until && row.valid_until < nowIso) {
            continue;
          }
          rankPos += 1;
          rowById.set(row.id, row);
          snippetById.set(row.id, row.chunk_content);
          rrfScores.set(
            row.id,
            (rrfScores.get(row.id) ?? 0) + 1 / (40 + rankPos),
          );
        }
      } catch {
        // Fallback to LIKE below
      }
    }

    // 1b. LIKE fallback if FTS yielded nothing
    if (rowById.size === 0) {
      const likeTerm = `%${query}%`;
      const rows = this.db
        .prepare(
          `SELECT * FROM memory_index
           WHERE summary LIKE ? OR file_path LIKE ?
           ORDER BY updated_at DESC
           LIMIT ?`,
        )
        .all(likeTerm, likeTerm, limit * 2) as MemoryIndexRow[];
      let pos = 0;
      for (const row of rows) {
        if (input.kind && row.kind !== input.kind) continue;
        if (excludeSet.has(row.file_path)) continue;
        if (!input.includeExpired && row.valid_until && row.valid_until < nowIso) {
          continue;
        }
        pos += 1;
        rowById.set(row.id, row);
        snippetById.set(row.id, row.summary);
        rrfScores.set(row.id, (rrfScores.get(row.id) ?? 0) + 1 / (60 + pos));
      }
    }

    // 2. Vector search via sqlite-vec (if available & embedding configured or queryVector passed)
    let searchMode: 'hybrid' | 'fts_only' = 'fts_only';
    let warning: string | null = null;

    if (this.vecEnabled) {
      let queryVec = input.queryVector;
      if (!queryVec) {
        const embConfig = resolveEmbeddingConfig(this.db, this.masterKey);
        if (!embConfig) {
          warning = 'embedding_model_not_configured';
        } else {
          try {
            const vectors = await fetchEmbeddings(embConfig, [query]);
            queryVec = vectors[0];
          } catch {
            warning = 'embedding_request_failed';
          }
        }
      }

      if (queryVec && queryVec.length > 0) {
        const vecHits = queryVecTable(
          this.db,
          queryVec.length,
          queryVec,
          limit * 4,
        );
        if (vecHits.length > 0) {
          searchMode = 'hybrid';
          let vecRank = 0;
          for (const vh of vecHits) {
            const row = this.db
              .prepare('SELECT * FROM memory_index WHERE id = ?')
              .get(vh.memoryId) as MemoryIndexRow | undefined;
            if (!row) continue;
            if (input.kind && row.kind !== input.kind) continue;
            if (excludeSet.has(row.file_path)) continue;
            if (!input.includeExpired && row.valid_until && row.valid_until < nowIso) {
              continue;
            }
            vecRank += 1;
            rowById.set(row.id, row);
            if (!snippetById.has(row.id)) {
              snippetById.set(row.id, row.summary);
            }
            rrfScores.set(
              row.id,
              (rrfScores.get(row.id) ?? 0) + 1 / (40 + vecRank),
            );
          }
        } else if (!warning) {
          // Vector model configured, no indexed vectors of that dimension yet
          searchMode = 'fts_only';
        }
      }
    } else {
      warning = 'sqlite_vec_unavailable';
    }

    // 3. Apply trust weights & sort
    const hits: MemorySearchHit[] = [];
    for (const [id, baseScore] of rrfScores.entries()) {
      const row = rowById.get(id)!;
      const weight = TRUST_WEIGHT[row.trust_level] ?? 1.0;
      const identityBoost = row.kind === 'identity' ? 1.5 : 1.0;
      const finalScore = Number((baseScore * weight * identityBoost).toFixed(6));
      hits.push({
        memoryId: row.id,
        filePath: row.file_path,
        sectionAnchor: row.section_anchor,
        kind: row.kind,
        trustLevel: row.trust_level,
        summary: row.summary,
        snippet: snippetById.get(id) ?? row.summary,
        sourceEventIds: safeParseStringArray(row.source_event_ids_json),
        score: finalScore,
        updatedAt: row.updated_at,
        validUntil: row.valid_until,
      });
    }

    hits.sort((a, b) => b.score - a.score);
    return {
      query,
      searchMode,
      warning,
      hits: hits.slice(0, limit),
    };
  }

  listIndexedItems(kind?: MemoryKind): MemoryItemSummary[] {
    const rows = (
      kind
        ? this.db
            .prepare(
              'SELECT * FROM memory_index WHERE kind = ? ORDER BY updated_at DESC, section_anchor ASC',
            )
            .all(kind)
        : this.db
            .prepare(
              'SELECT * FROM memory_index ORDER BY updated_at DESC, section_anchor ASC',
            )
            .all()
    ) as MemoryIndexRow[];

    const byFile = new Map<string, MemoryIndexRow[]>();
    for (const row of rows) {
      const list = byFile.get(row.file_path) ?? [];
      list.push(row);
      byFile.set(row.file_path, list);
    }

    const items: MemoryItemSummary[] = [];
    for (const [filePath, group] of byFile.entries()) {
      const fullPath = path.resolve(this.paths.workspaceDir, filePath);
      const sizeBytes = fs.existsSync(fullPath)
        ? fs.statSync(fullPath).size
        : 0;
      const trustLevel: MemoryTrustLevel = group.some(
        (g) => g.trust_level === 'owner_override',
      )
        ? 'owner_override'
        : group.some((g) => g.trust_level === 'verified')
          ? 'verified'
          : 'auto';

      const sourceSet = new Set<string>();
      for (const g of group) {
        for (const s of safeParseStringArray(g.source_event_ids_json)) {
          sourceSet.add(s);
        }
      }

      items.push({
        relativePath: filePath,
        kind: group[0].kind,
        trustLevel,
        sourceEventIds: [...sourceSet],
        chunkCount: group.length,
        summary: group[0].summary,
        updatedAt: group[0].updated_at,
        sizeBytes,
      });
    }

    items.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
    return items;
  }

  saveOwnerFile(input: {
    relativePath: string;
    content: string;
    reason?: string;
  }): {
    relativePath: string;
    trustLevel: MemoryTrustLevel;
    rawEventId: string;
    revisionId: string;
  } {
    const norm = normalizeRelativePath(input.relativePath);
    const targetPath = path.resolve(this.paths.workspaceDir, norm);
    if (!isInsideDirectory(targetPath, this.paths.workspaceDir)) {
      throw new Error('path_outside_workspace');
    }

    const existed = fs.existsSync(targetPath);
    const before = existed ? fs.readFileSync(targetPath, 'utf8') : null;
    const rawEventId = appendRawEvent(this.db, {
      source: 'owner_memory_edit',
      externalId: norm,
      payload: {
        relativePath: norm,
        reason: input.reason ?? '主人在记忆视图直接编辑/纠错',
        bytes: Buffer.byteLength(input.content, 'utf8'),
      },
    });

    const parsed = parseMemoryMarkdown(input.content, norm);
    const mergedSources = [
      ...new Set([...(parsed.frontmatter.sources ?? []), rawEventId]),
    ];
    const finalContent = parsed.hasFrontmatter
      ? serializeMemoryMarkdown(
          {
            ...parsed.frontmatter,
            trust_level: 'owner_override',
            sources: mergedSources,
            updated_at: new Date().toISOString(),
          },
          parsed.body,
        )
      : input.content;

    this.markInternalWrite(norm, sha256(finalContent));
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    fs.writeFileSync(targetPath, finalContent, 'utf8');

    const revisionId = `rev_${nanoid(12)}`;
    const action = existed ? 'override' : 'create';
    this.db
      .prepare(
        `INSERT INTO memory_revisions (
          id, file_path, memory_id, actor, action, before_snapshot, after_snapshot,
          reason, source_event_ids_json, created_at
        ) VALUES (?, ?, NULL, 'owner', ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        revisionId,
        targetPath,
        action,
        before,
        finalContent,
        input.reason ?? '主人直接编辑并标记为纠错覆盖 (owner_override)',
        JSON.stringify([rawEventId]),
        new Date().toISOString(),
      );

    appendAuditLog(this.db, {
      actor: 'owner',
      toolName: 'memory_owner_edit',
      actionType: 'memory_owner_edit',
      decision: 'allow',
      targetResource: targetPath,
      inputSummary: input.reason ?? norm,
      outcome: action,
    });

    this.syncSingleFile(norm, {
      trustLevelOverride: 'owner_override',
      sourceEventIds: [rawEventId],
    });
    void this.indexEmbeddingsForFile(norm);

    return {
      relativePath: norm,
      trustLevel: 'owner_override',
      rawEventId,
      revisionId,
    };
  }

  rollbackRevision(revisionId: string): {
    revisionId: string;
    filePath: string;
    restoredAction: 'restored_previous' | 'deleted_created_file';
  } {
    const rev = this.db
      .prepare('SELECT * FROM memory_revisions WHERE id = ?')
      .get(revisionId) as
      | {
          id: string;
          file_path: string;
          action: string;
          before_snapshot: string | null;
          after_snapshot: string | null;
        }
      | undefined;
    if (!rev) {
      throw new Error('revision_not_found');
    }

    const targetPath = path.resolve(rev.file_path);
    if (!isInsideDirectory(targetPath, this.paths.workspaceDir)) {
      throw new Error('path_outside_workspace');
    }

    const relPath = normalizeRelativePath(
      path.relative(this.paths.workspaceDir, targetPath),
    );
    const currentContent = fs.existsSync(targetPath)
      ? fs.readFileSync(targetPath, 'utf8')
      : null;

    this.markInternalWrite(
      relPath,
      rev.before_snapshot === null ? undefined : sha256(rev.before_snapshot),
    );

    let restoredAction: 'restored_previous' | 'deleted_created_file' =
      'restored_previous';
    if (rev.before_snapshot === null) {
      if (fs.existsSync(targetPath)) {
        fs.unlinkSync(targetPath);
      }
      restoredAction = 'deleted_created_file';
      this.removeFileFromIndex(relPath);
    } else {
      fs.mkdirSync(path.dirname(targetPath), { recursive: true });
      fs.writeFileSync(targetPath, rev.before_snapshot, 'utf8');
      this.syncSingleFile(relPath);
      void this.indexEmbeddingsForFile(relPath);
    }

    const rollbackRevId = `rev_${nanoid(12)}`;
    this.db
      .prepare(
        `INSERT INTO memory_revisions (
          id, file_path, memory_id, actor, action, before_snapshot, after_snapshot,
          reason, source_event_ids_json, created_at
        ) VALUES (?, ?, NULL, 'owner', 'rollback', ?, ?, ?, '[]', ?)`,
      )
      .run(
        rollbackRevId,
        targetPath,
        currentContent,
        rev.before_snapshot,
        `回滚至版本 ${rev.id} 之前的状态`,
        new Date().toISOString(),
      );

    appendAuditLog(this.db, {
      actor: 'owner',
      toolName: 'memory_rollback',
      actionType: 'memory_rollback',
      decision: 'allow',
      targetResource: targetPath,
      inputSummary: `rollback=${rev.id}`,
      outcome: restoredAction,
    });

    return {
      revisionId: rollbackRevId,
      filePath: relPath,
      restoredAction,
    };
  }

  getStats() {
    const filesRow = this.db
      .prepare('SELECT COUNT(DISTINCT file_path) AS files, COUNT(*) AS chunks FROM memory_index')
      .get() as { files: number; chunks: number };
    const embConfig = resolveEmbeddingConfig(this.db, this.masterKey);
    const embeddingConfigured = Boolean(embConfig);
    return {
      indexedFiles: filesRow.files,
      indexedChunks: filesRow.chunks,
      ftsEnabled: this.ftsEnabled,
      vecEnabled: this.vecEnabled,
      embeddingConfigured,
      searchMode:
        this.vecEnabled && embeddingConfigured ? 'hybrid' : 'fts_only',
    };
  }
}

function safeParseStringArray(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((x): x is string => typeof x === 'string')
      : [];
  } catch {
    return [];
  }
}
