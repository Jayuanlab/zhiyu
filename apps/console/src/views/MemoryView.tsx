import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Check,
  Database,
  Edit3,
  FileText,
  History,
  Link2,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldCheck,
  X,
} from 'lucide-react';
import {
  api,
  type HealthStatus,
  type MemoryItemSummary,
  type MemoryRevisionItem,
  type MemorySearchHit,
  type MemoryTrustLevel,
  type RawEventItem,
} from '../lib/api';

interface MemoryViewProps {
  health: HealthStatus | null;
  onRefreshHealth: () => void;
}

const KIND_FILTERS = [
  { id: 'all', label: '全部' },
  { id: 'identity', label: '画像' },
  { id: 'fact', label: '事实' },
  { id: 'person', label: '人物' },
  { id: 'project', label: '项目' },
  { id: 'daily', label: '每日' },
  { id: 'knowledge', label: '知识' },
] as const;

function trustBadge(trust: MemoryTrustLevel) {
  if (trust === 'owner_override') {
    return {
      label: '主人纠错',
      style: {
        borderColor: 'var(--status-ok-border)',
        backgroundColor: 'var(--status-ok-bg)',
        color: 'var(--status-ok)',
      },
    };
  }
  if (trust === 'verified') {
    return {
      label: '已核验',
      style: {
        borderColor: 'var(--border)',
        backgroundColor: 'var(--bg-subtle)',
        color: 'var(--text-primary)',
      },
    };
  }
  return {
    label: '自动沉淀',
    style: {
      borderColor: 'var(--border)',
      backgroundColor: 'var(--bg-canvas)',
      color: 'var(--text-secondary)',
    },
  };
}

