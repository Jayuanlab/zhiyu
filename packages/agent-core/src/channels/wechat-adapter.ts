import { nanoid } from 'nanoid';
import {
  appendAuditLog,
  appendRawEvent,
  type RawEventRow,
  type ZhiyuDatabase,
} from '../db/client';

export interface WechatHealthStatus {
  available: boolean;
  status: 'online' | 'offline' | 'degraded';
  serviceUrl: string;
  warning: string | null;
  recentEventCount: number;
  details?: Record<string, unknown>;
}

export interface WechatIngestMessage {
  externalId: string;
  sender: string;
  chatName?: string;
  content: string;
  observedAt?: string;
}

const DEFAULT_WECHAT_URL = 'http://127.0.0.1:8765';
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

export function resolveLoopbackWechatUrl(raw?: string): string {
  const value = (
    raw?.trim() ||
    process.env.WECHAT_DESKTOP_SERVICE_URL?.trim() ||
    DEFAULT_WECHAT_URL
  ).replace(/\/+$/, '');
  const parsed = new URL(value);
  if (
    parsed.protocol !== 'http:' ||
    !LOOPBACK_HOSTS.has(parsed.hostname) ||
    parsed.username ||
    parsed.password
  ) {
    throw new Error('wechat_service_must_be_loopback_http');
  }
  return value;
}

export class WeChatChannelAdapter {
  readonly serviceUrl: string;
  private readonly db: ZhiyuDatabase;
  private readonly token?: string;

  constructor(
    db: ZhiyuDatabase,
    opts?: { serviceUrl?: string; token?: string },
  ) {
    this.db = db;
    this.serviceUrl = resolveLoopbackWechatUrl(opts?.serviceUrl);
    this.token = opts?.token ?? process.env.WECHAT_DESKTOP_TOKEN?.trim();
  }

  private buildHeaders(hasBody = false): Record<string, string> {
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (hasBody) headers['Content-Type'] = 'application/json';
    if (this.token) headers.Authorization = `Bearer ${this.token}`;
    return headers;
  }

  async getHealth(): Promise<WechatHealthStatus> {
    const recentEventCount = (
      this.db
        .prepare("SELECT COUNT(*) AS count FROM raw_events WHERE source = 'wechat'")
        .get() as { count: number }
    ).count;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3000);
    try {
      const res = await fetch(`${this.serviceUrl}/health`, {
        method: 'GET',
        headers: this.buildHeaders(false),
        signal: controller.signal,
      });
      if (!res.ok) {
        return {
          available: false,
          status: 'degraded',
          serviceUrl: this.serviceUrl,
          warning: `wechat_service_http_${res.status}`,
          recentEventCount,
        };
      }
      const details = (await res.json()) as Record<string, unknown>;
      return {
        available: details.ok === true,
        status: details.ok === true ? 'online' : 'degraded',
        serviceUrl: this.serviceUrl,
        warning:
          details.ok === true ? null : 'wechat_service_reported_unhealthy',
        recentEventCount,
        details,
      };
    } catch {
      return {
        available: false,
        status: 'offline',
        serviceUrl: this.serviceUrl,
        warning: 'wechat_service_offline',
        recentEventCount,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  ingestMessages(messages: WechatIngestMessage[]): {
    inserted: number;
    deduplicated: number;
    eventIds: string[];
  } {
    let inserted = 0;
    let deduplicated = 0;
    const eventIds: string[] = [];

    const checkStmt = this.db.prepare(
      "SELECT id FROM raw_events WHERE source = 'wechat' AND external_id = ? LIMIT 1",
    );

    for (const msg of messages) {
      const extId = msg.externalId.trim();
      const existing = checkStmt.get(extId) as { id: string } | undefined;
      if (existing) {
        deduplicated += 1;
        eventIds.push(existing.id);
        continue;
      }

      const id = appendRawEvent(this.db, {
        source: 'wechat',
        externalId: extId,
        observedAt: msg.observedAt,
        payload: {
          sender: msg.sender,
          chatName: msg.chatName ?? msg.sender,
          content: msg.content,
        },
      });
      inserted += 1;
      eventIds.push(id);
    }

    return { inserted, deduplicated, eventIds };
  }

  listRecentEvents(limit = 50): RawEventRow[] {
    const safeLimit = Math.max(1, Math.min(200, Math.floor(limit)));
    return this.db
      .prepare(
        "SELECT * FROM raw_events WHERE source = 'wechat' ORDER BY observed_at DESC LIMIT ?",
      )
      .all(safeLimit) as RawEventRow[];
  }

  async sendApprovedMessage(input: {
    commandId: string;
    recipientName: string;
    message: string;
  }): Promise<{
    ok: boolean;
    recipientName: string;
    messageHash?: string;
    sentAt?: number;
  }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10_000);
    try {
      // Step 1: /preview -> obtain confirmToken
      const previewRes = await fetch(`${this.serviceUrl}/preview`, {
        method: 'POST',
        headers: this.buildHeaders(true),
        body: JSON.stringify({
          recipientName: input.recipientName,
          message: input.message,
        }),
        signal: controller.signal,
      });
      if (!previewRes.ok) {
        const text = await previewRes.text().catch(() => '');
        throw new Error(
          `wechat_preview_failed_${previewRes.status}: ${text.slice(0, 160)}`,
        );
      }
      const previewJson = (await previewRes.json()) as {
        ok?: boolean;
        confirmToken?: string;
      };
      if (!previewJson.confirmToken) {
        throw new Error('wechat_preview_missing_confirm_token');
      }

      // Step 2: /send with idempotent commandId + confirmToken
      const sendRes = await fetch(`${this.serviceUrl}/send`, {
        method: 'POST',
        headers: this.buildHeaders(true),
        body: JSON.stringify({
          commandId: input.commandId || `wx_${nanoid(10)}`,
          recipientName: input.recipientName,
          message: input.message,
          confirmToken: previewJson.confirmToken,
        }),
        signal: controller.signal,
      });
      if (!sendRes.ok) {
        const text = await sendRes.text().catch(() => '');
        throw new Error(
          `wechat_send_failed_${sendRes.status}: ${text.slice(0, 160)}`,
        );
      }
      const sendJson = (await sendRes.json()) as {
        ok: boolean;
        recipientName: string;
        messageHash?: string;
        sentAt?: number;
      };

      appendAuditLog(this.db, {
        actor: 'wechat_channel',
        toolName: 'wechat_send',
        actionType: 'external_send_wechat',
        decision: 'allow',
        idempotencyKey: input.commandId,
        targetResource: input.recipientName,
        inputSummary: `len=${input.message.length}`,
        outcome: 'sent',
      });

      return sendJson;
    } finally {
      clearTimeout(timer);
    }
  }
}
