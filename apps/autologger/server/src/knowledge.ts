// AutoLogger as host of the knowledge module (packages/knowledge): its spaces are shows, its
// sources are sessions, its logged items (topics, events) are what the graph tags, and wiki
// uploads live in its object storage. Imported first by ops/index.ts, so the module is configured
// before any op runs.

import { framesToAtSec, type Moment } from '@autologger/contract';
import type { Ctx, DbOrTx, ScopeCtx } from '@nrvo/kernel-pg';
import { deleteObject, getObjectBytes, headObject, requireStorage } from '@nrvo/kernel-pg/storage';
import { configureKnowledge, type KnowledgeHost, type SourceInfo } from '@nrvo/knowledge';
import { rangeTexts, transcriptChangesSince } from '@nrvo/transcripts';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { readableShowCondition } from './core/authz.ts';
import { schema } from './db/client.ts';
import { env } from './env.ts';
import {
  WIKI_UPLOAD_MAX_BYTES,
  WIKI_UPLOAD_ROUTE,
  WIKI_UPLOAD_URL_TTL_SEC,
  wikiUploadKeyFor,
} from './storageKeys.ts';

const { sessions, shows, topics, events } = schema;

const sourceColumns = {
  id: sessions.id,
  showId: sessions.showId,
  title: sessions.title,
  episode: sessions.episode,
  episodeDate: sessions.episodeDate,
  createdAt: sessions.createdAt,
};

/** readableShowCondition wants an op context; host calls carry only the actor and transaction. */
const asCtx = (ctx: ScopeCtx) => ctx as Ctx;

export async function topicMoments(
  ctx: Ctx,
  k: { sessions: ReadonlyMap<string, { id: string; title: string; date: string }> },
  sessionIds: string[],
): Promise<Moment[]> {
  if (!sessionIds.length) return [];
  const rows = await ctx.db.select().from(topics).where(inArray(topics.sessionId, sessionIds));
  return rows.map((t) => {
    const s = k.sessions.get(t.sessionId)!;
    return {
      kind: 'topic' as const,
      id: t.id,
      sessionId: s.id,
      sessionTitle: s.title,
      sessionDate: s.date,
      startSec: t.startSec,
      endSec: t.durationSec > 0 ? t.startSec + t.durationSec : null,
      title: t.title,
      text: t.summary ? `${t.title} — ${t.summary}` : t.title,
      entities: [],
      rank: 0,
    };
  });
}

/**
 * Editorial notes ("Note" events, e.g. "speakers named by hand") are about the recording, not its
 * content: findable by query, but never tagged with entities.
 */
export const isNote = (m: Moment) => m.kind === 'event' && m.title.trim().toLowerCase() === 'note';

export async function eventMoments(
  ctx: Ctx,
  k: { sessions: ReadonlyMap<string, { id: string; title: string; date: string }> },
  sessionIds: string[],
): Promise<Moment[]> {
  if (!sessionIds.length) return [];
  const rows = await ctx.db.select().from(events).where(inArray(events.sessionId, sessionIds));
  // The session clock (frame rate, start offset) turns an event's timecode into seconds.
  const clocks = new Map(
    (
      await ctx.db
        .select({
          id: sessions.id,
          frameRate: sessions.frameRate,
          startOffsetFrames: sessions.startOffsetFrames,
        })
        .from(sessions)
        .where(inArray(sessions.id, [...new Set(rows.map((e) => e.sessionId))]))
    ).map((c) => [c.id, c]),
  );
  return rows
    .filter((e) => e.timecodeFrames !== null)
    .map((e) => {
      const s = k.sessions.get(e.sessionId)!;
      return {
        kind: 'event' as const,
        id: e.id,
        sessionId: s.id,
        sessionTitle: s.title,
        sessionDate: s.date,
        // Events logged before the session start are clamped to 0, as search does.
        startSec: Math.max(0, framesToAtSec(e.timecodeFrames!, clocks.get(e.sessionId)!)),
        endSec: null,
        title: e.category,
        text: [e.message, e.value].filter(Boolean).join(' — ') || e.category,
        entities: [],
        rank: 0,
      };
    });
}