export function MemoryView({ health, onRefreshHealth }: MemoryViewProps) {
  const [kindFilter, setKindFilter] = useState<string>('all');
  const [query, setQuery] = useState('');
  const [items, setItems] = useState<MemoryItemSummary[]>([]);
  const [searchHits, setSearchHits] = useState<MemorySearchHit[] | null>(null);
  const [searchMode, setSearchMode] = useState<'hybrid' | 'fts_only'>(
    health?.memoryStats?.searchMode ?? 'fts_only',
  );
  const [searchWarning, setSearchWarning] = useState<string | null>(null);

  const [selectedPath, setSelectedPath] = useState<string>('');
  const [fileContent, setFileContent] = useState<string>('');
  const [revisions, setRevisions] = useState<MemoryRevisionItem[]>([]);
  const [showAllRevisions, setShowAllRevisions] = useState(false);

  const [editing, setEditing] = useState(false);
  const [draftContent, setDraftContent] = useState('');
  const [editReason, setEditReason] = useState('');
  const [saving, setSaving] = useState(false);

  const [creatingNote, setCreatingNote] = useState(false);
  const [newNotePath, setNewNotePath] = useState('memory/note.md');
  const [newNoteContent, setNewNoteContent] = useState('# 新笔记\n\n');

  const [showProvenance, setShowProvenance] = useState(false);
  const [rawEvents, setRawEvents] = useState<RawEventItem[]>([]);
  const [reindexing, setReindexing] = useState(false);
  const [banner, setBanner] = useState<string | null>(null);

  const loadListAndRevisions = useCallback(async () => {
    try {
      const [itemsRes, revRes] = await Promise.all([
        api.listMemoryItems(kindFilter),
        api.listRevisions(60),
      ]);
      setItems(itemsRes.items);
      setSearchMode(itemsRes.stats.searchMode);
      setRevisions(revRes.revisions);

      if (!selectedPath && itemsRes.items[0]?.relativePath) {
        setSelectedPath(itemsRes.items[0].relativePath);
      }
    } catch (err) {
      setBanner(err instanceof Error ? err.message : '加载记忆索引失败');
    }
  }, [kindFilter, selectedPath]);

  useEffect(() => {
    void loadListAndRevisions();
  }, [loadListAndRevisions]);

  // Debounced search
  useEffect(() => {
    const trimmed = query.trim();
    if (!trimmed) {
      setSearchHits(null);
      setSearchWarning(null);
      return;
    }
    const timer = setTimeout(() => {
      api
        .searchMemory({ q: trimmed, kind: kindFilter, limit: 15 })
        .then((res) => {
          setSearchHits(res.hits);
          setSearchMode(res.searchMode);
          setSearchWarning(res.warning);
        })
        .catch((err) => {
          setBanner(err instanceof Error ? err.message : '搜索失败');
        });
    }, 200);
    return () => clearTimeout(timer);
  }, [query, kindFilter]);

  const selectedMeta = useMemo(
    () => items.find((i) => i.relativePath === selectedPath),
    [items, selectedPath],
  );

  const loadFile = useCallback(async (relPath: string) => {
    if (!relPath) return;
    setEditing(false);
    setShowProvenance(false);
    setRawEvents([]);
    try {
      const res = await api.readWorkspaceFile(relPath);
      setFileContent(res.content);
      setDraftContent(res.content);
    } catch (err) {
      setFileContent(
        err instanceof Error ? `读取失败: ${err.message}` : '读取失败',
      );
    }
  }, []);

  useEffect(() => {
    if (selectedPath) {
      void loadFile(selectedPath);
    }
  }, [selectedPath, loadFile]);

  const handleToggleProvenance = async () => {
    if (showProvenance) {
      setShowProvenance(false);
      return;
    }
    setShowProvenance(true);
    const ids = selectedMeta?.sourceEventIds ?? [];
    if (ids.length === 0) {
      setRawEvents([]);
      return;
    }
    try {
      const res = await api.getRawEvents(ids);
      setRawEvents(res.events);
    } catch (err) {
      setBanner(err instanceof Error ? err.message : '读取原始事件来源失败');
    }
  };

  const handleSaveEdit = async () => {
    if (!selectedPath) return;
    setSaving(true);
    setBanner(null);
    try {
      await api.saveWorkspaceFile({
        path: selectedPath,
        content: draftContent,
        reason: editReason.trim() || '在控制台直接编辑并标为主人纠错',
      });
      setEditing(false);
      setEditReason('');
      await Promise.all([loadListAndRevisions(), loadFile(selectedPath)]);
      onRefreshHealth();
    } catch (err) {
      setBanner(err instanceof Error ? err.message : '保存失败');
    } finally {
      setSaving(false);
    }
  };

  const handleCreateNote = async (e: React.FormEvent) => {
    e.preventDefault();
    let rel = newNotePath.trim().replace(/\\/g, '/').replace(/^\/+/, '');
    if (!rel) return;
    if (!rel.endsWith('.md')) rel = `${rel}.md`;
    setSaving(true);
    setBanner(null);
    try {
      await api.saveWorkspaceFile({
        path: rel,
        content: newNoteContent,
        reason: '主人在记忆视图新建笔记',
      });
      setCreatingNote(false);
      setSelectedPath(rel);
      await Promise.all([loadListAndRevisions(), loadFile(rel)]);
      onRefreshHealth();
    } catch (err) {
      setBanner(err instanceof Error ? err.message : '创建笔记失败');
    } finally {
      setSaving(false);
    }
  };

  const handleRollback = async (revisionId: string) => {
    setBanner(null);
    try {
      const res = await api.rollbackRevision(revisionId);
      await loadListAndRevisions();
      if (res.restoredAction === 'deleted_created_file') {
        setSelectedPath('');
        setFileContent('');
      } else {
        setSelectedPath(res.filePath);
        await loadFile(res.filePath);
      }
      onRefreshHealth();
    } catch (err) {
      setBanner(err instanceof Error ? err.message : '回滚失败');
    }
  };

  const handleReindex = async () => {
    setReindexing(true);
    setBanner(null);
    try {
      await api.reindexMemory();
      await loadListAndRevisions();
      onRefreshHealth();
    } catch (err) {
      setBanner(err instanceof Error ? err.message : '重建索引失败');
    } finally {
      setReindexing(false);
    }
  };

  const visibleRevisions = useMemo(() => {
    if (showAllRevisions || !selectedPath) return revisions.slice(0, 20);
    const normSelected = selectedPath.replace(/\\/g, '/').toLowerCase();
    return revisions
      .filter((r) =>
        r.file_path.replace(/\\/g, '/').toLowerCase().endsWith(`/${normSelected}`),
      )
      .slice(0, 20);
  }, [revisions, selectedPath, showAllRevisions]);

  return (
    <div className="flex h-full min-h-0 flex-col bg-[var(--bg-canvas)]">
      {/* Search & Controls Header */}
      <div className="border-b border-[var(--border)] bg-[var(--bg-sidebar)] px-5 py-3 space-y-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2.5">
          <div className="relative flex-1 min-w-[240px] max-w-md">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="搜索记忆、人物、项目或知识（支持中英文）..."
              className="w-full rounded-lg border border-[var(--border)] bg-[var(--bg-elevated)] pl-8 pr-8 py-1.5 text-xs text-[var(--text-primary)] placeholder-[var(--text-muted)] focus:border-[var(--text-secondary)] focus:outline-none"
            />
            {query && (
              <button
                type="button"
                onClick={() => setQuery('')}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2 text-xs">
            <span
              className="inline-flex items-center gap-1.5 rounded-full border border-[var(--border)] bg-[var(--bg-elevated)] px-2.5 py-1 text-[11px] text-[var(--text-secondary)]"
              title={
                searchWarning === 'embedding_model_not_configured'
                  ? '尚未配置 embedding 模型，当前使用 SQLite FTS5 全文检索；可在「设置与边界」添加 embedding 用途模型启用混合检索'
                  : '检索模式'
              }
            >
              <Database className="h-3 w-3" />
              {searchMode === 'hybrid'
                ? '混合检索 (FTS5 + vec)'
                : 'FTS5 全文检索'}
            </span>

            <button
              type="button"
              onClick={() => setCreatingNote((v) => !v)}
              className="inline-flex items-center gap-1 rounded-lg bg-[var(--btn-primary-bg)] px-2.5 py-1.5 text-xs font-medium text-[var(--btn-primary-text)] hover:bg-[var(--btn-primary-hover)] transition"
            >
              <Plus className="h-3.5 w-3.5" /> 新建笔记
            </button>

            <button
              type="button"
              disabled={reindexing}
              onClick={() => void handleReindex()}
              className="inline-flex items-center gap-1 rounded-lg border border-[var(--border)] bg-[var(--bg-elevated)] px-2.5 py-1.5 text-xs font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-subtle)] transition"
            >
              <RefreshCw
                className={`h-3 w-3 ${reindexing ? 'animate-spin' : ''}`}
              />
              同步索引
            </button>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-1">
          {KIND_FILTERS.map((k) => (
            <button
              key={k.id}
              type="button"
              onClick={() => setKindFilter(k.id)}
              className={`rounded-lg px-2.5 py-1 text-[11px] font-medium transition ${
                kindFilter === k.id
                  ? 'bg-[var(--btn-primary-bg)] text-[var(--btn-primary-text)]'
                  : 'text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]'
              }`}
            >
              {k.label}
            </button>
          ))}
        </div>
      </div>

      {banner && (
        <div
          className="mx-5 mt-3 rounded-xl border p-2.5 text-xs"
          style={{
            borderColor: 'var(--status-danger-border)',
            backgroundColor: 'var(--status-danger-bg)',
            color: 'var(--status-danger)',
          }}
        >
          {banner}
        </div>
      )}

      {creatingNote && (
        <form
          onSubmit={handleCreateNote}
          className="mx-5 mt-3 rounded-2xl border border-[var(--border)] bg-[var(--bg-elevated)] p-4 space-y-3"
        >
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-[var(--text-primary)]">
              新建个人记忆 / 知识笔记
            </span>
            <button
              type="button"
              onClick={() => setCreatingNote(false)}
              className="text-xs text-[var(--text-muted)] hover:text-[var(--text-primary)]"
            >
              取消
            </button>
          </div>
          <input
            required
            value={newNotePath}
            onChange={(e) => setNewNotePath(e.target.value)}
            placeholder="例如 memory/people/alice.md 或 knowledge/rust-notes.md"
            className="w-full rounded-lg border border-[var(--border)] bg-[var(--bg-canvas)] px-3 py-1.5 font-mono text-xs text-[var(--text-primary)]"
          />
          <textarea
            rows={4}
            value={newNoteContent}
            onChange={(e) => setNewNoteContent(e.target.value)}
            className="w-full rounded-lg border border-[var(--border)] bg-[var(--bg-canvas)] p-3 font-mono text-xs text-[var(--text-primary)]"
          />
          <button
            type="submit"
            disabled={saving}
            className="rounded-lg bg-[var(--btn-primary-bg)] px-3 py-1.5 text-xs font-medium text-[var(--btn-primary-text)] hover:bg-[var(--btn-primary-hover)]"
          >
            创建并索引
          </button>
        </form>
      )}

      {/* Two-Pane Explorer & Editor */}
      <div className="flex flex-1 min-h-0">
        {/* Left List / Search Results */}
        <aside className="w-72 shrink-0 border-r border-[var(--border)] bg-[var(--bg-sidebar)] overflow-y-auto p-2.5 space-y-1">
          {searchHits !== null ? (
            <>
              <div className="px-2 py-1 text-[11px] font-medium text-[var(--text-muted)]">
                匹配结果 ({searchHits.length})
              </div>
              {searchHits.length === 0 ? (
                <div className="px-2 py-6 text-center text-xs text-[var(--text-muted)]">
                  没有匹配「{query}」的记忆
                </div>
              ) : (
                searchHits.map((hit) => {
                  const badge = trustBadge(hit.trustLevel);
                  return (
                    <button
                      key={hit.memoryId}
                      type="button"
                      onClick={() => setSelectedPath(hit.filePath)}
                      className={`w-full rounded-xl border p-2.5 text-left space-y-1 transition ${
                        selectedPath === hit.filePath
                          ? 'border-[var(--text-secondary)] bg-[var(--bg-elevated)]'
                          : 'border-[var(--border-subtle)] bg-[var(--bg-canvas)] hover:bg-[var(--bg-subtle)]'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-1.5">
                        <span className="font-mono text-[11px] font-medium text-[var(--text-primary)] truncate">
                          {hit.filePath}
                        </span>
                        <span
                          className="shrink-0 rounded border px-1.5 py-0.5 text-[10px]"
                          style={badge.style}
                        >
                          {badge.label}
                        </span>
                      </div>
                      <div className="line-clamp-2 text-[11px] text-[var(--text-secondary)]">
                        {hit.snippet}
                      </div>
                    </button>
                  );
                })
              )}
            </>
          ) : (
            <>
              <div className="px-2 py-1 text-[11px] font-medium text-[var(--text-muted)]">
                工作区记忆 ({items.length})
              </div>
              {items.map((item) => {
                const isSelected = selectedPath === item.relativePath;
                return (
                  <button
                    key={item.relativePath}
                    type="button"
                    onClick={() => setSelectedPath(item.relativePath)}
                    className={`flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-left text-xs transition ${
                      isSelected
                        ? 'bg-[var(--bg-subtle)] font-medium text-[var(--text-primary)]'
                        : 'text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)]/60 hover:text-[var(--text-primary)]'
                    }`}
                  >
                    <span className="flex items-center gap-2 min-w-0 font-mono">
                      <FileText className="h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
                      <span className="truncate">{item.relativePath}</span>
                    </span>
                    <span className="flex items-center gap-1.5 shrink-0">
                      {item.trustLevel === 'owner_override' && (
                        <span
                          className="h-1.5 w-1.5 rounded-full"
                          style={{ backgroundColor: 'var(--status-ok)' }}
                          title="主人纠错优先 (owner_override)"
                        />
                      )}
                      <span className="text-[10px] text-[var(--text-muted)]">
                        {item.kind}
                      </span>
                    </span>
                  </button>
                );
              })}
            </>
          )}
        </aside>

        {/* Right Viewer / Editor & Revisions */}
        <div className="flex flex-1 min-w-0 flex-col bg-[var(--bg-canvas)]">
          {selectedPath ? (
            <>
              {/* File Toolbar */}
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border)] px-5 py-2.5">
                <div className="flex flex-wrap items-center gap-2 min-w-0">
                  <span className="font-mono text-xs font-medium text-[var(--text-primary)] truncate">
                    {selectedPath}
                  </span>
                  {selectedMeta && (
                    <span
                      className="inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-medium"
                      style={trustBadge(selectedMeta.trustLevel).style}
                    >
                      {selectedMeta.trustLevel === 'owner_override' && (
                        <ShieldCheck className="h-3 w-3" />
                      )}
                      {trustBadge(selectedMeta.trustLevel).label}
                    </span>
                  )}
                </div>

                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => void handleToggleProvenance()}
                    className="inline-flex items-center gap-1 rounded-lg border border-[var(--border)] bg-[var(--bg-elevated)] px-2.5 py-1 text-xs text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-subtle)] transition"
                  >
                    <Link2 className="h-3 w-3" />
                    来源追溯 ({selectedMeta?.sourceEventIds.length ?? 0})
                  </button>

                  {!editing ? (
                    <button
                      type="button"
                      onClick={() => {
                        setDraftContent(fileContent);
                        setEditing(true);
                      }}
                      className="inline-flex items-center gap-1 rounded-lg bg-[var(--btn-primary-bg)] px-2.5 py-1 text-xs font-medium text-[var(--btn-primary-text)] hover:bg-[var(--btn-primary-hover)] transition"
                    >
                      <Edit3 className="h-3 w-3" /> 编辑 / 纠错
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setEditing(false)}
                      className="rounded-lg border border-[var(--border)] px-2.5 py-1 text-xs text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)]"
                    >
                      取消编辑
                    </button>
                  )}
                </div>
              </div>

              {/* Provenance Drawer */}
              {showProvenance && (
                <div className="border-b border-[var(--border)] bg-[var(--bg-sidebar)] px-5 py-3 space-y-2">
                  <div className="text-[11px] font-medium text-[var(--text-muted)]">
                    关联原始观测事件 (raw_events)
                  </div>
                  {rawEvents.length === 0 ? (
                    <div className="text-xs text-[var(--text-muted)]">
                      该文件暂未关联具体原始事件 ID
                    </div>
                  ) : (
                    <div className="space-y-1.5 max-h-40 overflow-y-auto">
                      {rawEvents.map((ev) => (
                        <div
                          key={ev.id}
                          className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-2.5 text-[11px]"
                        >
                          <div className="flex items-center justify-between text-[var(--text-muted)] font-mono">
                            <span>
                              {ev.id} · {ev.source}
                            </span>
                            <span>
                              {new Date(ev.observed_at).toLocaleString()}
                            </span>
                          </div>
                          <pre className="mt-1 whitespace-pre-wrap font-mono text-[var(--text-primary)]">
                            {ev.payload_json}
                          </pre>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {/* Content / Editor */}
              <div className="flex-1 overflow-y-auto p-5">
                {editing ? (
                  <div className="space-y-3 h-full flex flex-col">
                    <textarea
                      value={draftContent}
                      onChange={(e) => setDraftContent(e.target.value)}
                      className="flex-1 min-h-[260px] w-full rounded-xl border border-[var(--border)] bg-[var(--bg-code)] p-4 font-mono text-xs text-[var(--text-primary)] leading-relaxed focus:border-[var(--text-secondary)] focus:outline-none"
                    />
                    <div className="flex flex-wrap items-center gap-2">
                      <input
                        type="text"
                        value={editReason}
                        onChange={(e) => setEditReason(e.target.value)}
                        placeholder="纠错或编辑原因（保存后自动标为 owner_override，防止智能体静默覆写）"
                        className="flex-1 min-w-[240px] rounded-lg border border-[var(--border)] bg-[var(--bg-canvas)] px-3 py-1.5 text-xs text-[var(--text-primary)]"
                      />
                      <button
                        type="button"
                        disabled={saving}
                        onClick={() => void handleSaveEdit()}
                        className="inline-flex items-center gap-1 rounded-lg bg-[var(--btn-primary-bg)] px-3.5 py-1.5 text-xs font-medium text-[var(--btn-primary-text)] hover:bg-[var(--btn-primary-hover)] disabled:opacity-40"
                      >
                        <Check className="h-3.5 w-3.5" />
                        {saving ? '保存中...' : '保存为主人纠错'}
                      </button>
                    </div>
                  </div>
                ) : (
                  <pre className="whitespace-pre-wrap rounded-xl border border-[var(--border)] bg-[var(--bg-code)] p-4 font-mono text-xs text-[var(--text-primary)] leading-relaxed">
                    {fileContent || '(空文件)'}
                  </pre>
                )}
              </div>
            </>
          ) : (
            <div className="flex flex-1 items-center justify-center text-xs text-[var(--text-muted)]">
              选择左侧记忆文件查看或编辑
            </div>
          )}

          {/* Revisions & One-Click Rollback */}
          <div className="h-48 border-t border-[var(--border)] bg-[var(--bg-sidebar)] overflow-y-auto p-4">
            <div className="mb-2 flex items-center justify-between">
              <div className="flex items-center gap-1.5 text-[11px] font-medium text-[var(--text-muted)]">
                <History className="h-3.5 w-3.5" /> 变更历史 (memory_revisions)
              </div>
              <button
                type="button"
                onClick={() => setShowAllRevisions((v) => !v)}
                className="text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              >
                {showAllRevisions ? '仅看当前文件' : '查看全部文件'}
              </button>
            </div>

            {visibleRevisions.length === 0 ? (
              <div className="text-xs text-[var(--text-muted)]">暂无变更记录</div>
            ) : (
              <div className="space-y-1.5 text-xs">
                {visibleRevisions.map((r) => (
                  <div
                    key={r.id}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-1.5"
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      <span className="rounded bg-[var(--bg-subtle)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-primary)]">
                        {r.action}
                      </span>
                      <span className="font-mono text-[11px] text-[var(--text-primary)] truncate max-w-[260px]">
                        {r.file_path}
                      </span>
                      <span className="text-[11px] text-[var(--text-muted)]">
                        {r.actor}
                      </span>
                      {r.reason && (
                        <span className="text-[11px] text-[var(--text-secondary)] truncate max-w-[200px]">
                          · {r.reason}
                        </span>
                      )}
                    </div>

                    <div className="flex items-center gap-2 shrink-0">
                      <span className="text-[11px] text-[var(--text-muted)]">
                        {new Date(r.created_at).toLocaleString()}
                      </span>
                      <button
                        type="button"
                        onClick={() => void handleRollback(r.id)}
                        className="inline-flex items-center gap-1 rounded border border-[var(--border)] bg-[var(--bg-canvas)] px-2 py-0.5 text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-subtle)] transition"
                      >
                        <RotateCcw className="h-3 w-3" /> 回滚
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
