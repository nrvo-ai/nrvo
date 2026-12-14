// Reads of the resolved transcript for the variant's own features (dashboards, search by meaning,
// the knowledge module's lint through the variant, media housekeeping). The variant calls these
// instead of querying the module's tables; callers check access first.

import type { DbOrTx } from '@nrvo/kernel-pg';
import { and, asc, desc, eq, inArray, isNotNull, sql } from 'drizzle-orm';
import { sttRuns, transcriptTurns as ts } from './schema.ts';

export type TurnRow = typeof ts.$inferSelect;

/** A session's turns in time order (all lanes). */
export function sessionTurns(db: DbOrTx, sessionId: string): Promise<TurnRow[]> {
  return db.select().from(ts).where(eq(ts.sessionId, sessionId)).orderBy(asc(ts.startSec));
}

/** One recording's turns in time order. */
export function recordingTurns(db: DbOrTx, recordingId: string): Promise<TurnRow[]> {
  return db.select().from(ts).where(eq(ts.audioSegmentId, recordingId)).orderBy(asc(ts.startSec));
}

/** Seconds and turns per speaker label, most talk first (dashboards speaker_talk_time). */
export function talkTime(
  db: DbOrTx,
  sessionId: string,
): Promise<{ speaker: string; seconds: number; turns: number }[]> {
  return db
    .select({
      speaker: ts.speaker,
      seconds: sql<number>`round(sum(${ts.endSec} - ${ts.startSec})::numeric, 1)::float`,
      turns: sql<number>`count(*)::int`,
    })
    .from(ts)
    .where(eq(ts.sessionId, sessionId))
    .groupBy(ts.speaker)
    .orderBy(desc(sql`2`));
}

/** Distinct speaker labels, words and the span from first to last word of a session (seconds). */
export async function transcriptStats(
  db: DbOrTx,
  sessionId: string,
): Promise<{ speakers: number; words: number; speechSec: number }> {
  const [row] = await db
    .select({
      speakers: sql<number>`count(distinct ${ts.speaker})::int`,
      words: sql<number>`coalesce(sum(jsonb_array_length(${ts.words})),0)::int`,
      speechSec: sql<number>`coalesce(max(${ts.endSec}) - min(${ts.startSec}),0)::float`,
    })
    .from(ts)
    .where(eq(ts.sessionId, sessionId));
  return row ?? { speakers: 0, words: 0, speechSec: 0 };
}

/**
 * The words said in each range (speaker labels included), lower-cased, keyed by range `i`.
 * Ranges of sessions without turns there are left out. The caller filters to sessions the
 * actor may read.
 */
export async function rangeTexts(
  db: DbOrTx,
  ranges: { i: number; sessionId: string; startSec: number; endSec: number }[],
): Promise<Map<number, string>> {
  if (!ranges.length) return new Map();
  const json = JSON.stringify(
    ranges.map((r) => ({ i: r.i, sid: r.sessionId, s: r.startSec, e: r.endSec })),
  );
  const rows = await db.execute<{ i: number; text: string }>(sql`
    select c.i, lower(string_agg(t.speaker || ' ' || t.text, ' ')) as text
    from jsonb_to_recordset(${json}::jsonb) as c(i int, sid text, s float8, e float8)
    join ${ts} t on t.session_id = c.sid and t.start_sec < c.e and t.end_sec > c.s
    group by c.i`);
  return new Map(rows.map((r) => [Number(r.i), r.text]));
}

/** S3 keys of the stored runs of these sessions (media sweep: what is still referenced). */
export async function runBlobKeys(db: DbOrTx, sessionIds: string[]): Promise<string[]> {
  if (!sessionIds.length) return [];
  const rows = await db
    .select({ blobKey: sttRuns.blobKey })
    .from(sttRuns)
    .where(and(inArray(sttRuns.sessionId, sessionIds), isNotNull(sttRuns.blobKey)));
  return rows.map((r) => r.blobKey!);
}
