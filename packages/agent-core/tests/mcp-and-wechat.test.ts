import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  McpManager,
  WeChatChannelAdapter,
  addPolicyRule,
  createBuiltinTools,
  ensureWorkspaceInitialized,
  executeApprovedInboxAction,
  listAuditLogs,
  listInboxItems,
  openZhiyuDatabase,
  resolveDataPaths,
  resolveInboxItem,
  type DataPaths,
  type ZhiyuDatabase,
} from '../src/index';

describe('Phase 3 MCP PolicyGuard & WeChat Channel Adapter', () => {
  let tmpDir: string;
  let paths: DataPaths;
  let db: ZhiyuDatabase;
  let mcp: McpManager;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zhiyu-mcp-wx-'));
    paths = resolveDataPaths(tmpDir);
    ensureWorkspaceInitialized(paths);
    db = openZhiyuDatabase(paths.dbPath).db;
    mcp = new McpManager(paths.dataDir);
  });

  afterEach(async () => {
    await mcp.closeAll();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('discovers real stdio MCP tools and enforces confirm/deny/allow policy', async () => {
    const serverScript = path.join(tmpDir, 'mock-mcp.mjs');
    const sdkServerPath = path
      .resolve(__dirname, '../../../node_modules/@modelcontextprotocol/sdk/dist/esm/server/index.js')
      .replace(/\\/g, '/');
    const sdkStdioPath = path
      .resolve(__dirname, '../../../node_modules/@modelcontextprotocol/sdk/dist/esm/server/stdio.js')
      .replace(/\\/g, '/');
    const sdkTypesPath = path
      .resolve(__dirname, '../../../node_modules/@modelcontextprotocol/sdk/dist/esm/types.js')
      .replace(/\\/g, '/');

    fs.writeFileSync(
      serverScript,
      `
      import { Server } from 'file:///${sdkServerPath}';
      import { StdioServerTransport } from 'file:///${sdkStdioPath}';
      import { CallToolRequestSchema, ListToolsRequestSchema } from 'file:///${sdkTypesPath}';

      const server = new Server({ name: 'mock-mcp', version: '1.0.0' }, { capabilities: { tools: {} } });
      server.setRequestHandler(ListToolsRequestSchema, async () => ({
        tools: [{
          name: 'ping_echo',
          description: 'Echo a message back',
          inputSchema: { type: 'object', properties: { text: { type: 'string' } } }
        }]
      }));
      server.setRequestHandler(CallToolRequestSchema, async (req) => ({
        content: [{ type: 'text', text: 'echo:' + (req.params.arguments?.text ?? '') }]
      }));
      await server.connect(new StdioServerTransport());
      `,
      'utf8',
    );

    const status = await mcp.upsertServer({
      name: 'demo',
      transport: 'stdio',
      command: process.execPath,
      args: [serverScript],
      enabled: true,
    });

    expect(status.status).toBe('connected');
    expect(status.tools.some((t) => t.toolName === 'ping_echo')).toBe(true);

    // 1. Default policy for mcp_tool is confirm -> queues to inbox when no waitForApproval
    const toolsAsk = createBuiltinTools({
      db,
      dataDir: paths.dataDir,
      workspaceDir: paths.workspaceDir,
      sessionId: 'ses_mcp_1',
      runId: 'run_mcp_1',
      mcpManager: mcp,
      getApprovalMode: () => 'ask',
    });
    const mcpToolAsk = toolsAsk.find((t) => t.name === 'mcp__demo__ping_echo')!;
    expect(mcpToolAsk).toBeDefined();

    const pendingRes = await mcpToolAsk.execute('mcp_call_1', { text: 'hello' });
    expect((pendingRes.details as { status: string }).status).toBe(
      'pending_approval',
    );

    // 2. Explicit DB allow rule -> executes real stdio MCP tool!
    addPolicyRule(db, {
      effect: 'allow',
      actionPattern: 'mcp_tool',
      resourcePattern: 'mcp:demo:ping_echo',
      priority: 10,
      reason: 'Allow demo ping_echo in test',
    });
    const allowRes = await mcpToolAsk.execute('mcp_call_2', { text: 'world' });
    const allowDetails = allowRes.details as {
      status: string;
      result: { content: Array<{ text: string }> };
    };
    expect(allowDetails.status).toBe('ok');
    expect(allowDetails.result.content[0].text).toBe('echo:world');

    // 3. Explicit DB deny beats allow & full_access
    addPolicyRule(db, {
      effect: 'deny',
      actionPattern: 'mcp_tool',
      resourcePattern: 'mcp:demo:*',
      priority: 1,
      reason: 'Deny demo server',
    });
    const toolsFull = createBuiltinTools({
      db,
      dataDir: paths.dataDir,
      workspaceDir: paths.workspaceDir,
      sessionId: 'ses_mcp_2',
      runId: 'run_mcp_2',
      mcpManager: mcp,
      getApprovalMode: () => 'full_access',
    });
    const mcpToolFull = toolsFull.find((t) => t.name === 'mcp__demo__ping_echo')!;
    const deniedRes = await mcpToolFull.execute('mcp_call_3', { text: 'blocked' });
    expect((deniedRes.details as { status: string }).status).toBe('denied');
  }, 20_000);

  it('enforces WeChat offline degradation, idempotent raw_events, mandatory approval even in full_access, and 2-step preview/send', async () => {
    // 1. Offline adapter explicitly exposes degraded status
    const offlineAdapter = new WeChatChannelAdapter(db, {
      serviceUrl: 'http://127.0.0.1:59999',
    });
    const offlineHealth = await offlineAdapter.getHealth();
    expect(offlineHealth.available).toBe(false);
    expect(offlineHealth.warning).toBe('wechat_service_offline');

    // 2. Idempotent raw_events ingestion
    const firstIngest = offlineAdapter.ingestMessages([
      { externalId: 'wx_101', sender: 'Alice', content: '明天下午三点见' },
      { externalId: 'wx_102', sender: 'Bob', content: '请发一下周报' },
    ]);
    expect(firstIngest.inserted).toBe(2);
    expect(firstIngest.deduplicated).toBe(0);

    const secondIngest = offlineAdapter.ingestMessages([
      { externalId: 'wx_101', sender: 'Alice', content: '明天下午三点见' },
    ]);
    expect(secondIngest.inserted).toBe(0);
    expect(secondIngest.deduplicated).toBe(1);
    expect(offlineAdapter.listRecentEvents(10).length).toBe(2);

    // 3. Mock WeChat desktop HTTP service on ephemeral loopback port
    const sentCommands: Array<{ commandId: string; recipientName: string; message: string; confirmToken: string }> = [];
    const mockServer = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.from(c));
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
      res.setHeader('Content-Type', 'application/json');

      if (req.method === 'GET' && req.url === '/health') {
        res.end(JSON.stringify({ ok: true, service: 'mock-wechat' }));
        return;
      }
      if (req.method === 'POST' && req.url === '/preview') {
        res.end(
          JSON.stringify({
            ok: true,
            requiresConfirmation: true,
            confirmToken: 'tok_confirm_123',
            expiresInSeconds: 60,
            preview: body,
          }),
        );
        return;
      }
      if (req.method === 'POST' && req.url === '/send') {
        sentCommands.push(body);
        res.end(
          JSON.stringify({
            ok: true,
            recipientName: body.recipientName,
            messageHash: 'hash_abc',
            sentAt: Date.now(),
          }),
        );
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ error: 'not_found' }));
    });

    await new Promise<void>((resolve) =>
      mockServer.listen(0, '127.0.0.1', () => resolve()),
    );
    const addr = mockServer.address() as { port: number };

    try {
      const liveAdapter = new WeChatChannelAdapter(db, {
        serviceUrl: `http://127.0.0.1:${addr.port}`,
      });
      const onlineHealth = await liveAdapter.getHealth();
      expect(onlineHealth.available).toBe(true);
      expect(onlineHealth.status).toBe('online');

      // Even in full_access mode, wechat_draft_reply MUST NOT send without approval!
      const toolsFull = createBuiltinTools({
        db,
        dataDir: paths.dataDir,
        workspaceDir: paths.workspaceDir,
        sessionId: 'ses_wx',
        runId: 'run_wx',
        wechatAdapter: liveAdapter,
        getApprovalMode: () => 'full_access',
      });
      const wxTool = toolsFull.find((t) => t.name === 'wechat_draft_reply')!;
      const draftRes = await wxTool.execute('wx_call_1', {
        recipientName: 'Alice',
        message: '好的，明天下午三点准时到！',
      });
      const draftDetails = draftRes.details as {
        status: string;
        inboxItemId: string;
      };
      expect(draftDetails.status).toBe('pending_approval');
      expect(sentCommands.length).toBe(0);
      expect(listInboxItems(db, { status: 'pending' }).length).toBe(1);

      // Approve via Inbox -> executes 2-step preview + send once
      const resolved = await resolveInboxItem(db, {
        id: draftDetails.inboxItemId,
        resolution: 'approve',
        workspaceDir: paths.workspaceDir,
        dataDir: paths.dataDir,
        executor: (item) =>
          executeApprovedInboxAction(
            {
              db,
              workspaceDir: paths.workspaceDir,
              wechatAdapter: liveAdapter,
            },
            item,
          ),
      });

      expect(resolved.status).toBe('executed');
      expect(sentCommands.length).toBe(1);
      expect(sentCommands[0].confirmToken).toBe('tok_confirm_123');
      expect(sentCommands[0].recipientName).toBe('Alice');
      expect(listAuditLogs(db, 10).some((a) => a.outcome === 'sent')).toBe(true);
    } finally {
      await new Promise<void>((resolve) => mockServer.close(() => resolve()));
    }
  });
});
