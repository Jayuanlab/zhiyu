import type { ZhiyuDatabase } from '../db/client';
import { resolveEffectiveModelConfig } from '../models/service';

export interface EmbeddingConfig {
  baseUrl: string;
  apiKey: string;
  modelId: string;
  source: 'database' | 'environment';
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

export function resolveEmbeddingConfig(
  db: ZhiyuDatabase,
  masterKey: Buffer,
  env: NodeJS.ProcessEnv = process.env,
): EmbeddingConfig | null {
  const profile = resolveEffectiveModelConfig(db, masterKey, 'embedding', env);
  if (profile) {
    return {
      baseUrl: profile.baseUrl,
      apiKey: profile.apiKey,
      modelId: profile.modelId,
      source: 'database',
    };
  }

  const baseUrl = env.LLM_EMBEDDING_BASE_URL?.trim();
  const apiKey = env.OPENAI_EMBEDDINGS_API_KEY?.trim();
  const modelId = env.LLM_EMBEDDING_MODEL?.trim();
  if (
    !isPlaceholder(baseUrl) &&
    !isPlaceholder(apiKey) &&
    !isPlaceholder(modelId)
  ) {
    return {
      baseUrl: baseUrl!,
      apiKey: apiKey!,
      modelId: modelId!,
      source: 'environment',
    };
  }
  return null;
}

export async function fetchEmbeddings(
  config: EmbeddingConfig,
  texts: string[],
  timeoutMs = 15_000,
): Promise<number[][]> {
  if (texts.length === 0) return [];
  const endpoint = `${config.baseUrl.replace(/\/+$/, '')}/embeddings`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${config.apiKey}`,
      },
      body: JSON.stringify({
        model: config.modelId,
        input: texts,
      }),
      signal: controller.signal,
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`embedding_http_${res.status}: ${body.slice(0, 160)}`);
    }
    const json = (await res.json()) as {
      data?: Array<{ index?: number; embedding?: number[] }>;
    };
    if (!Array.isArray(json.data)) {
      throw new Error('embedding_invalid_response');
    }
    const sorted = [...json.data].sort(
      (a, b) => (a.index ?? 0) - (b.index ?? 0),
    );
    return sorted.map((item) => {
      if (!Array.isArray(item.embedding) || item.embedding.length === 0) {
        throw new Error('embedding_empty_vector');
      }
      return item.embedding;
    });
  } finally {
    clearTimeout(timer);
  }
}

export function float32Buffer(vector: number[]): Buffer {
  const arr = new Float32Array(vector);
  return Buffer.from(arr.buffer, arr.byteOffset, arr.byteLength);
}

export function ensureVecTable(db: ZhiyuDatabase, dimensions: number): string {
  const safeDim = Math.max(1, Math.floor(dimensions));
  const tableName = `memory_vec_d${safeDim}`;
  db.exec(
    `CREATE VIRTUAL TABLE IF NOT EXISTS ${tableName} USING vec0(memory_id TEXT PRIMARY KEY, embedding float[${safeDim}]);`,
  );
  return tableName;
}

export function queryVecTable(
  db: ZhiyuDatabase,
  dimensions: number,
  queryVector: number[],
  limit: number,
): Array<{ memoryId: string; distance: number }> {
  const safeDim = Math.max(1, Math.floor(dimensions));
  const tableName = `memory_vec_d${safeDim}`;
  const exists = db
    .prepare(
      `SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`,
    )
    .get(tableName);
  if (!exists) return [];

  const rows = db
    .prepare(
      `SELECT memory_id AS memoryId, distance
       FROM ${tableName}
       WHERE embedding MATCH ?
       ORDER BY distance
       LIMIT ?`,
    )
    .all(float32Buffer(queryVector), Math.max(1, limit)) as Array<{
    memoryId: string;
    distance: number;
  }>;
  return rows;
}
