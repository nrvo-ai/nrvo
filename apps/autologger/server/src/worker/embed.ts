// The `embed` job: a session's transcript windows and YouTube comments as vectors, and comments
// without a timestamp matched to the window they describe (`meaning` anchors). Incremental: an
// unchanged window or an already embedded comment is not sent again.

import { newId, setProgress } from '@nrvo/kernel-pg';
import { ensureMigrated, sessionTurns } from '@nrvo/transcripts';
import { and, asc, eq, inArray, isNull, or, type SQL, sql } from 'drizzle-orm';
import { db, schema } from '../db/client.ts';
import { env } from '../env.ts';
import {
  buildWindows,
  classifyReactions,
  embedTexts,
  MATCH_MIN_MARGIN,
  MATCH_MIN_SCORE,
  MATCH_SKIP_START_SEC,
  type WindowContext,
} from '../media/embeddings.ts';
import type { JobRow } from '../media/jobs.ts';

const {
  transcriptWindows,
  youtubeComments,
  youtubeCommentAnchors,
  youtubeCommentVectors,
  youtubeCommentFetches,
  sessionEmbeddings,
  sessions,
  shows,
  speakers,
  topics,
} = schema;

/** Comments shorter than this (letters) say too little to place ("lol", "🔥🔥"). */
const COMMENT_MIN_LETTERS = 12;
/** Windows each comment is compared against at most when finding its best and runner-up. */
const MATCH_CANDIDATES = 12;
const INSERT_CHUNK = 200;

/**
 * A fingerprint of the metadata window headers come from (windowHeader): the show's name, the
 * session's title and date, its level-1 topics, and the current names of the team speakers its
 * transcript names (`speakerIds`, a text[] expression: the ids the job read, stored with the
 * embedding state so the stale check never scans the transcript). Stored with the embedding
 * state; when it changes the session is re-embedded (only the windows whose header changed are
 * sent again). One SQL expression for both sides, so the worker's stale check and the job agree.
 * Primary-key and index lookups only (sessions, shows, topics_session, speakers).
 */
export const contextKeySql = (sessionId: SQL, speakerIds: SQL) => sql`(select md5(concat_ws(chr(31),
    sh.name, s.title,
    coalesce(s.episode_date::text, to_char(s.created_at at time zone 'UTC', 'YYYY-MM-DD')),
    (select string_agg(concat_ws(chr(30), t.start_sec, t.duration_sec, t.title, t.summary), chr(29)
       order by t.start_sec, t.id) from topics t where t.session_id = s.id and t.level = 1),
    (select string_agg(sp.id || ':' || sp.name, chr(29) order by sp.id) from speakers sp
       where sp.id = any(${speakerIds}))))
  from sessions s join shows sh on sh.id = s.show_id where s.id = ${sessionId})`;

/** A JS list of ids as a text[] SQL expression. */
const textArray = (ids: string[]) =>
  sql`coalesce((select array_agg(x order by x) from jsonb_array_elements_text(${JSON.stringify(ids)}::jsonb) x), '{}')::text[]`;

/**
 * The session's window context (show, title, date, chapters), its speakers' current names and
 * the fingerprint, read in one snapshot so the key always matches the context the windows use.
 */
