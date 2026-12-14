// The embedding client every module uses for search by meaning: an OpenAI-compatible
// `/embeddings` endpoint (EMBED_URL; Ollama locally, maybe apps/stt later). It only turns text
// into vectors. Modules add their own instructions to the input and store their own vectors;
// short texts shared across modules are cached in kernel.text_vectors (key: textHash).

import { createHash } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { PermanentError } from './jobs.ts';
import type { DbOrTx } from './register.ts';
import { EMBED_DIMS, textVectors } from './schema.ts';

export interface EmbeddingConfig {
  url: string;
  apiKey: string | null;
  model: string;
}

let config: () => EmbeddingConfig | null = () => null;

/** Where the endpoint is: read on every call, so a changed setting applies at once. */
export function configureEmbeddings(get: () => EmbeddingConfig | null): void {
  config = get;
}

/** Texts per request. */
const BATCH = 32;
const TIMEOUT_MS = 120_000;

/**
 * Unit-length vectors (cosine = dot product) of `inputs`, in input order. Fails with a
 * PermanentError when no endpoint is configured, the endpoint rejects the request (400/404) or
 * the model's vectors don't fit the database (EMBED_DIMS).
 */
export async function embed(inputs: string[]): Promise<number[][]> {
  const c = config();
  if (!c) throw new PermanentError('Embeddings are not configured (EMBED_URL).');
  const { url, apiKey, model } = c;
  const out: number[][] = [];
  for (let i = 0; i < inputs.length; i += BATCH) {
    const res = await fetch(`${url}/embeddings`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
      },
      body: JSON.stringify({ model, input: inputs.slice(i, i + BATCH) }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!res.ok) {
      const body = (await res.text()).slice(0, 300);
      const err = `Embedding request failed (${res.status}): ${body}`;
      throw res.status === 404 || res.status === 400 ? new PermanentError(err) : new Error(err);
    }
    const json = (await res.json()) as { data: { index: number; embedding: number[] }[] };
    for (const d of [...json.data].sort((a, b) => a.index - b.index)) {
      if (d.embedding.length !== EMBED_DIMS)
        throw new PermanentError(
          `EMBED_MODEL ${model} returns ${d.embedding.length} dimensions; the database stores ${EMBED_DIMS} (Qwen3-Embedding-4B).`,
        );
      const norm = Math.hypot(...d.embedding) || 1;
      out.push(d.embedding.map((x) => x / norm));
    }
  }
  return out;
}

/** A pgvector literal for a SQL parameter (`${vec}::halfvec`). */
export const vectorLiteral = (v: number[]): string =>
  `[${v.map((x) => x.toPrecision(5)).join(',')}]`;

/** md5 of model + text: the key of text_vectors. */
export const textHash = (model: string, text: string): string =>
  createHash('md5').update(`${model}\n${text}`).digest('hex');

/** The configured embedding model, or null when embeddings are off (no EMBED_URL). */
export function embeddingModel(): string | null {
  return config()?.model ?? null;
}

/** Texts embedded per call of textScores / ensureTextVectors at most, unless told otherwise. */
const EMBED_PER_CALL = 256;

/**
 * Embed and keep (text_vectors) the passages among `texts` that have no vector yet for the
 * configured model, at most `max` per call (the rest wait for a later call). Returns how many it
 * embedded; 0 when embeddings are off.
 */
export async function ensureTextVectors(
  db: DbOrTx,
  texts: string[],
  max = EMBED_PER_CALL,
): Promise<number> {
  const model = embeddingModel();
  if (!model || !texts.length) return 0;
  const byHash = new Map(texts.map((t) => [textHash(model, t), t]));
  const have = new Set<string>();
  const hashes = [...byHash.keys()];
  for (let i = 0; i < hashes.length; i += 500) {
    const rows = await db
      .select({ hash: textVectors.hash })
      .from(textVectors)
      .where(
        sql`${textVectors.model} = ${model} and ${textVectors.hash} in (${sql.join(
          hashes.slice(i, i + 500).map((h) => sql`${h}`),
          sql`, `,
        )})`,
      );
    for (const r of rows) have.add(r.hash);
  }
  const missing = hashes.filter((h) => !have.has(h)).slice(0, max);
  if (!missing.length) return 0;
  const vectors = await embed(missing.map((h) => byHash.get(h)!));
  await db
    .insert(textVectors)
    .values(missing.map((hash, i) => ({ hash, model, embedding: vectors[i]! })))
    .onConflictDoNothing();
  return missing.length;
}

/**
 * Cosine similarity of each passage in `texts` with `query` (a unit vector from embed), from
 * text_vectors: passages without a vector are embedded first (at most `max`, see
 * ensureTextVectors), and a passage still without one scores null. All null when embeddings are
 * off.
 */
export async function textScores(
  db: DbOrTx,
  query: number[],
  texts: string[],
  max = EMBED_PER_CALL,
): Promise<(number | null)[]> {
  const model = embeddingModel();
  if (!model || !texts.length) return texts.map(() => null);
  await ensureTextVectors(db, texts, max);
  const hashes = texts.map((t) => textHash(model, t));
  const unique = [...new Set(hashes)];
  const q = vectorLiteral(query);
  const score = new Map<string, number>();
  for (let i = 0; i < unique.length; i += 500) {
    const rows = await db.execute<{ hash: string; score: number }>(
      sql`select hash, 1 - (embedding <=> ${q}::halfvec) as score from ${textVectors}
        where model = ${model} and hash in (${sql.join(
          unique.slice(i, i + 500).map((h) => sql`${h}`),
          sql`, `,
        )})`,
    );
    for (const r of rows) score.set(r.hash, Number(r.score));
  }
  return hashes.map((h) => score.get(h) ?? null);
}
