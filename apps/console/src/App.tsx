import { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  BookOpen,
  CalendarClock,
  Inbox,
  MessageSquare,
  Moon,
  Plus,
  Settings,
  Sun,
  Terminal,
  Trash2,
} from 'lucide-react';
import { api, type HealthStatus, type SessionInfo } from './lib/api';
import { ChatView } from './views/ChatView';
import { InboxView } from './views/InboxView';
import { SettingsView } from './views/SettingsView';
import { MemoryView } from './views/MemoryView';
import { TasksView } from './views/TasksView';

type TabId = 'chat' | 'inbox' | 'memory' | 'tasks' | 'settings';
type ThemeMode = 'light' | 'dark';

const TAB_TITLES: Record<TabId, string> = {
  chat: '对话',
  inbox: '收件箱',
  memory: '记忆与知识',
  tasks: '任务与定时',
  settings: '设置与边界',
};

export default function App() {
  const [activeTab, setActiveTab] = useState<TabId>('chat');
  const [health, setHealth] = useState<HealthStatus | null>(null);
  const [daemonOffline, setDaemonOffline] = useState(false);

  const [sessions, setSessions] = useState<SessionInfo[]>([]);
  const [activeSessionId, setActiveSessionId] = useState<string | undefined>();

  const [theme, setTheme] = useState<ThemeMode>(() => {
    try {
      return localStorage.getItem('zhiyu-theme') === 'dark' ? 'dark' : 'light';
    } catch {
      return 'light';
    }
  });

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    try {
      localStorage.setItem('zhiyu-theme', theme);
    } catch {
      // Ignore storage errors
    }
  }, [theme]);

  const refreshHealth = useCallback(async () => {
    try {
      const status = await api.getHealth();
      setHealth(status);
      setDaemonOffline(false);
    } catch {
      setDaemonOffline(true);
    }
  }, []);

  const loadSessions = useCallback(
    async (selectId?: string) => {
      try {
        const res = await api.listSessions();
        setSessions(res.sessions);
        if (selectId && res.sessions.some((s) => s.id === selectId)) {
          setActiveSessionId(selectId);
        } else if (
          activeSessionId &&
          !res.sessions.some((s) => s.id === activeSessionId)
        ) {
          setActiveSessionId(res.sessions[0]?.id);
        }
      } catch {
        // Handled by global health state
      }
    },
    [activeSessionId],
  );

  useEffect(() => {
    void refreshHealth();
    void loadSessions();
    const timer = setInterval(() => {
      void refreshHealth();
    }, 4000);
    return () => clearInterval(timer);
  }, [refreshHealth, loadSessions]);

  const handleNewThread = async () => {
    setActiveTab('chat');
    try {
      const res = await api.createSession('新对话');
      setSessions((prev) => [res.session, ...prev]);
      setActiveSessionId(res.session.id);
    } catch {
      setActiveSessionId(undefined);
    }
  };

  const handleSelectThread = (id: string) => {
    setActiveSessionId(id);
    setActiveTab('chat');
  };

  const handleDeleteThread = async (id: string) => {
    await api.deleteSession(id);
    setSessions((prev) => {
      const next = prev.filter((s) => s.id !== id);
      if (activeSessionId === id) {
        setActiveSessionId(next[0]?.id);
      }
      return next;
    });
  };

  const navItems: Array<{
    id: TabId;
    label: string;
    icon: typeof MessageSquare;
    badge?: number;
  }> = [
    { id: 'chat', label: '对话', icon: MessageSquare },
    {
      id: 'inbox',
      label: '收件箱',
      icon: Inbox,
      badge: health?.pendingInboxCount ?? 0,
    },
    { id: 'memory', label: '记忆与知识', icon: BookOpen },
    { id: 'tasks', label: '任务与定时', icon: CalendarClock },
    { id: 'settings', label: '设置与边界', icon: Settings },
  ];

  const activeSession = sessions.find((s) => s.id === activeSessionId);
  const canvasTitle =
    activeTab === 'chat'
      ? activeSession?.title || '新对话'
      : TAB_TITLES[activeTab];

  return (
    <div className="flex h-screen bg-[var(--bg-canvas)] text-[var(--text-primary)]">
      {/* Unified Codex Left Sidebar */}
      <aside className="flex w-[260px] shrink-0 flex-col border-r border-[var(--border)] bg-[var(--bg-sidebar)]">
        {/* Sidebar Header */}
        <div className="flex h-12 shrink-0 items-center justify-between px-3.5">
          <div className="flex items-center gap-2">
            <span className="flex h-6 w-6 items-center justify-center rounded-md bg-[var(--btn-primary-bg)] text-[var(--btn-primary-text)]">
              <Terminal className="h-3.5 w-3.5" />
            </span>
            <span className="text-[13px] font-semibold tracking-tight text-[var(--text-primary)]">
              Zhiyu
            </span>
          </div>
          <button
            type="button"
            onClick={() => void handleNewThread()}
            title="新建对话"
            className="inline-flex h-7 items-center gap-1 rounded-lg border border-[var(--border)] bg-[var(--bg-elevated)] px-2 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-subtle)] transition"
          >
            <Plus className="h-3.5 w-3.5" />
            新对话
          </button>
        </div>

        {/* Primary Navigation */}
        <nav className="px-2.5 py-1.5 space-y-0.5">
          {navItems.map((item) => {
            const Icon = item.icon;
            const active = activeTab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setActiveTab(item.id)}
                className={`flex h-[34px] w-full items-center justify-between rounded-lg px-2.5 text-[13px] transition ${
                  active
                    ? 'bg-[var(--bg-subtle)] font-medium text-[var(--text-primary)]'
                    : 'text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)]/70 hover:text-[var(--text-primary)]'
                }`}
              >
                <span className="flex items-center gap-2.5">
                  <Icon className="h-4 w-4 shrink-0 stroke-[1.75]" />
                  {item.label}
                </span>
                {item.badge !== undefined && item.badge > 0 && (
                  <span className="rounded-full bg-[var(--btn-primary-bg)] px-1.5 py-0.5 text-[10px] font-semibold leading-none text-[var(--btn-primary-text)]">
                    {item.badge}
                  </span>
                )}
              </button>
            );
          })}
        </nav>

        <div className="mx-3 my-2 border-t border-[var(--border-subtle)]" />

        {/* Threads List */}
        <div className="flex-1 min-h-0 overflow-y-auto px-2.5 pb-3">
          <div className="px-2.5 pb-1.5 text-[11px] font-medium text-[var(--text-muted)]">
            最近对话
          </div>
          {sessions.length === 0 ? (
            <div className="px-2.5 py-3 text-xs text-[var(--text-muted)]">
              暂无历史对话
            </div>
          ) : (
            <div className="space-y-0.5">
              {sessions.map((s) => {
                const isSelected =
                  activeTab === 'chat' && activeSessionId === s.id;
                return (
                  <div
                    key={s.id}
                    onClick={() => handleSelectThread(s.id)}
                    className={`group flex h-8 cursor-pointer items-center justify-between rounded-lg px-2.5 text-[13px] transition ${
                      isSelected
                        ? 'bg-[var(--bg-subtle)] font-medium text-[var(--text-primary)]'
                        : 'text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)]/60 hover:text-[var(--text-primary)]'
                    }`}
                  >
                    <span className="truncate">{s.title}</span>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        void handleDeleteThread(s.id);
                      }}
                      title="删除对话"
                      className="opacity-0 group-hover:opacity-100 rounded p-1 text-[var(--text-muted)] hover:text-[var(--status-danger)] transition"
                    >
                      <Trash2 className="h-3 w-3" />
                    </button>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* Sidebar Footer: Status & Theme Toggle */}
        <div className="border-t border-[var(--border)] p-2.5">
          <div className="flex items-center justify-between gap-2 rounded-lg px-2 py-1.5">
            <div className="min-w-0">
              <div className="flex items-center gap-1.5 text-xs font-medium text-[var(--text-primary)]">
                <span
                  className="h-2 w-2 shrink-0 rounded-full"
                  style={{
                    backgroundColor: daemonOffline
                      ? 'var(--status-danger)'
                      : 'var(--status-ok)',
                  }}
                />
                <span className="truncate">
                  {daemonOffline
                    ? 'Daemon 离线'
                    : health && health.activeRuns > 0
                      ? `执行中 (${health.activeRuns})`
                      : 'Daemon 在线'}
                </span>
              </div>
              <div className="mt-0.5 truncate font-mono text-[11px] text-[var(--text-muted)]">
                {health?.activeModel
                  ? health.activeModel.modelId
                  : '未配置模型'}
              </div>
            </div>

            <button
              type="button"
              onClick={() =>
                setTheme((t) => (t === 'light' ? 'dark' : 'light'))
              }
              title={theme === 'light' ? '切换到深色模式' : '切换到浅色模式'}
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-[var(--border)] bg-[var(--bg-elevated)] text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-subtle)] transition"
            >
              {theme === 'light' ? (
                <Moon className="h-3.5 w-3.5" />
              ) : (
                <Sun className="h-3.5 w-3.5" />
              )}
            </button>
          </div>
        </div>
      </aside>

      {/* Main Canvas Area */}
      <div className="flex flex-1 min-w-0 flex-col bg-[var(--bg-canvas)]">
        {/* Minimal Hairline Top Header */}
        <header className="flex h-12 shrink-0 items-center justify-between border-b border-[var(--border)] px-5">
          <div className="flex items-center gap-2 min-w-0">
            <h1 className="truncate text-[13px] font-medium text-[var(--text-primary)]">
              {canvasTitle}
            </h1>
          </div>

          <div className="flex items-center gap-2 text-xs">
            {health && !health.modelConfigured ? (
              <button
                type="button"
                onClick={() => setActiveTab('settings')}
                className="inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-medium transition"
                style={{
                  borderColor: 'var(--status-warn-border)',
                  backgroundColor: 'var(--status-warn-bg)',
                  color: 'var(--status-warn)',
                }}
              >
                <AlertTriangle className="h-3 w-3" />
                未配置模型
              </button>
            ) : health?.activeModel ? (
              <button
                type="button"
                onClick={() => setActiveTab('settings')}
                className="rounded-full border border-[var(--border)] bg-[var(--bg-subtle)]/70 px-2.5 py-1 font-mono text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] transition"
              >
                {health.activeModel.modelId}
              </button>
            ) : null}

            {health && (
              <span className="rounded-full border border-[var(--border)] px-2.5 py-1 text-[11px] text-[var(--text-secondary)]">
                {health.activeRuns > 0
                  ? `执行中 (${health.activeRuns})`
                  : '空闲'}
              </span>
            )}

            {(health?.pendingInboxCount ?? 0) > 0 && (
              <button
                type="button"
                onClick={() => setActiveTab('inbox')}
                className="inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-[11px] font-medium transition"
                style={{
                  borderColor: 'var(--status-warn-border)',
                  backgroundColor: 'var(--status-warn-bg)',
                  color: 'var(--status-warn)',
                }}
              >
                <Inbox className="h-3 w-3" />
                待审批 {health?.pendingInboxCount}
              </button>
            )}
          </div>
        </header>

        {/* Active View */}
        <main className="flex-1 min-w-0 min-h-0">
          {activeTab === 'chat' && (
            <ChatView
              health={health}
              activeSessionId={activeSessionId}
              onSessionActivated={(id) => {
                setActiveSessionId(id);
                void loadSessions(id);
              }}
              onNavigate={(tab) => setActiveTab(tab)}
              onRefreshHealth={() => void refreshHealth()}
            />
          )}
          {activeTab === 'inbox' && (
            <InboxView onRefreshHealth={() => void refreshHealth()} />
          )}
          {activeTab === 'memory' && (
            <MemoryView
              health={health}
              onRefreshHealth={() => void refreshHealth()}
            />
          )}
          {activeTab === 'tasks' && (
            <TasksView onRefreshHealth={() => void refreshHealth()} />
          )}
          {activeTab === 'settings' && (
            <SettingsView
              health={health}
              onRefreshHealth={() => void refreshHealth()}
            />
          )}
        </main>
      </div>
    </div>
  );
}