async function windowContext(sessionId: string, speakerIds: string[]) {
  return db.transaction(
    async (tx) => {
      const [row] = await tx
        .select({
          show: shows.name,
          title: sessions.title,
          date: sql<string>`coalesce(${sessions.episodeDate}::text, to_char(${sessions.createdAt} at time zone 'UTC', 'YYYY-MM-DD'))`,
          key: sql<string | null>`${contextKeySql(sql`${sessionId}`, textArray(speakerIds))}`,
        })
        .from(sessions)
        .innerJoin(shows, eq(shows.id, sessions.showId))
        .where(eq(sessions.id, sessionId));
      if (!row) return null;
      const chapters = await tx
        .select({
          startSec: topics.startSec,
          durationSec: topics.durationSec,
          title: topics.title,
          summary: topics.summary,
        })
        .from(topics)
        .where(and(eq(topics.sessionId, sessionId), eq(topics.level, 1)))
        .orderBy(asc(topics.startSec), asc(topics.id));
      const names = speakerIds.length
        ? await tx
            .select({ id: speakers.id, name: speakers.name })
            .from(speakers)
            .where(inArray(speakers.id, speakerIds))
        : [];
      const context: WindowContext = {
        show: row.show,
        sessionTitle: row.title,
        date: row.date,
        topics: chapters.map((t) => ({
          startSec: t.startSec,
          endSec: t.durationSec > 0 ? t.startSec + t.durationSec : null,
          title: t.title,
          summary: t.summary,
        })),
      };
      return { key: row.key, context, names: new Map(names.map((r) => [r.id, r.name])) };
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' },
  );
}

export async function runEmbed(job: JobRow): Promise<string> {
  const sessionId = job.sessionId!;
  // A session still on its pre-v2 transcript is moved first (its windows come from turns).
  await db.transaction((tx) => ensureMigrated(tx, sessionId));
  const model = env.embed.model;
  // 1. Windows. Read the newest edit first: an edit landing while this runs makes the session
  // stale again (transcript_at, or the context key), and the sweep embeds it once more.
  const segs = await sessionTurns(db, sessionId);
  const transcriptAt = segs.reduce<Date | null>(
    (m, s) => (!m || s.updatedAt > m ? s.updatedAt : m),
    null,
  );
  // Team speakers by their current name (a renamed speaker reads as the new name at once).
  const speakerIds = [...new Set(segs.flatMap((t) => (t.speakerId ? [t.speakerId] : [])))].sort();
  const ctx = await windowContext(sessionId, speakerIds);
  if (!ctx) return 'Session was deleted';
  const names = ctx.names;
  const windows = buildWindows(
    segs.map((t) => ({ ...t, speaker: (t.speakerId && names.get(t.speakerId)) || t.speaker })),
    model,
    ctx.context,
  );
  const have = await db
    .select({ id: transcriptWindows.id, hash: transcriptWindows.hash })
    .from(transcriptWindows)
    .where(eq(transcriptWindows.sessionId, sessionId));
  const kept = new Map(have.map((w) => [w.hash, w.id]));
  const fresh = windows.filter((w) => !kept.has(w.hash));
  await setProgress(job, `Embedding ${fresh.length} of ${windows.length} transcript windows`);
  const vectors = fresh.length
    ? await embedTexts(
        'passage',
        fresh.map((w) => w.input),
      )
    : [];
  const wanted = new Set(windows.map((w) => w.hash));
  await db.transaction(async (tx) => {
    const stale = have.filter((w) => !wanted.has(w.hash)).map((w) => w.id);
    if (stale.length)
      await tx.delete(transcriptWindows).where(inArray(transcriptWindows.id, stale));
    // Unchanged text can move (a split or merge shifts a boundary): keep its times current.
    for (const w of windows) {
      const id = kept.get(w.hash);
      if (id)
        await tx
          .update(transcriptWindows)
          .set({ startSec: w.startSec, endSec: w.endSec })
          .where(eq(transcriptWindows.id, id));
    }
    const rows = fresh.map((w, i) => ({
      id: newId('twn'),
      sessionId,
      startSec: w.startSec,
      endSec: w.endSec,
      text: w.text,
      hash: w.hash,
      model,
      embedding: vectors[i]!,
    }));
    for (let i = 0; i < rows.length; i += INSERT_CHUNK)
      await tx.insert(transcriptWindows).values(rows.slice(i, i + INSERT_CHUNK));
  });

  // 2. Comments: top-level ones not embedded yet (a refetch replaces comments, so their vectors
  // cascade away with them).
  const [fetch] = await db
    .select({ fetchedAt: youtubeCommentFetches.fetchedAt })
    .from(youtubeCommentFetches)
    .where(eq(youtubeCommentFetches.sessionId, sessionId));
  const todo = await db
    .select({ id: youtubeComments.id, text: youtubeComments.text })
    .from(youtubeComments)
    .leftJoin(youtubeCommentVectors, eq(youtubeCommentVectors.commentRowId, youtubeComments.id))
    .where(
      and(
        eq(youtubeComments.sessionId, sessionId),
        isNull(youtubeComments.parentId),
        isNull(youtubeCommentVectors.commentRowId),
        sql`length(regexp_replace(${youtubeComments.text}, '[^[:alpha:]]', '', 'g')) >= ${COMMENT_MIN_LETTERS}`,
      ),
    );
  if (todo.length) {
    await setProgress(job, `Embedding ${todo.length} comments`);
    const cv = await embedTexts(
      'comment',
      todo.map((c) => c.text),
    );
    const rows = todo.map((c, i) => ({ commentRowId: c.id, sessionId, model, embedding: cv[i]! }));
    for (let i = 0; i < rows.length; i += INSERT_CHUNK)
      await db
        .insert(youtubeCommentVectors)
        .values(rows.slice(i, i + INSERT_CHUNK))
        .onConflictDoNothing();
  }
  // Reactions (enjoyed, complaint, other) of comments not classified yet: the ones embedded
  // above and every comment with a written timestamp (replies and short ones too, "33:55 brooo
  // ew"). Highlights leave complaints out.
  const unclassified = await db
    .select({ id: youtubeComments.id, text: youtubeComments.text })
    .from(youtubeComments)
    .where(
      and(
        eq(youtubeComments.sessionId, sessionId),
        isNull(youtubeComments.reaction),
        or(
          sql`exists (select 1 from youtube_comment_vectors v where v.comment_row_id = ${youtubeComments.id})`,
          sql`exists (select 1 from youtube_comment_anchors a where a.comment_row_id = ${youtubeComments.id} and a.source = 'timestamp')`,
        ),
      ),
    );
  if (unclassified.length) {
    await setProgress(job, `Classifying ${unclassified.length} comments`);
    const reactions = await classifyReactions(unclassified.map((c) => c.text));
    await db.transaction(async (tx) => {
      for (const reaction of ['enjoyed', 'complaint', 'other'] as const) {
        const ids = unclassified.filter((_, i) => reactions[i] === reaction).map((c) => c.id);
        for (let i = 0; i < ids.length; i += INSERT_CHUNK)
          await tx
            .update(youtubeComments)
            .set({ reaction })
            .where(inArray(youtubeComments.id, ids.slice(i, i + INSERT_CHUNK)));
      }
    });
  }
  // Vectors of another model can't be compared with this one's windows: drop and redo later.
  await db
    .delete(youtubeCommentVectors)
    .where(
      and(
        eq(youtubeCommentVectors.sessionId, sessionId),
        sql`${youtubeCommentVectors.model} <> ${model}`,
      ),
    );

  // 3. Match comments without a timestamp to their best window.
  await setProgress(job, 'Matching comments to the transcript');
  const candidates = await db.execute<{
    comment_row_id: string;
    start_sec: number;
    end_sec: number;
    score: number;
  }>(sql`select v.comment_row_id, w.start_sec, w.end_sec, w.score
    from youtube_comment_vectors v
    cross join lateral (
      select tw.start_sec, tw.end_sec, 1 - (tw.embedding <=> v.embedding) as score
      from transcript_windows tw
      where tw.session_id = v.session_id and tw.model = ${model}
        and tw.start_sec >= ${MATCH_SKIP_START_SEC}
      order by tw.embedding <=> v.embedding
      limit ${MATCH_CANDIDATES}
    ) w
    where v.session_id = ${sessionId} and v.model = ${model}
      and not exists (select 1 from youtube_comment_anchors a
        where a.comment_row_id = v.comment_row_id and a.source = 'timestamp')
    order by v.comment_row_id, w.score desc`);
  const byComment = new Map<string, { start_sec: number; end_sec: number; score: number }[]>();
  for (const r of candidates) {
    const list = byComment.get(r.comment_row_id) ?? [];
    list.push({
      start_sec: Number(r.start_sec),
      end_sec: Number(r.end_sec),
      score: Number(r.score),
    });
    byComment.set(r.comment_row_id, list);
  }
  const anchors: (typeof youtubeCommentAnchors.$inferInsert)[] = [];
  for (const [commentRowId, list] of byComment) {
    const best = list[0]!;
    // The runner-up must be somewhere else in the episode; none among the candidates: margin is
    // at least the gap to the last candidate.
    const other = list.find((w) => w.start_sec >= best.end_sec || w.end_sec <= best.start_sec);
    const margin = best.score - (other ?? list.at(-1)!).score;
    if (best.score >= MATCH_MIN_SCORE && margin >= MATCH_MIN_MARGIN)
      anchors.push({
        id: newId('yca'),
        commentRowId,
        sessionId,
        startSec: best.start_sec,
        endSec: best.end_sec,
        source: 'meaning',
        score: best.score,
      });
  }
  await db.transaction(async (tx) => {
    await tx
      .delete(youtubeCommentAnchors)
      .where(
        and(
          eq(youtubeCommentAnchors.sessionId, sessionId),
          eq(youtubeCommentAnchors.source, 'meaning'),
        ),
      );
    for (let i = 0; i < anchors.length; i += INSERT_CHUNK)
      await tx.insert(youtubeCommentAnchors).values(anchors.slice(i, i + INSERT_CHUNK));
    const [{ n } = { n: 0 }] = await tx.execute<{ n: number }>(
      sql`select count(*)::int as n from youtube_comment_vectors where session_id = ${sessionId}`,
    );
    const state = {
      model,
      transcriptAt,
      contextKey: ctx.key,
      speakerIds,
      commentsAt: fetch?.fetchedAt ?? null,
      windows: windows.length,
      comments: Number(n),
      matched: anchors.length,
      updatedAt: new Date(),
    };
    await tx
      .insert(sessionEmbeddings)
      .values({ sessionId, ...state })
      .onConflictDoUpdate({ target: sessionEmbeddings.sessionId, set: state });
  });
  return `${windows.length} windows (${fresh.length} embedded), ${todo.length} comments embedded, ${unclassified.length} classified, ${anchors.length} comments without a timestamp matched to the transcript`;
}

/** Edits must have been quiet this long before a re-embed (a cleanup pass makes many). */
const QUIET_SEC = 120;

/**
 * Sessions embedded before whose transcript, comments or window context (show name, session
 * title or date, level-1 topics, speaker names: contextKeySql) changed since (or whose model is
 * not the configured one, or with comments not classified yet), with no embed job queued or
 * running: the worker queues one for each (at low priority, `sweep`), once transcript and topic
 * edits have been quiet for QUIET_SEC, keeping at most `limit` such jobs queued.
 */
export async function staleEmbeddedSessions(limit = 20): Promise<string[]> {
  const rows = await db.execute<{ session_id: string }>(sql`
    select e.session_id from session_embeddings e
    where not exists (select 1 from jobs j where j.session_id = e.session_id and j.kind = 'embed'
        and j.status in ('queued', 'running'))
      and (e.model <> ${env.embed.model}
        or exists (select 1 from youtube_comments c where c.session_id = e.session_id
          and c.reaction is null and (
            exists (select 1 from youtube_comment_vectors v where v.comment_row_id = c.id)
            or exists (select 1 from youtube_comment_anchors a where a.comment_row_id = c.id
              and a.source = 'timestamp')))
        or exists (select 1 from youtube_comment_fetches f where f.session_id = e.session_id
          and f.fetched_at is distinct from e.comments_at)
        or (select max(s.updated_at) from transcript_turns s where s.session_id = e.session_id)
          is distinct from e.transcript_at
        or e.context_key is distinct from ${contextKeySql(sql`e.session_id`, sql`coalesce(e.speaker_ids, '{}')`)})
      and coalesce((select max(s.updated_at) from transcript_turns s
          where s.session_id = e.session_id), '-infinity') < now() - make_interval(secs => ${QUIET_SEC})
      and coalesce((select max(t.updated_at) from topics t where t.session_id = e.session_id),
          '-infinity') < now() - make_interval(secs => ${QUIET_SEC})
    -- At most limit sweep re-embeds wait at once: a backlog (a model change, headers added to
    -- every session) drains at the embedder's pace instead of piling up thousands of jobs.
    limit greatest(0, ${limit} - (select count(*) from jobs j where j.kind = 'embed'
      and j.status = 'queued' and j.payload->>'sweep' = 'true'))`);
  return rows.map((r) => r.session_id);
}
