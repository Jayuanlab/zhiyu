import { nanoid } from 'nanoid';
import {
  PiHarnessRuntimeAdapter,
  createPiRuntimeOptionsFromModelConfig,
  type PiModelProtocol,
} from '../pi-runtime';
import {
  decryptSecret,
  encryptSecret,
  maskSecret,
} from '../crypto';
import type { ZhiyuDatabase } from '../db/client';

export type ModelPurpose = 'main' | 'fast' | 'embedding';

export interface ModelProfileRow {
  id: string;
  name: string;
  purpose: ModelPurpose;
  protocol: PiModelProtocol;
  base_url: string;
  api_key_encrypted: string;
  model_id: string;
  is_active: number;
  revision: number;
  updated_at: string;
}

export interface SafeModelProfile {
  id: string;
  name: string;
  purpose: ModelPurpose;
  protocol: PiModelProtocol;
  baseUrl: string;
  apiKeyMasked: string;
  modelId: string;
  isActive: boolean;
  revision: number;
  updatedAt: string;
  source: 'database' | 'environment';
}

export interface EffectiveModelConfig {
  id: string;
  name: string;
  purpose: ModelPurpose;
  protocol: PiModelProtocol;
  baseUrl: string;
  apiKey: string;
  apiKeyMasked: string;
  modelId: string;
  revision: number;
  source: 'database' | 'environment';
}

export interface UpsertModelProfileInput {
  id?: string;
  name: string;
  purpose?: ModelPurpose;
  protocol: PiModelProtocol;
  baseUrl: string;
  apiKey?: string;
  modelId: string;
  isActive?: boolean;
}

const VALID_PROTOCOLS = new Set<PiModelProtocol>([
  'openai-completions',
  'openai-responses',
  'anthropic-messages',
]);

function normalizeProtocol(raw: string | undefined): PiModelProtocol {
  const value = (raw ?? 'openai-completions').trim() as PiModelProtocol;
  if (VALID_PROTOCOLS.has(value)) return value;
  return 'openai-completions';
}

function toSafeProfile(
  row: ModelProfileRow,
  masterKey: Buffer,
): SafeModelProfile {
  let masked = '***';
  try {
    masked = maskSecret(decryptSecret(row.api_key_encrypted, masterKey));
  } catch {
    masked = '***';
  }
  return {
    id: row.id,
    name: row.name,
    purpose: row.purpose,
    protocol: row.protocol,
    baseUrl: row.base_url,
    apiKeyMasked: masked,
    modelId: row.model_id,
    isActive: row.is_active === 1,
    revision: row.revision,
    updatedAt: row.updated_at,
    source: 'database',
  };
}

export function listModelProfiles(
  db: ZhiyuDatabase,
  masterKey: Buffer,
): SafeModelProfile[] {
  const rows = db
    .prepare('SELECT * FROM model_profiles ORDER BY is_active DESC, updated_at DESC')
    .all() as ModelProfileRow[];
  return rows.map((row) => toSafeProfile(row, masterKey));
}

