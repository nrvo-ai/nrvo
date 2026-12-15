// Search by meaning over document sections: each section (long ones are already cut into parts of
// about 3000 characters) is embedded with its document title and heading trail in front, and kept
// in the kernel's text_vectors under md5(model, input). The input is built by one SQL expression
// (sectionInput) both when embedding and when searching, so the two always agree on the hash.

import {
  type DbOrTx,
  embed,
  embeddingModel,
  ensureTextVectors,
  textVectors,
  vectorLiteral,
} from '@nrvo/kernel-pg';
import { and, eq, type SQL, sql } from 'drizzle-orm';
import { docSections, documents } from './schema.ts';

/** Characters of one embedded text at most. */
const EMBED_MAX_CHARS = 6000;

/** What a section is embedded as: title, heading trail, then its text. */
export const sectionInput = sql<string>`left(coalesce(${docSections.docTitle}, '') || E'\\n' || coalesce(${docSections.headingPath}, ${docSections.heading}) || E'\\n\\n' || ${docSections.text}, ${EMBED_MAX_CHARS})`;

/** The text_vectors key of a section's input for `model` (as the kernel's textHash). */
const sectionHash = (model: string) => sql<string>`md5(${model} || E'\\n' || ${sectionInput})`;

/** The sections a space searches: those of the newest snapshot of each approved document. */
const searchable = (spaceId?: string) =>
  and(
    eq(documents.latestSnapshotId, docSections.snapshotId),
    eq(documents.status, 'approved'),
    spaceId ? eq(documents.spaceId, spaceId) : undefined,
  );

/**
 * Embed sections that have no vector yet (a snapshot's after extraction, or the backlog of every
 * searchable section), at most `max`. Returns how many it embedded; 0 when embeddings are off.
 */
export async function embedDocSections(
  db: DbOrTx,
  opts: { snapshotId?: string; max?: number } = {},
): Promise<number> {
  const model = embeddingModel();
  if (!model) return 0;
  const max = opts.max ?? 256;
  const rows = await db
    .select({ input: sectionInput })
    .from(docSections)
    .innerJoin(
      documents,
      opts.snapshotId ? eq(documents.latestSnapshotId, docSections.snapshotId) : searchable(),
    )
    .leftJoin(
      textVectors,
      and(eq(textVectors.model, model), eq(textVectors.hash, sectionHash(model))),
    )
    .where(
      and(
        opts.snapshotId ? eq(docSections.snapshotId, opts.snapshotId) : undefined,
        sql`${textVectors.hash} is null`,
      ),
    )
    .limit(max);
  return ensureTextVectors(
    db,
    rows.map((r) => r.input),
    max,
  );
}

const QUERY_INSTRUCT = 'Given a question, retrieve the document passage that answers it';

/** A section found by meaning (cosine with the query, at or above MEANING_FLOOR). */
export const MEANING_FLOOR = 0.35;

/**
 * Searchable sections of a space ranked by meaning, best first (at most `limit`, those at or
 * above MEANING_FLOOR), as section ids with their score. Null when embeddings are off.
 */
export async function meaningSections(
  db: DbOrTx,
  spaceId: string,
  query: string,
  limit: number,
  extra?: SQL,
): Promise<{ id: string; score: number }[] | null> {
  const model = embeddingModel();
  if (!model) return null;
  const [v] = await embed([`Instruct: ${QUERY_INSTRUCT}\nQuery: ${query.slice(0, 2000)}`]);
  const q = vectorLiteral(v!);
  const score = sql<number>`1 - (${textVectors.embedding} <=> ${q}::halfvec)`;
  const rows = await db
    .select({ id: docSections.id, score })
    .from(docSections)
    .innerJoin(documents, searchable(spaceId))
    .innerJoin(
      textVectors,
      and(eq(textVectors.model, model), eq(textVectors.hash, sectionHash(model))),
    )
    .where(and(sql`${score} >= ${MEANING_FLOOR}`, extra))
    .orderBy(sql`${textVectors.embedding} <=> ${q}::halfvec`)
    .limit(limit);
  return rows.map((r) => ({ id: r.id, score: Number(r.score) }));
}