export const autologgerKnowledgeHost: KnowledgeHost = {
  async teamSpaces(db: DbOrTx, teamId) {
    return (await db.select({ id: shows.id }).from(shows).where(eq(shows.teamId, teamId))).map(
      (r) => r.id,
    );
  },

  async readableSpaces(ctx, teamId) {
    return (
      await ctx.db
        .select({ id: shows.id })
        .from(shows)
        .where(and(eq(shows.teamId, teamId), readableShowCondition(asCtx(ctx), shows.id)))
    ).map((r) => r.id);
  },

  async lockSpace(db: DbOrTx, showId) {
    const rows = await db.execute(sql`select 1 from shows where id = ${showId} for key share`);
    return rows.length > 0;
  },

  async spaceTeam(db: DbOrTx, spaceId) {
    const [show] = await db
      .select({ teamId: shows.teamId })
      .from(shows)
      .where(eq(shows.id, spaceId));
    return show?.teamId ?? null;
  },

  async space(ctx, spaceId) {
    const [show] = await ctx.db
      .select({ id: shows.id, name: shows.name, code: shows.code })
      .from(shows)
      .where(eq(shows.id, spaceId));
    return show ?? null;
  },

  async spaceSources(ctx, spaceIds): Promise<SourceInfo[]> {
    if (!spaceIds.length) return [];
    return ctx.db.select(sourceColumns).from(sessions).where(inArray(sessions.showId, spaceIds));
  },

  async readableSources(ctx, teamId, ids): Promise<SourceInfo[]> {
    if (!ids.length) return [];
    return ctx.db
      .select(sourceColumns)
      .from(sessions)
      .innerJoin(shows, eq(shows.id, sessions.showId))
      .where(
        and(
          inArray(sessions.id, ids),
          eq(shows.teamId, teamId),
          readableShowCondition(asCtx(ctx), shows.id),
        ),
      );
  },

  async sourceEnds(ctx, teamId, ids) {
    const audioEnd = new Map<string, number | null>();
    if (!ids.length) return audioEnd;
    for (const s of await ctx.db
      .select({
        id: sessions.id,
        // Raw SQL: drizzle leaves columns unqualified in a single-table select, so ${sessions.id}
        // would bind to the subquery's own id.
        end: sql<
          number | null
        >`(select max(a.start_sec + a.duration_sec)::float from audio_segments a where a.session_id = sessions.id and a.status <> 'failed')`,
      })
      .from(sessions)
      .where(
        and(
          inArray(
            sessions.showId,
            ctx.db
              .select({ id: shows.id })
              .from(shows)
              .where(and(eq(shows.teamId, teamId), readableShowCondition(asCtx(ctx), shows.id))),
          ),
          inArray(sessions.id, ids),
        ),
      ))
      audioEnd.set(s.id, s.end);
    return audioEnd;
  },

  async sourceRefs(ctx, teamId) {
    const byRef = new Map<string, string | null>();
    for (const r of await ctx.db
      .select({ id: sessions.id, code: shows.code, episode: sessions.episode })
      .from(sessions)
      .innerJoin(shows, eq(shows.id, sessions.showId))
      .where(and(eq(shows.teamId, teamId), readableShowCondition(asCtx(ctx), shows.id)))) {
      const ep = /^0*(\d+)$/.exec(r.episode ?? '')?.[1];
      if (!r.code || !ep) continue;
      const key = `${r.code.toUpperCase()}-${ep}`;
      byRef.set(key, byRef.has(key) ? null : r.id);
    }
    return byRef;
  },

  async sourceText(ctx, teamId, ranges) {
    // Only sessions of this team the actor can read; their words come from the transcripts module.
    const ids = [...new Set(ranges.map((r) => r.sourceId))];
    const readable = new Set(
      ids.length
        ? (
            await ctx.db
              .select({ id: sessions.id })
              .from(sessions)
              .innerJoin(shows, eq(shows.id, sessions.showId))
              .where(
                and(
                  inArray(sessions.id, ids),
                  eq(shows.teamId, teamId),
                  readableShowCondition(asCtx(ctx), shows.id),
                ),
              )
          ).map((r) => r.id)
        : [],
    );
    return rangeTexts(
      ctx.db,
      ranges
        .filter((r) => readable.has(r.sourceId))
        .map((r) => ({ i: r.i, sessionId: r.sourceId, startSec: r.startSec, endSec: r.endSec })),
    );
  },

  async taggedMoments(ctx, sources, sourceIds) {
    const k = { sessions: sources };
    const [topicRows, eventRows] = await Promise.all([
      topicMoments(asCtx(ctx), k, sourceIds),
      eventMoments(asCtx(ctx), k, sourceIds),
    ]);
    return {
      moments: [...topicRows, ...eventRows],
      untagged: new Set(eventRows.filter(isNote).map((m) => m.id)),
    };
  },

  storage: {
    require: requireStorage,
    head: headObject,
    getBytes: getObjectBytes,
    delete: deleteObject,
    uploadKey: wikiUploadKeyFor,
    uploadUrl: (uploadId) => `${env.publicUrl}${WIKI_UPLOAD_ROUTE}/${uploadId}`,
    maxBytes: WIKI_UPLOAD_MAX_BYTES,
    urlTtlSec: WIKI_UPLOAD_URL_TTL_SEC,
  },

  publicUrl: () => env.publicUrl,
  transcriptChanges: (db, ids, since) => transcriptChangesSince(db, ids, since),
};

configureKnowledge(autologgerKnowledgeHost);
