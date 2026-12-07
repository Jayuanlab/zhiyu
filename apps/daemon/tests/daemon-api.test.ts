import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { submitInboxItem } from '@zhiyu/agent-core';
import { createDaemonServer } from '../src/server';

describe('Daemon HTTP API', () => {
  let tmpDir: string;
  let daemon: ReturnType<typeof createDaemonServer>;
  let baseUrl: string;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zhiyu-daemon-test-'));
    daemon = createDaemonServer({
      dataDir: tmpDir,
      host: '127.0.0.1',
      port: 0,
    });
    const bound = await daemon.start();
    baseUrl = `http://${bound.host}:${bound.port}`;
  });

  afterEach(async () => {
    await daemon.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('serves health, masked model profiles, policy rules, inbox approval, and audit logs', async () => {
    // 1. Health check (zero Docker)
    const healthRes = await fetch(`${baseUrl}/api/health`);
    expect(healthRes.status).toBe(200);
    const health = (await healthRes.json()) as {
      ok: boolean;
      pendingInboxCount: number;
      workspaceDir: string;
    };
    expect(health.ok).toBe(true);
    expect(health.pendingInboxCount).toBe(0);

    // 2. Model profile CRUD (never leaks plaintext API key)
    const upsertRes = await fetch(`${baseUrl}/api/settings/models`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Test OpenAI',
        protocol: 'openai-completions',
        baseUrl: 'https://api.example.com/v1',
        apiKey: 'sk-supersecretkey9876',
        modelId: 'gpt-test',
        isActive: true,
      }),
    });
    expect(upsertRes.status).toBe(200);
    const savedModelText = await upsertRes.text();
    expect(savedModelText).not.toContain('sk-supersecretkey9876');
    expect(savedModelText).toContain('sk-***9876');

    const modelsRes = await fetch(`${baseUrl}/api/settings/models`);
    const modelsJson = (await modelsRes.json()) as {
      models: Array<{ id: string; apiKeyMasked: string }>;
    };
    expect(modelsJson.models.length).toBe(1);
    expect(modelsJson.models[0].apiKeyMasked).toBe('sk-***9876');

    // 3. Policy rules CRUD
    const policyRes = await fetch(`${baseUrl}/api/settings/policies`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        effect: 'deny',
        actionPattern: 'shell_exec',
        resourcePattern: 'curl *',
        reason: 'Block curl in test',
      }),
    });
    expect(policyRes.status).toBe(201);

    // 4. Session creation & approval mode endpoint
    const sesRes = await fetch(`${baseUrl}/api/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'API 测试会话' }),
    });
    expect(sesRes.status).toBe(201);
    const sesJson = (await sesRes.json()) as { session: { id: string } };
    const modeRes = await fetch(
      `${baseUrl}/api/sessions/${sesJson.session.id}/approval-mode`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ approvalMode: 'full_access' }),
      },
    );
    expect(modeRes.status).toBe(200);
    expect(daemon.service.getSessionApprovalMode(sesJson.session.id)).toBe(
      'full_access',
    );

    // 5. End-to-end Inbox approval + idempotent 409 on double-approve
    const outsideFile = path.join(tmpDir, 'approved-via-http.txt');
    const { item } = submitInboxItem(daemon.service.db, {
      kind: 'approval',
      title: 'HTTP approval test',
      summary: 'Write outside workspace',
      actionType: 'workspace_write',
      actionPayload: { path: outsideFile, content: 'hello-http' },
      riskLevel: 'high',
      idempotencyKey: 'http-test-key-1',
    });

    const approve1 = await fetch(`${baseUrl}/api/inbox/${item.id}/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ note: 'approved in test' }),
    });
    expect(approve1.status).toBe(200);
    expect(fs.readFileSync(outsideFile, 'utf8')).toBe('hello-http');

    const approve2 = await fetch(`${baseUrl}/api/inbox/${item.id}/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(approve2.status).toBe(409);

    // 6. Audit logs recorded the execution
    const auditRes = await fetch(`${baseUrl}/api/audit?limit=20`);
    expect(auditRes.status).toBe(200);
    const auditJson = (await auditRes.json()) as {
      logs: Array<{ outcome: string }>;
    };
    expect(
      auditJson.logs.some((l) => l.outcome === 'executed_after_approval'),
    ).toBe(true);

    // 7. Phase 2 Memory endpoints: save owner edit, search, items, provenance, and rollback
    const saveMemRes = await fetch(`${baseUrl}/api/workspace/file`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        path: 'memory/facts.md',
        content: '# 长期事实\n- 主人最喜欢的饮品是乌龙茶',
        reason: 'HTTP 记忆编辑测试',
      }),
    });
    expect(saveMemRes.status).toBe(200);
    const saveMemJson = (await saveMemRes.json()) as {
      trustLevel: string;
      rawEventId: string;
      revisionId: string;
    };
    expect(saveMemJson.trustLevel).toBe('owner_override');

    const memSearchRes = await fetch(
      `${baseUrl}/api/memory/search?q=${encodeURIComponent('乌龙茶')}`,
    );
    expect(memSearchRes.status).toBe(200);
    const memSearchJson = (await memSearchRes.json()) as {
      hits: Array<{ filePath: string; sourceEventIds: string[] }>;
    };
    expect(memSearchJson.hits.length).toBeGreaterThan(0);
    expect(memSearchJson.hits[0].filePath).toBe('memory/facts.md');

    const rawEventsRes = await fetch(
      `${baseUrl}/api/raw-events?ids=${encodeURIComponent(saveMemJson.rawEventId)}`,
    );
    expect(rawEventsRes.status).toBe(200);
    const rawEventsJson = (await rawEventsRes.json()) as {
      events: Array<{ id: string }>;
    };
    expect(rawEventsJson.events.length).toBe(1);

    const rollbackRes = await fetch(
      `${baseUrl}/api/workspace/revisions/${encodeURIComponent(saveMemJson.revisionId)}/rollback`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' },
    );
    expect(rollbackRes.status).toBe(200);

    // 8. Phase 3 endpoints: Tasks, MCP servers, and WeChat channel
    const createTaskRes = await fetch(`${baseUrl}/api/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'HTTP 任务测试',
        goal: '验证任务接口与暂停/恢复',
        cronExpr: '0 9 * * *',
      }),
    });
    expect(createTaskRes.status).toBe(201);
    const createdTaskJson = (await createTaskRes.json()) as {
      task: { id: string };
    };

    const tasksListRes = await fetch(`${baseUrl}/api/tasks`);
    expect(tasksListRes.status).toBe(200);

    const pauseRes = await fetch(
      `${baseUrl}/api/tasks/${createdTaskJson.task.id}/pause`,
      { method: 'POST', body: '{}' },
    );
    expect(pauseRes.status).toBe(200);

    const mcpListRes = await fetch(`${baseUrl}/api/mcp/servers`);
    expect(mcpListRes.status).toBe(200);

    const wxStatusRes = await fetch(`${baseUrl}/api/channels/wechat/status`);
    expect(wxStatusRes.status).toBe(200);
    const wxStatusJson = (await wxStatusRes.json()) as {
      available: boolean;
      warning: string | null;
    };
    expect(wxStatusJson.available).toBe(false);
    expect(wxStatusJson.warning).toBe('wechat_service_offline');

    const wxIngestRes = await fetch(`${baseUrl}/api/channels/wechat/ingest`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        messages: [
          {
            externalId: 'wx_msg_http_1',
            sender: '张三',
            content: '明早十点开会确认 Phase 3',
          },
        ],
      }),
    });
    expect(wxIngestRes.status).toBe(200);
    const wxIngestJson = (await wxIngestRes.json()) as { inserted: number };
    expect(wxIngestJson.inserted).toBe(1);

    const wxDraftRes = await fetch(`${baseUrl}/api/channels/wechat/draft`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        recipientName: '张三',
        message: '收到，明早十点准时参加。',
      }),
    });
    expect(wxDraftRes.status).toBe(201);
  });
});