export function upsertModelProfile(
  db: ZhiyuDatabase,
  masterKey: Buffer,
  input: UpsertModelProfileInput,
): SafeModelProfile {
  const purpose: ModelPurpose = input.purpose ?? 'main';
  const protocol = normalizeProtocol(input.protocol);
  const now = new Date().toISOString();

  const existing = input.id
    ? (db
        .prepare('SELECT * FROM model_profiles WHERE id = ?')
        .get(input.id) as ModelProfileRow | undefined)
    : undefined;

  if (!existing && !input.apiKey?.trim()) {
    throw new Error('api_key_required_for_new_profile');
  }

  const encryptedKey = input.apiKey?.trim()
    ? encryptSecret(input.apiKey.trim(), masterKey)
    : existing!.api_key_encrypted;

  const id = existing?.id ?? input.id ?? `mdl_${nanoid(10)}`;
  const shouldActivate =
    input.isActive !== undefined
      ? input.isActive
      : !existing &&
        (
          db
            .prepare(
              'SELECT COUNT(*) AS count FROM model_profiles WHERE purpose = ? AND is_active = 1',
            )
            .get(purpose) as { count: number }
        ).count === 0;

  const tx = db.transaction(() => {
    if (shouldActivate) {
      db.prepare(
        'UPDATE model_profiles SET is_active = 0 WHERE purpose = ?',
      ).run(purpose);
    }

    if (existing) {
      db.prepare(
        `UPDATE model_profiles
         SET name = ?, purpose = ?, protocol = ?, base_url = ?, api_key_encrypted = ?,
             model_id = ?, is_active = ?, revision = revision + 1, updated_at = ?
         WHERE id = ?`,
      ).run(
        input.name.trim(),
        purpose,
        protocol,
        input.baseUrl.trim(),
        encryptedKey,
        input.modelId.trim(),
        shouldActivate ? 1 : existing.is_active,
        now,
        id,
      );
    } else {
      db.prepare(
        `INSERT INTO model_profiles (
          id, name, purpose, protocol, base_url, api_key_encrypted, model_id,
          is_active, revision, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
      ).run(
        id,
        input.name.trim(),
        purpose,
        protocol,
        input.baseUrl.trim(),
        encryptedKey,
        input.modelId.trim(),
        shouldActivate ? 1 : 0,
        now,
      );
    }
  });
  tx();

  const saved = db
    .prepare('SELECT * FROM model_profiles WHERE id = ?')
    .get(id) as ModelProfileRow;
  return toSafeProfile(saved, masterKey);
}

export function activateModelProfile(
  db: ZhiyuDatabase,
  masterKey: Buffer,
  id: string,
): SafeModelProfile | null {
  const row = db
    .prepare('SELECT * FROM model_profiles WHERE id = ?')
    .get(id) as ModelProfileRow | undefined;
  if (!row) return null;

  const now = new Date().toISOString();
  const tx = db.transaction(() => {
    db.prepare('UPDATE model_profiles SET is_active = 0 WHERE purpose = ?').run(
      row.purpose,
    );
    db.prepare(
      'UPDATE model_profiles SET is_active = 1, updated_at = ? WHERE id = ?',
    ).run(now, id);
  });
  tx();

  const updated = db
    .prepare('SELECT * FROM model_profiles WHERE id = ?')
    .get(id) as ModelProfileRow;
  return toSafeProfile(updated, masterKey);
}

export function deleteModelProfile(db: ZhiyuDatabase, id: string): boolean {
  const res = db.prepare('DELETE FROM model_profiles WHERE id = ?').run(id);
  return res.changes > 0;
}

function isPlaceholder(value: string | undefined): boolean {
  if (!value) return true;
  const trimmed = value.trim();
  return (
    trimmed.length === 0 ||
    trimmed.includes('replace-with-') ||
    trimmed.includes('your-provider.example')
  );
}

export function resolveEffectiveModelConfig(
  db: ZhiyuDatabase,
  masterKey: Buffer,
  purpose: ModelPurpose = 'main',
  env: NodeJS.ProcessEnv = process.env,
): EffectiveModelConfig | null {
  const activeRow = db
    .prepare(
      'SELECT * FROM model_profiles WHERE purpose = ? AND is_active = 1 ORDER BY updated_at DESC LIMIT 1',
    )
    .get(purpose) as ModelProfileRow | undefined;

  if (activeRow) {
    const apiKey = decryptSecret(activeRow.api_key_encrypted, masterKey);
    return {
      id: activeRow.id,
      name: activeRow.name,
      purpose: activeRow.purpose,
      protocol: activeRow.protocol,
      baseUrl: activeRow.base_url,
      apiKey,
      apiKeyMasked: maskSecret(apiKey),
      modelId: activeRow.model_id,
      revision: activeRow.revision,
      source: 'database',
    };
  }

  if (purpose === 'main') {
    const baseUrl = env.LLM_BASE_URL?.trim();
    const apiKey = env.LLM_API_KEY?.trim();
    const modelId = env.LLM_MODEL?.trim();
    if (
      !isPlaceholder(baseUrl) &&
      !isPlaceholder(apiKey) &&
      !isPlaceholder(modelId)
    ) {
      const protocol = normalizeProtocol(
        env.LLM_API_PROTOCOL || env.PI_AGENT_PROTOCOL,
      );
      return {
        id: 'env-default',
        name: '环境变量默认模型',
        purpose: 'main',
        protocol,
        baseUrl: baseUrl!,
        apiKey: apiKey!,
        apiKeyMasked: maskSecret(apiKey!),
        modelId: modelId!,
        revision: 1,
        source: 'environment',
      };
    }
  }

  return null;
}

export async function testModelConnection(input: {
  protocol: PiModelProtocol;
  baseUrl: string;
  apiKey: string;
  modelId: string;
  timeoutMs?: number;
}): Promise<{
  ok: boolean;
  latencyMs: number;
  replyPreview?: string;
  error?: string;
}> {
  const startedAt = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(),
    input.timeoutMs ?? 15000,
  );
  try {
    const runtimeOptions = createPiRuntimeOptionsFromModelConfig({
      protocol: normalizeProtocol(input.protocol),
      baseUrl: input.baseUrl.trim(),
      apiKey: input.apiKey.trim(),
      model: input.modelId.trim(),
    });
    const adapter = new PiHarnessRuntimeAdapter({
      ...runtimeOptions,
      systemPrompt: 'You are a connectivity probe. Reply with OK only.',
      tools: [],
    });

    let text = '';
    let streamError: string | undefined;
    for await (const event of adapter.run({
      operation: 'run',
      prompt: 'Reply with OK.',
      options: { abortController: controller },
    })) {
      if (event.type === 'text' && event.content) {
        text += event.content;
      } else if (event.type === 'error' && event.message) {
        streamError = event.message;
      }
    }
    const latencyMs = Date.now() - startedAt;
    if (streamError) {
      return { ok: false, latencyMs, error: streamError };
    }
    if (!text.trim()) {
      return {
        ok: false,
        latencyMs,
        error: '模型未返回任何文本内容',
      };
    }
    return {
      ok: true,
      latencyMs,
      replyPreview: text.trim().slice(0, 120),
    };
  } catch (error) {
    return {
      ok: false,
      latencyMs: Date.now() - startedAt,
      error: error instanceof Error ? error.message : String(error),
    };
  } finally {
    clearTimeout(timer);
  }
}
