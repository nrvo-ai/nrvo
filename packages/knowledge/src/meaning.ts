// Search by meaning over wiki pages: each page cut into its heading sections, long sections into
// chunks of about CHUNK_CHARS at paragraph and list-item boundaries, each chunk prefixed with the
// page title and its heading trail (so a chunk read alone still says what it is about), embedded
// once and kept in the kernel's text_vectors. Used by wiki.search (Study) and the variant's
// worker (embedWikiBacklog).

import {
  type Ctx,
  type DbOrTx,
  embed,
  embeddingModel,
  ensureTextVectors,
  textScores,
} from '@nrvo/kernel-pg';
import { desc, isNull } from 'drizzle-orm';
import { wikiPages } from './schema.ts';
import { wikiChunks } from './sections.ts';

export { pageSections, type Section, type WikiChunk, wikiChunks } from './sections.ts';

const QUERY_INSTRUCT = 'Given a question, retrieve the wiki passage that answers it';

/** A query as the embedding model expects it (Qwen3-Embedding is instruction-aware). */
export async function embedWikiQuery(query: string): Promise<number[] | null> {
  if (!embeddingModel()) return null;
  const [v] = await embed([`Instruct: ${QUERY_INSTRUCT}\nQuery: ${query.slice(0, 2000)}`]);
  return v ?? null;
}

/**
 * Chunks embedded per search at most: the worker's backlog pass embeds the rest, and until then
 * they are found by words only. Small, so a search never waits long on the endpoint.
 */
const EMBED_PER_SEARCH = 128;
/** A page counts as found by meaning when its best chunk scores at least this. */
export const MEANING_FLOOR = 0.35;

export interface MeaningHit {
  pageId: string;
  score: number;
  /** The best chunk. */
  trail: string[];
  text: string;
}

/**
 * Pages ranked by their best chunk's cosine with `query`, best first, those at or above
 * MEANING_FLOOR only. Null when embeddings are off.
 */
export async function meaningRank(
  ctx: Ctx,
  pages: { id: string; title: string; bodyMd: string }[],
  query: string,
): Promise<MeaningHit[] | null> {
  const q = await embedWikiQuery(query);
  if (!q) return null;
  const chunks = pages.flatMap((p) =>
    wikiChunks(p.title, p.bodyMd).map((c) => ({ ...c, pageId: p.id })),
  );
  const scores = await textScores(
    ctx.db,
    q,
    chunks.map((c) => c.input),
    EMBED_PER_SEARCH,
  );
  const best = new Map<string, MeaningHit>();
  chunks.forEach((c, i) => {
    const score = scores[i];
    if (score == null || score < MEANING_FLOOR) return;
    const had = best.get(c.pageId);
    if (!had || score > had.score)
      best.set(c.pageId, { pageId: c.pageId, score, trail: c.trail, text: c.text });
  });
  return [...best.values()].sort((a, b) => b.score - a.score);
}

/** Pages whose chunks the backlog pass looks at, most recently changed first. */
const BACKLOG_PAGES = 1000;

/**
 * Embed chunks of live wiki pages that have no vector yet (most recently changed pages first), at
 * most `max`, so a search seldom has to embed on the spot. A variant's worker calls it now and
 * then. Returns how many it embedded; 0 when embeddings are off.
 */
export async function embedWikiBacklog(db: DbOrTx, max = 256): Promise<number> {
  if (!embeddingModel()) return 0;
  const rows = await db
    .select({ title: wikiPages.title, bodyMd: wikiPages.bodyMd })
    .from(wikiPages)
    .where(isNull(wikiPages.deletedAt))
    .orderBy(desc(wikiPages.updatedAt))
    .limit(BACKLOG_PAGES);
  return ensureTextVectors(
    db,
    rows.flatMap((p) => wikiChunks(p.title, p.bodyMd).map((c) => c.input)),
    max,
  );
}
