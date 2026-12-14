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
import { plainText } from './contract/index.ts';
import { wikiPages } from './schema.ts';

const HEADING = /^(#{1,6})\s+(.+?)\s*#*\s*$/;
const FENCE = /^\s*(```|~~~)/;

export interface Section {
  /** Headings from the top of the page down to this part ([] before the first heading). */
  trail: string[];
  markdown: string;
}

/** A body cut at its Markdown headings (not inside code fences), each part with its trail. */
export function pageSections(bodyMd: string): Section[] {
  const out: Section[] = [{ trail: [], markdown: '' }];
  const stack: { level: number; text: string }[] = [];
  let fenced = false;
  for (const line of bodyMd.split('\n')) {
    if (FENCE.test(line)) fenced = !fenced;
    const h = fenced ? null : HEADING.exec(line);
    if (h) {
      const level = h[1]!.length;
      while (stack.length && stack.at(-1)!.level >= level) stack.pop();
      stack.push({ level, text: plainText(h[2]!).trim() });
      out.push({ trail: stack.map((s) => s.text), markdown: '' });
      continue;
    }
    out.at(-1)!.markdown += `${line}\n`;
  }
  return out.filter((s) => s.trail.length || s.markdown.trim());
}

/** Characters of plain text per chunk, about (a long section is cut at block boundaries). */
const CHUNK_CHARS = 1500;
/** Chunks shorter than this say too little to embed on their own. */
const CHUNK_MIN_CHARS = 20;
/** Characters of one embedded text at most. */
const EMBED_MAX_CHARS = 6000;

export interface WikiChunk {
  trail: string[];
  /** The chunk as read (links and citations as their labels). */
  text: string;
  /** What is embedded: page title and heading trail, then the text. */
  input: string;
}

/** A page's chunks: its sections, long ones cut at blank lines and list items. */
export function wikiChunks(title: string, bodyMd: string): WikiChunk[] {
  const out: WikiChunk[] = [];
  for (const s of pageSections(bodyMd)) {
    const blocks = s.markdown
      .split(/\n(?=\s*\n)|\n(?=\s{0,3}(?:[-*+]|\d{1,3}[.)])\s)/)
      .map((b) => plainText(b).replace(/\s+/g, ' ').trim())
      .filter(Boolean);
    let cur = '';
    const flush = () => {
      if (cur.length >= CHUNK_MIN_CHARS || (cur && !out.length)) {
        const head = [title, ...s.trail].join(' > ');
        out.push({
          trail: s.trail,
          text: cur,
          input: `${head}\n\n${cur}`.slice(0, EMBED_MAX_CHARS),
        });
      }
      cur = '';
    };
    for (const b of blocks) {
      if (cur && cur.length + b.length + 1 > CHUNK_CHARS) flush();
      cur = cur ? `${cur} ${b}` : b;
    }
    flush();
  }
  return out;
}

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
