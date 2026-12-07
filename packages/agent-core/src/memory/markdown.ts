import crypto from 'node:crypto';

export type MemoryKind =
  | 'identity'
  | 'fact'
  | 'preference'
  | 'person'
  | 'project'
  | 'daily'
  | 'knowledge'
  | 'artifact';

export type MemoryTrustLevel = 'auto' | 'verified' | 'owner_override';

export interface MemoryFrontmatter {
  id?: string;
  kind?: MemoryKind;
  trust_level?: MemoryTrustLevel;
  sources?: string[];
  updated_at?: string;
  valid_until?: string;
}

export interface ParsedMemoryMarkdown {
  frontmatter: MemoryFrontmatter;
  body: string;
  hasFrontmatter: boolean;
}

export interface MarkdownChunk {
  anchor: string;
  heading: string;
  content: string;
  summary: string;
}

const VALID_KINDS = new Set<MemoryKind>([
  'identity',
  'fact',
  'preference',
  'person',
  'project',
  'daily',
  'knowledge',
  'artifact',
]);

const VALID_TRUST = new Set<MemoryTrustLevel>([
  'auto',
  'verified',
  'owner_override',
]);

export function sha256(text: string): string {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

export function normalizeRelativePath(relPath: string): string {
  return relPath.replace(/\\/g, '/').replace(/^\/+/, '');
}

export function inferMemoryKind(relativePath: string): MemoryKind {
  const norm = normalizeRelativePath(relativePath).toLowerCase();
  if (norm === 'identity.md') return 'identity';
  if (norm.startsWith('daily/')) return 'daily';
  if (norm.startsWith('memory/people/')) return 'person';
  if (norm.startsWith('memory/projects/')) return 'project';
  if (norm.startsWith('memory/')) return 'fact';
  if (norm.startsWith('knowledge/')) return 'knowledge';
  if (norm.startsWith('artifacts/')) return 'artifact';
  return 'fact';
}

export function parseMemoryMarkdown(
  raw: string,
  relativePath: string,
): ParsedMemoryMarkdown {
  const normalized = raw.replace(/\r\n/g, '\n');
  const match = normalized.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  if (!match) {
    return {
      frontmatter: { kind: inferMemoryKind(relativePath) },
      body: normalized,
      hasFrontmatter: false,
    };
  }

  const fmBlock = match[1];
  const body = match[2] ?? '';
  const fm: MemoryFrontmatter = {};
  const lines = fmBlock.split('\n');
  let activeListKey: 'sources' | null = null;

  for (const line of lines) {
    const listItem = line.match(/^\s*-\s+(.+)$/);
    if (listItem && activeListKey === 'sources') {
      fm.sources = [...(fm.sources ?? []), stripQuotes(listItem[1].trim())];
      continue;
    }
    activeListKey = null;

    const kv = line.match(/^([a-zA-Z0-9_]+)\s*:\s*(.*)$/);
    if (!kv) continue;
    const key = kv[1];
    const val = kv[2].trim();

    if (key === 'id' && val) {
      fm.id = stripQuotes(val);
    } else if (key === 'kind') {
      const k = stripQuotes(val) as MemoryKind;
      if (VALID_KINDS.has(k)) fm.kind = k;
    } else if (key === 'trust_level') {
      const t = stripQuotes(val) as MemoryTrustLevel;
      if (VALID_TRUST.has(t)) fm.trust_level = t;
    } else if (key === 'updated_at' && val) {
      fm.updated_at = stripQuotes(val);
    } else if (key === 'valid_until' && val) {
      fm.valid_until = stripQuotes(val);
    } else if (key === 'sources' || key === 'source_event_ids') {
      if (!val) {
        activeListKey = 'sources';
        fm.sources = fm.sources ?? [];
      } else if (val.startsWith('[') && val.endsWith(']')) {
        const inner = val.slice(1, -1).trim();
        fm.sources = inner
          ? inner
              .split(',')
              .map((s) => stripQuotes(s.trim()))
              .filter(Boolean)
          : [];
      } else {
        fm.sources = [stripQuotes(val)].filter(Boolean);
      }
    }
  }

  if (!fm.kind) {
    fm.kind = inferMemoryKind(relativePath);
  }
  return { frontmatter: fm, body, hasFrontmatter: true };
}

export function serializeMemoryMarkdown(
  frontmatter: MemoryFrontmatter,
  body: string,
): string {
  const lines: string[] = ['---'];
  if (frontmatter.id) lines.push(`id: ${frontmatter.id}`);
  if (frontmatter.kind) lines.push(`kind: ${frontmatter.kind}`);
  if (frontmatter.trust_level) {
    lines.push(`trust_level: ${frontmatter.trust_level}`);
  }
  if (frontmatter.sources && frontmatter.sources.length > 0) {
    const unique = [...new Set(frontmatter.sources.filter(Boolean))];
    lines.push(`sources: [${unique.join(', ')}]`);
  }
  if (frontmatter.updated_at) {
    lines.push(`updated_at: ${frontmatter.updated_at}`);
  }
  if (frontmatter.valid_until) {
    lines.push(`valid_until: ${frontmatter.valid_until}`);
  }
  lines.push('---');

  const cleanBody = body.replace(/\r\n/g, '\n').replace(/^\n+/, '');
  return `${lines.join('\n')}\n\n${cleanBody.endsWith('\n') ? cleanBody : `${cleanBody}\n`}`;
}

export function chunkMarkdownSections(
  body: string,
  maxChunkChars = 900,
): MarkdownChunk[] {
  const normalized = body.replace(/\r\n/g, '\n').trim();
  if (!normalized) {
    return [
      {
        anchor: 'sec-0',
        heading: '',
        content: '',
        summary: '(空文件)',
      },
    ];
  }

  const lines = normalized.split('\n');
  const sections: Array<{ heading: string; lines: string[] }> = [];
  let current = { heading: '', lines: [] as string[] };

  for (const line of lines) {
    const headingMatch = line.match(/^(#{1,3})\s+(.+)$/);
    if (headingMatch) {
      if (current.lines.some((l) => l.trim().length > 0) || current.heading) {
        sections.push(current);
      }
      current = { heading: headingMatch[2].trim(), lines: [line] };
    } else {
      current.lines.push(line);
    }
  }
  if (current.lines.some((l) => l.trim().length > 0) || current.heading) {
    sections.push(current);
  }

  const chunks: MarkdownChunk[] = [];
  let idx = 0;
  for (const sec of sections) {
    const text = sec.lines.join('\n').trim();
    if (!text) continue;
    if (text.length <= maxChunkChars) {
      chunks.push({
        anchor: `sec-${idx++}`,
        heading: sec.heading,
        content: text,
        summary: makeSummary(text, sec.heading),
      });
    } else {
      const paragraphs = text.split(/\n{2,}/);
      let buffer = '';
      for (const para of paragraphs) {
        if (buffer && buffer.length + para.length + 2 > maxChunkChars) {
          chunks.push({
            anchor: `sec-${idx++}`,
            heading: sec.heading,
            content: buffer.trim(),
            summary: makeSummary(buffer, sec.heading),
          });
          buffer = para;
        } else {
          buffer = buffer ? `${buffer}\n\n${para}` : para;
        }
      }
      if (buffer.trim()) {
        chunks.push({
          anchor: `sec-${idx++}`,
          heading: sec.heading,
          content: buffer.trim(),
          summary: makeSummary(buffer, sec.heading),
        });
      }
    }
  }

  return chunks.length > 0
    ? chunks
    : [
        {
          anchor: 'sec-0',
          heading: '',
          content: normalized,
          summary: makeSummary(normalized, ''),
        },
      ];
}

export function tokenizeForFts(text: string): string {
  const tokens: string[] = [];
  // ASCII words / numbers
  const asciiMatches = text.match(/[a-zA-Z0-9_.-]{2,}/g);
  if (asciiMatches) {
    for (const word of asciiMatches) {
      tokens.push(word.toLowerCase());
    }
  }

  // CJK unigrams + bigrams for reliable Chinese FTS5 matching
  const cjkRuns = text.match(/[\u4e00-\u9fff]+/g);
  if (cjkRuns) {
    for (const run of cjkRuns) {
      for (let i = 0; i < run.length; i++) {
        tokens.push(run[i]);
        if (i + 1 < run.length) {
          tokens.push(run.slice(i, i + 2));
        }
      }
    }
  }

  return tokens.join(' ');
}

export function buildSafeFtsMatchQuery(query: string): string {
  const terms: string[] = [];
  const asciiMatches = query.match(/[a-zA-Z0-9_.-]{2,}/g);
  if (asciiMatches) {
    for (const w of asciiMatches) {
      terms.push(`"${w.toLowerCase().replace(/"/g, '')}"`);
    }
  }
  const cjkRuns = query.match(/[\u4e00-\u9fff]+/g);
  if (cjkRuns) {
    for (const run of cjkRuns) {
      if (run.length === 1) {
        terms.push(`"${run}"`);
      } else {
        for (let i = 0; i < run.length - 1; i++) {
          terms.push(`"${run.slice(i, i + 2)}"`);
        }
      }
    }
  }
  const unique = [...new Set(terms)].slice(0, 16);
  return unique.join(' OR ');
}

function makeSummary(text: string, heading: string): string {
  const plain = text
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/\s+/g, ' ')
    .trim();
  const base = heading && !plain.startsWith(heading) ? `${heading}: ${plain}` : plain;
  return base.length > 140 ? `${base.slice(0, 140)}...` : base;
}

function stripQuotes(value: string): string {
  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  ) {
    return value.slice(1, -1);
  }
  return value;
}
