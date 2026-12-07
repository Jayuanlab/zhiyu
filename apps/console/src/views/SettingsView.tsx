import { useEffect, useState } from 'react';
import {
  CheckCircle2,
  Cpu,
  History,
  Lock,
  MessageCircle,
  Plug,
  Plus,
  RefreshCw,
  Shield,
  Trash2,
} from 'lucide-react';
import {
  api,
  type AuditLogItem,
  type HealthStatus,
  type ImmutableRuleInfo,
  type McpServerInfo,
  type ModelProfile,
  type PolicyRule,
  type RawEventItem,
  type WechatStatusInfo,
} from '../lib/api';

interface SettingsViewProps {
  health: HealthStatus | null;
  onRefreshHealth: () => void;
}

export function SettingsView({ health, onRefreshHealth }: SettingsViewProps) {
  const [models, setModels] = useState<ModelProfile[]>([]);
  const [immutableRules, setImmutableRules] = useState<ImmutableRuleInfo[]>([]);
  const [rules, setRules] = useState<PolicyRule[]>([]);
  const [auditLogs, setAuditLogs] = useState<AuditLogItem[]>([]);

  const [name, setName] = useState('默认主模型');
  const [purpose, setPurpose] = useState<'main' | 'embedding'>('main');
  const [protocol, setProtocol] = useState<
    'openai-completions' | 'openai-responses' | 'anthropic-messages'
  >('openai-completions');
  const [baseUrl, setBaseUrl] = useState('https://api.openai.com/v1');
  const [apiKey, setApiKey] = useState('');
  const [modelId, setModelId] = useState('');
  const [testResult, setTestResult] = useState<{
    ok: boolean;
    latencyMs: number;
    replyPreview?: string;
    error?: string;
  } | null>(null);
  const [testing, setTesting] = useState(false);
  const [savingModel, setSavingModel] = useState(false);

  const [effect, setEffect] = useState<'deny' | 'confirm' | 'allow'>('confirm');
  const [actionPattern, setActionPattern] = useState('workspace_write');
  const [resourcePattern, setResourcePattern] = useState('*');
  const [reason, setReason] = useState('');

  // MCP servers
  const [mcpServers, setMcpServers] = useState<McpServerInfo[]>([]);
  const [mcpName, setMcpName] = useState('');
  const [mcpTransport, setMcpTransport] = useState<'stdio' | 'http' | 'sse'>('stdio');
  const [mcpCommand, setMcpCommand] = useState('');
  const [mcpArgs, setMcpArgs] = useState('');
  const [mcpUrl, setMcpUrl] = useState('');

  // WeChat channel
  const [wechatStatus, setWechatStatus] = useState<WechatStatusInfo | null>(null);
  const [wechatEvents, setWechatEvents] = useState<RawEventItem[]>([]);
  const [wxRecipient, setWxRecipient] = useState('');
  const [wxMessage, setWxMessage] = useState('');
  const [wxDraftResult, setWxDraftResult] = useState<string | null>(null);

  const [banner, setBanner] = useState<string | null>(null);

  const loadAll = async () => {
    try {
      const [m, p, a, mcp, wx, wxEv] = await Promise.all([
        api.listModels(),
        api.getPolicies(),
        api.listAudit(50),
        api.listMcpServers(),
        api.getWechatStatus(),
        api.listWechatEvents(20),
      ]);
      setModels(m.models);
      setImmutableRules(p.immutableDenyRules);
      setRules(p.rules);
      setAuditLogs(a.logs);
      setMcpServers(mcp.servers);
      setWechatStatus(wx);
      setWechatEvents(wxEv.events);
    } catch (error) {
      setBanner(error instanceof Error ? error.message : '加载设置失败');
    }
  };

  useEffect(() => {
    void loadAll();
  }, []);

  const handleSaveModel = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingModel(true);
    setBanner(null);
    try {
      await api.upsertModel({
        name,
        purpose,
        protocol,
        baseUrl,
        apiKey,
        modelId,
        isActive: true,
      });
      setApiKey('');
      await loadAll();
      onRefreshHealth();
    } catch (error) {
      setBanner(error instanceof Error ? error.message : '保存模型配置失败');
    } finally {
      setSavingModel(false);
    }
  };

  const handleTestFormModel = async () => {
    setTesting(true);
    setTestResult(null);
    try {
      const res = await api.testModel({ protocol, baseUrl, apiKey, modelId });
      setTestResult(res);
    } catch (error) {
      setTestResult({
        ok: false,
        latencyMs: 0,
        error: error instanceof Error ? error.message : '测试请求失败',
      });
    } finally {
      setTesting(false);
    }
  };

  const handleTestSavedModel = async (id: string) => {
    setTesting(true);
    setTestResult(null);
    try {
      const res = await api.testModel({ id });
      setTestResult(res);
    } catch (error) {
      setTestResult({
        ok: false,
        latencyMs: 0,
        error: error instanceof Error ? error.message : '测试请求失败',
      });
    } finally {
      setTesting(false);
    }
  };

  const handleAddPolicy = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!reason.trim()) return;
    setBanner(null);
    try {
      await api.addPolicyRule({
        effect,
        actionPattern,
        resourcePattern,
        reason,
      });
      setReason('');
      await loadAll();
    } catch (error) {
      setBanner(error instanceof Error ? error.message : '新增策略规则失败');
    }
  };

  const handleSaveMcp = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!mcpName.trim()) return;
    setBanner(null);
    try {
      if (mcpTransport === 'stdio') {
        await api.upsertMcpServer({
          name: mcpName.trim(),
          transport: 'stdio',
          command: mcpCommand.trim(),
          args: mcpArgs
            .split(/\s+/)
            .map((s) => s.trim())
            .filter(Boolean),
          enabled: true,
        });
      } else {
        await api.upsertMcpServer({
          name: mcpName.trim(),
          transport: mcpTransport,
          url: mcpUrl.trim(),
          enabled: true,
        });
      }
      setMcpName('');
      setMcpCommand('');
      setMcpArgs('');
      setMcpUrl('');
      await loadAll();
      onRefreshHealth();
    } catch (error) {
      setBanner(error instanceof Error ? error.message : '保存 MCP 服务失败');
    }
  };

  const handleDraftWechat = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!wxRecipient.trim() || !wxMessage.trim()) return;
    setWxDraftResult(null);
    setBanner(null);
    try {
      const res = await api.draftWechatReply({
        recipientName: wxRecipient.trim(),
        message: wxMessage.trim(),
        reason: '在设置页草拟测试微信消息',
      });
      setWxDraftResult(`已提交收件箱审批 (${res.item.id})，请前往收件箱确认发送`);
      setWxMessage('');
      onRefreshHealth();
    } catch (error) {
      setBanner(error instanceof Error ? error.message : '提交微信草稿失败');
    }
  };

  const inputClass =
    'w-full rounded-lg border border-[var(--border)] bg-[var(--bg-canvas)] px-3 py-2 text-xs text-[var(--text-primary)] placeholder-[var(--text-muted)] focus:border-[var(--text-secondary)] focus:outline-none';

  return (
    <div className="h-full overflow-y-auto px-6 py-6 bg-[var(--bg-canvas)]">
      <div className="mx-auto max-w-[820px] space-y-6">
        <div className="flex items-center justify-between">
          <div>
            <h2 className="text-base font-semibold text-[var(--text-primary)]">
              设置与边界
            </h2>
            <p className="mt-0.5 text-xs text-[var(--text-secondary)]">
              管理本地模型连接（AES-256-GCM 加密存储）、Policy Engine 红线规则与动作审计日志。
            </p>
          </div>
          <button
            type="button"
            onClick={() => void loadAll()}
            className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border)] bg-[var(--bg-elevated)] px-3 py-1.5 text-xs font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-subtle)] transition"
          >
            <RefreshCw className="h-3.5 w-3.5" /> 刷新
          </button>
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

        {/* Model Connections */}
        <section className="rounded-2xl border border-[var(--border)] bg-[var(--bg-elevated)] p-5 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Cpu className="h-4 w-4 text-[var(--text-secondary)]" />
              <h3 className="text-sm font-semibold text-[var(--text-primary)]">
                模型连接 (Pi Harness)
              </h3>
            </div>
            {health?.activeModel && (
              <span
                className="rounded-full border px-2.5 py-0.5 font-mono text-[11px]"
                style={{
                  borderColor: 'var(--status-ok-border)',
                  backgroundColor: 'var(--status-ok-bg)',
                  color: 'var(--status-ok)',
                }}
              >
                {health.activeModel.modelId} · {health.activeModel.protocol}
              </span>
            )}
          </div>

          {models.length > 0 && (
            <div className="space-y-2">
              {models.map((m) => (
                <div
                  key={m.id}
                  className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-code)] px-3.5 py-2.5 text-xs"
                >
                  <div className="space-y-1">
                    <div className="flex items-center gap-2">
                      <span className="font-medium text-[var(--text-primary)]">
                        {m.name}
                      </span>
                      {m.isActive && (
                        <span
                          className="inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-medium"
                          style={{
                            borderColor: 'var(--status-ok-border)',
                            backgroundColor: 'var(--status-ok-bg)',
                            color: 'var(--status-ok)',
                          }}
                        >
                          <CheckCircle2 className="h-3 w-3" /> 当前使用
                        </span>
                      )}
                      <span className="rounded bg-[var(--bg-subtle)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)]">
                        {m.purpose} · {m.protocol}
                      </span>
                    </div>
                    <div className="font-mono text-[11px] text-[var(--text-muted)]">
                      {m.modelId} · {m.baseUrl} · {m.apiKeyMasked}
                    </div>
                  </div>

                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      disabled={testing}
                      onClick={() => void handleTestSavedModel(m.id)}
                      className="rounded-lg border border-[var(--border)] bg-[var(--bg-elevated)] px-2.5 py-1 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-subtle)] transition"
                    >
                      测试连接
                    </button>
                    {!m.isActive && (
                      <button
                        type="button"
                        onClick={async () => {
                          await api.activateModel(m.id);
                          await loadAll();
                          onRefreshHealth();
                        }}
                        className="rounded-lg bg-[var(--btn-primary-bg)] px-2.5 py-1 text-xs font-medium text-[var(--btn-primary-text)] hover:bg-[var(--btn-primary-hover)] transition"
                      >
                        设为当前
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={async () => {
                        await api.deleteModel(m.id);
                        await loadAll();
                        onRefreshHealth();
                      }}
                      className="rounded p-1.5 text-[var(--text-muted)] hover:text-[var(--status-danger)] transition"
                      title="删除"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}

          <form
            onSubmit={handleSaveModel}
            className="grid grid-cols-1 gap-3 md:grid-cols-2 pt-2 border-t border-[var(--border-subtle)]"
          >
            <div>
              <label className="mb-1 block text-[11px] text-[var(--text-secondary)]">
                模型用途
              </label>
              <select
                value={purpose}
                onChange={(e) =>
                  setPurpose(e.target.value as 'main' | 'embedding')
                }
                className={inputClass}
              >
                <option value="main">main（主对话与工具推理）</option>
                <option value="embedding">embedding（向量混合检索）</option>
              </select>
            </div>
            <div>
              <label className="mb-1 block text-[11px] text-[var(--text-secondary)]">
                协议类型
              </label>
              <select
                value={protocol}
                onChange={(e) =>
                  setProtocol(e.target.value as typeof protocol)
                }
                className={inputClass}
              >
                <option value="openai-completions">openai-completions</option>
                <option value="openai-responses">openai-responses</option>
                <option value="anthropic-messages">anthropic-messages</option>
              </select>
            </div>
            <div>
              <label className="mb-1 block text-[11px] text-[var(--text-secondary)]">
                配置名称
              </label>
              <input
                required
                value={name}
                onChange={(e) => setName(e.target.value)}
                className={inputClass}
              />
            </div>
            <div>
              <label className="mb-1 block text-[11px] text-[var(--text-secondary)]">
                Base URL
              </label>
              <input
                required
                value={baseUrl}
                onChange={(e) => setBaseUrl(e.target.value)}
                placeholder="https://api.openai.com/v1"
                className={`${inputClass} font-mono`}
              />
            </div>
            <div>
              <label className="mb-1 block text-[11px] text-[var(--text-secondary)]">
                Model ID
              </label>
              <input
                required
                value={modelId}
                onChange={(e) => setModelId(e.target.value)}
                placeholder="如 gpt-4o / qwen-max / claude-sonnet-4"
                className={`${inputClass} font-mono`}
              />
            </div>
            <div className="md:col-span-2">
              <label className="mb-1 block text-[11px] text-[var(--text-secondary)]">
                API Key
              </label>
              <input
                required
                type="password"
                value={apiKey}
                onChange={(e) => setApiKey(e.target.value)}
                placeholder="仅加密落盘，接口绝不回传明文"
                className={`${inputClass} font-mono`}
              />
            </div>
            <div className="md:col-span-2 flex flex-wrap items-center gap-2.5">
              <button
                type="submit"
                disabled={savingModel}
                className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--btn-primary-bg)] px-3.5 py-2 text-xs font-medium text-[var(--btn-primary-text)] hover:bg-[var(--btn-primary-hover)] disabled:opacity-40 transition"
              >
                <Plus className="h-3.5 w-3.5" /> 保存并设为当前模型
              </button>
              <button
                type="button"
                disabled={testing || !apiKey.trim() || !modelId.trim()}
                onClick={() => void handleTestFormModel()}
                className="rounded-lg border border-[var(--border)] bg-[var(--bg-elevated)] px-3.5 py-2 text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-subtle)] disabled:opacity-40 transition"
              >
                {testing ? '测试中...' : '测试连接'}
              </button>
              {testResult && (
                <span
                  className="text-xs"
                  style={{
                    color: testResult.ok
                      ? 'var(--status-ok)'
                      : 'var(--status-danger)',
                  }}
                >
                  {testResult.ok
                    ? `连接成功 (${testResult.latencyMs} ms): ${testResult.replyPreview}`
                    : `连接失败 (${testResult.latencyMs} ms): ${testResult.error}`}
                </span>
              )}
            </div>
          </form>
        </section>

        {/* Security Boundaries */}
        <section className="rounded-2xl border border-[var(--border)] bg-[var(--bg-elevated)] p-5 space-y-4">
          <div className="flex items-center gap-2">
            <Shield className="h-4 w-4 text-[var(--text-secondary)]" />
            <h3 className="text-sm font-semibold text-[var(--text-primary)]">
              安全边界与 Policy Engine（denied 优先于 allowed）
            </h3>
          </div>

          <div className="space-y-2">
            <div className="flex items-center gap-1.5 text-[11px] font-medium text-[var(--text-muted)]">
              <Lock className="h-3 w-3" />
              不可变系统红线（只读，任何规则均不可覆盖）
            </div>
            <div className="grid grid-cols-1 gap-2 md:grid-cols-2">
              {immutableRules.map((ir) => (
                <div
                  key={ir.id}
                  className="rounded-xl border p-3 text-xs"
                  style={{
                    borderColor: 'var(--status-danger-border)',
                    backgroundColor: 'var(--status-danger-bg)',
                  }}
                >
                  <div
                    className="font-medium"
                    style={{ color: 'var(--status-danger)' }}
                  >
                    {ir.category}
                  </div>
                  <div className="mt-1 text-[var(--text-secondary)]">
                    {ir.description}
                  </div>
                </div>
              ))}
            </div>
          </div>

          <div className="space-y-2 pt-2 border-t border-[var(--border-subtle)]">
            <div className="text-[11px] font-medium text-[var(--text-muted)]">
              可配置策略规则
            </div>
            <div className="space-y-1.5">
              {rules.map((r) => (
                <div
                  key={r.id}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-code)] px-3 py-2 text-xs"
                >
                  <div className="space-y-0.5">
                    <div className="flex items-center gap-2">
                      <span
                        className="rounded px-1.5 py-0.5 font-mono text-[10px] font-medium"
                        style={
                          r.effect === 'deny'
                            ? {
                                backgroundColor: 'var(--status-danger-bg)',
                                color: 'var(--status-danger)',
                              }
                            : r.effect === 'confirm'
                              ? {
                                  backgroundColor: 'var(--status-warn-bg)',
                                  color: 'var(--status-warn)',
                                }
                              : {
                                  backgroundColor: 'var(--status-ok-bg)',
                                  color: 'var(--status-ok)',
                                }
                        }
                      >
                        {r.effect}
                      </span>
                      <span className="font-mono text-[var(--text-primary)]">
                        {r.action_pattern} → {r.resource_pattern}
                      </span>
                    </div>
                    <div className="text-[var(--text-secondary)]">
                      {r.reason}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={async () => {
                      await api.deletePolicyRule(r.id);
                      await loadAll();
                    }}
                    className="rounded p-1.5 text-[var(--text-muted)] hover:text-[var(--status-danger)] transition"
                    title="删除规则"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
              ))}
            </div>
          </div>

          <form
            onSubmit={handleAddPolicy}
            className="grid grid-cols-1 gap-2 md:grid-cols-4 pt-2 border-t border-[var(--border-subtle)]"
          >
            <select
              value={effect}
              onChange={(e) => setEffect(e.target.value as typeof effect)}
              className={inputClass}
            >
              <option value="deny">deny（禁止）</option>
              <option value="confirm">confirm（进收件箱）</option>
              <option value="allow">allow（允许）</option>
            </select>
            <input
              required
              value={actionPattern}
              onChange={(e) => setActionPattern(e.target.value)}
              placeholder="动作匹配"
              className={`${inputClass} font-mono`}
            />
            <input
              required
              value={resourcePattern}
              onChange={(e) => setResourcePattern(e.target.value)}
              placeholder="资源匹配 (支持 *)"
              className={`${inputClass} font-mono`}
            />
            <div className="flex gap-2">
              <input
                required
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                placeholder="规则说明"
                className={inputClass}
              />
              <button
                type="submit"
                className="shrink-0 rounded-lg bg-[var(--btn-primary-bg)] px-3 py-2 text-xs font-medium text-[var(--btn-primary-text)] hover:bg-[var(--btn-primary-hover)] transition"
              >
                添加
              </button>
            </div>
          </form>
        </section>

        {/* MCP Servers */}
        <section className="rounded-2xl border border-[var(--border)] bg-[var(--bg-elevated)] p-5 space-y-4">
          <div className="flex items-center gap-2">
            <Plug className="h-4 w-4 text-[var(--text-secondary)]" />
            <h3 className="text-sm font-semibold text-[var(--text-primary)]">
              MCP 外部工具 (受 Policy Engine 保护)
            </h3>
          </div>

          {mcpServers.length > 0 && (
            <div className="space-y-2">
              {mcpServers.map((s) => (
                <div
                  key={s.name}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-code)] px-3.5 py-2.5 text-xs"
                >
                  <div className="space-y-0.5">
                    <div className="flex items-center gap-2">
                      <span className="font-medium text-[var(--text-primary)]">
                        {s.name}
                      </span>
                      <span
                        className="rounded-full border px-2 py-0.5 text-[10px]"
                        style={
                          s.status === 'connected'
                            ? {
                                borderColor: 'var(--status-ok-border)',
                                backgroundColor: 'var(--status-ok-bg)',
                                color: 'var(--status-ok)',
                              }
                            : s.status === 'degraded'
                              ? {
                                  borderColor: 'var(--status-danger-border)',
                                  backgroundColor: 'var(--status-danger-bg)',
                                  color: 'var(--status-danger)',
                                }
                              : {
                                  borderColor: 'var(--border)',
                                  color: 'var(--text-muted)',
                                }
                        }
                      >
                        {s.status} ({s.tools.length} tools)
                      </span>
                      <span className="rounded bg-[var(--bg-subtle)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-secondary)]">
                        {s.transport}
                      </span>
                    </div>
                    <div className="font-mono text-[11px] text-[var(--text-muted)]">
                      {s.transport === 'stdio'
                        ? `${s.command} ${(s.args ?? []).join(' ')}`
                        : s.url}
                    </div>
                    {s.lastError && (
                      <div
                        className="text-[11px]"
                        style={{ color: 'var(--status-danger)' }}
                      >
                        {s.lastError}
                      </div>
                    )}
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={async () => {
                        await api.refreshMcpServer(s.name);
                        await loadAll();
                        onRefreshHealth();
                      }}
                      className="rounded-lg border border-[var(--border)] bg-[var(--bg-elevated)] px-2.5 py-1 text-xs text-[var(--text-primary)] hover:bg-[var(--bg-subtle)]"
                    >
                      重连
                    </button>
                    <button
                      type="button"
                      onClick={async () => {
                        await api.deleteMcpServer(s.name);
                        await loadAll();
                        onRefreshHealth();
                      }}
                      className="rounded p-1.5 text-[var(--text-muted)] hover:text-[var(--status-danger)]"
                      title="删除"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}

          <form
            onSubmit={handleSaveMcp}
            className="grid grid-cols-1 gap-2.5 md:grid-cols-4 pt-2 border-t border-[var(--border-subtle)]"
          >
            <input
              required
              value={mcpName}
              onChange={(e) => setMcpName(e.target.value)}
              placeholder="服务名 (如 filesystem)"
              className={`${inputClass} font-mono`}
            />
            <select
              value={mcpTransport}
              onChange={(e) =>
                setMcpTransport(e.target.value as 'stdio' | 'http' | 'sse')
              }
              className={inputClass}
            >
              <option value="stdio">stdio（本地进程）</option>
              <option value="http">http（Streamable HTTP）</option>
              <option value="sse">sse</option>
            </select>
            {mcpTransport === 'stdio' ? (
              <>
                <input
                  required
                  value={mcpCommand}
                  onChange={(e) => setMcpCommand(e.target.value)}
                  placeholder="命令 (如 npx / node)"
                  className={`${inputClass} font-mono`}
                />
                <div className="flex gap-2">
                  <input
                    value={mcpArgs}
                    onChange={(e) => setMcpArgs(e.target.value)}
                    placeholder="参数（空格分隔）"
                    className={`${inputClass} font-mono`}
                  />
                  <button
                    type="submit"
                    className="shrink-0 rounded-lg bg-[var(--btn-primary-bg)] px-3 py-2 text-xs font-medium text-[var(--btn-primary-text)] hover:bg-[var(--btn-primary-hover)]"
                  >
                    添加
                  </button>
                </div>
              </>
            ) : (
              <div className="md:col-span-2 flex gap-2">
                <input
                  required
                  value={mcpUrl}
                  onChange={(e) => setMcpUrl(e.target.value)}
                  placeholder="https://..."
                  className={`${inputClass} font-mono`}
                />
                <button
                  type="submit"
                  className="shrink-0 rounded-lg bg-[var(--btn-primary-bg)] px-3 py-2 text-xs font-medium text-[var(--btn-primary-text)] hover:bg-[var(--btn-primary-hover)]"
                >
                  添加
                </button>
              </div>
            )}
          </form>
        </section>

        {/* WeChat Channel */}
        <section className="rounded-2xl border border-[var(--border)] bg-[var(--bg-elevated)] p-5 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <MessageCircle className="h-4 w-4 text-[var(--text-secondary)]" />
              <h3 className="text-sm font-semibold text-[var(--text-primary)]">
                微信本地通道 (WeChat Channel)
              </h3>
            </div>
            {wechatStatus && (
              <span
                className="rounded-full border px-2.5 py-0.5 text-[11px]"
                style={
                  wechatStatus.available
                    ? {
                        borderColor: 'var(--status-ok-border)',
                        backgroundColor: 'var(--status-ok-bg)',
                        color: 'var(--status-ok)',
                      }
                    : {
                        borderColor: 'var(--status-warn-border)',
                        backgroundColor: 'var(--status-warn-bg)',
                        color: 'var(--status-warn)',
                      }
                }
              >
                {wechatStatus.status} · {wechatStatus.serviceUrl}
                {wechatStatus.warning ? ` (${wechatStatus.warning})` : ''}
              </span>
            )}
          </div>

          <p className="text-xs text-[var(--text-secondary)]">
            微信消息采集仅追加落入不可变 <code className="font-mono">raw_events</code>（已记录{' '}
            {wechatStatus?.recentEventCount ?? 0} 条）；任何外发消息必须进入收件箱经你批准后才会调用本地服务发出。
          </p>

          <form
            onSubmit={handleDraftWechat}
            className="grid grid-cols-1 gap-2.5 md:grid-cols-3 pt-1"
          >
            <input
              required
              value={wxRecipient}
              onChange={(e) => setWxRecipient(e.target.value)}
              placeholder="联系人 / 群名称"
              className={inputClass}
            />
            <input
              required
              value={wxMessage}
              onChange={(e) => setWxMessage(e.target.value)}
              placeholder="草拟待审批的微信消息"
              className={inputClass}
            />
            <button
              type="submit"
              className="rounded-lg bg-[var(--btn-primary-bg)] px-3 py-2 text-xs font-medium text-[var(--btn-primary-text)] hover:bg-[var(--btn-primary-hover)]"
            >
              草拟并提交收件箱审批
            </button>
          </form>

          {wxDraftResult && (
            <div
              className="text-xs"
              style={{ color: 'var(--status-ok)' }}
            >
              {wxDraftResult}
            </div>
          )}

          {wechatEvents.length > 0 && (
            <div className="space-y-1.5 pt-2 border-t border-[var(--border-subtle)] max-h-40 overflow-y-auto">
              <div className="text-[11px] font-medium text-[var(--text-muted)]">
                最近微信原始观测事件
              </div>
              {wechatEvents.map((ev) => (
                <div
                  key={ev.id}
                  className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-code)] px-3 py-1.5 font-mono text-[11px] text-[var(--text-secondary)]"
                >
                  <span className="text-[var(--text-muted)]">
                    [{new Date(ev.observed_at).toLocaleString()}]
                  </span>{' '}
                  {ev.payload_json}
                </div>
              ))}
            </div>
          )}
        </section>

        {/* Audit Logs */}
        <section className="rounded-2xl border border-[var(--border)] bg-[var(--bg-elevated)] p-5 space-y-3">
          <div className="flex items-center gap-2">
            <History className="h-4 w-4 text-[var(--text-secondary)]" />
            <h3 className="text-sm font-semibold text-[var(--text-primary)]">
              最近审计日志（只追加 · 最近 50 条）
            </h3>
          </div>
          {auditLogs.length === 0 ? (
            <div className="py-6 text-center text-xs text-[var(--text-muted)]">
              暂无审计记录
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-[var(--border)] text-[var(--text-muted)]">
                  <tr>
                    <th className="py-2 pr-3 font-medium">时间</th>
                    <th className="py-2 pr-3 font-medium">执行者</th>
                    <th className="py-2 pr-3 font-medium">工具</th>
                    <th className="py-2 pr-3 font-medium">裁决</th>
                    <th className="py-2 pr-3 font-medium">目标资源</th>
                    <th className="py-2 font-medium">结果</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border-subtle)]">
                  {auditLogs.map((log) => (
                    <tr key={log.id} className="text-[var(--text-primary)]">
                      <td className="py-2 pr-3 whitespace-nowrap text-[var(--text-muted)]">
                        {new Date(log.created_at).toLocaleTimeString()}
                      </td>
                      <td className="py-2 pr-3 text-[var(--text-secondary)]">
                        {log.actor}
                      </td>
                      <td className="py-2 pr-3 font-mono">{log.tool_name}</td>
                      <td className="py-2 pr-3">
                        <span
                          className="rounded px-1.5 py-0.5 font-mono text-[10px] font-medium"
                          style={
                            log.decision === 'deny'
                              ? {
                                  backgroundColor: 'var(--status-danger-bg)',
                                  color: 'var(--status-danger)',
                                }
                              : log.decision === 'confirm'
                                ? {
                                    backgroundColor: 'var(--status-warn-bg)',
                                    color: 'var(--status-warn)',
                                  }
                                : {
                                    backgroundColor: 'var(--status-ok-bg)',
                                    color: 'var(--status-ok)',
                                  }
                          }
                        >
                          {log.decision}
                        </span>
                      </td>
                      <td className="py-2 pr-3 font-mono max-w-[220px] truncate text-[var(--text-secondary)]">
                        {log.target_resource ?? '-'}
                      </td>
                      <td className="py-2 text-[var(--text-secondary)]">
                        {log.outcome}
                        {log.error ? ` (${log.error})` : ''}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
