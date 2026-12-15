import {
  formatFrames,
  type OpInput,
  parseTimecode,
  type Session,
  type SessionDetail,
  type TranscriptJob,
  transportElapsed,
} from '@autologger/contract';
import { badRequest, type Ctx, conflict, defineOp, newId, snapshot } from '@nrvo/kernel-pg';
import { deletePrefix } from '@nrvo/kernel-pg/storage';
import { and, asc, desc, eq, inArray, isNotNull, isNull, type SQL, sql } from 'drizzle-orm';
import {
  readableShowCondition,
  requireSession,
  requireShow,
  showAccessMap,
} from '../core/authz.ts';
import { changeMessage } from '../core/bus.ts';
import { schema } from '../db/client.ts';
import { deleteScopeRows } from '../db/scopeRows.ts';
import { storageConfigured, sttConfigured } from '../env.ts';
import { toJob, withJobEstimates } from '../media/jobs.ts';
import { cancelSttJob, requireStt } from '../media/stt.ts';
import { sessionPrefix, showPrefix } from '../storageKeys.ts';
import { iso, userRefs } from './map.ts';

const { categories, events, jobs, sessions, shows } = schema;

const aggregates = {
  eventCount: sql<number>`(select count(*)::int from events e where e.session_id = ${sessions.id})`,
  audioSeconds: sql<number>`(select coalesce(sum(a.duration_sec), 0)::float from audio_segments a where a.session_id = ${sessions.id} and a.status <> 'failed')`,
  segTotal: sql<number>`(select count(*)::int from audio_segments a where a.session_id = ${sessions.id})`,
  segDone: sql<number>`(select count(*)::int from audio_segments a where a.session_id = ${sessions.id} and a.status = 'transcribed')`,
  segFailed: sql<number>`(select count(*)::int from audio_segments a where a.session_id = ${sessions.id} and a.status = 'failed')`,
  /** A session-level transcript (transcript.import without an audio segment) exists. */
  imported: sql<boolean>`exists (select 1 from stt_runs r where r.session_id = ${sessions.id} and r.audio_segment_id is null and r.active)`,
};

function transcriptStatus(
  total: number,
  done: number,
  failed: number,
  imported: boolean,
): Session['transcriptStatus'] {
  // An imported session-level transcript stands for the whole session.
  if (imported) return 'done';
  if (total === 0) return 'none';
  if (done === total) return 'done';
  if (failed > 0 && done + failed === total) return done > 0 ? 'partial' : 'failed';
  return done > 0 ? 'partial' : 'pending';
}

/** One session's transcriptStatus (as in sessions.get), without loading the session. */
export async function sessionTranscriptStatus(
  ctx: Ctx,
  sessionId: string,
): Promise<Session['transcriptStatus']> {
  const a = schema.audioSegments;
  const [row] = await ctx.db
    .select({
      segTotal: sql<number>`count(*)::int`,
      segDone: sql<number>`(count(*) filter (where ${a.status} = 'transcribed'))::int`,
      segFailed: sql<number>`(count(*) filter (where ${a.status} = 'failed'))::int`,
      imported: sql<boolean>`exists (select 1 from stt_runs r where r.session_id = ${sessionId} and r.audio_segment_id is null and r.active)`,
    })
    .from(a)
    .where(eq(a.sessionId, sessionId));
  return row ? transcriptStatus(row.segTotal, row.segDone, row.segFailed, row.imported) : 'none';
}

export async function loadSessions(
  ctx: Ctx,
  where: SQL | undefined,
  limit = 500,
): Promise<Session[]> {
  const rows = await ctx.db
    .select({ s: sessions, show: shows, ...aggregates })
    .from(sessions)
    .innerJoin(shows, eq(shows.id, sessions.showId))
    .where(and(readableShowCondition(ctx, sessions.showId), where))
    .orderBy(desc(sessions.createdAt))
    .limit(limit);
  const access = await showAccessMap(ctx, [
    ...new Map(rows.map((r) => [r.show.id, r.show])).values(),
  ]);
  const users = await userRefs(
    ctx.db,
    rows.map((r) => r.s.createdBy),
  );
  return rows
    .filter((r) => access.has(r.show.id))
    .map(({ s, show, eventCount, audioSeconds, segTotal, segDone, segFailed, imported }) => ({
      id: s.id,
      showId: s.showId,
      showName: show.name,
      title: s.title,
      episode: s.episode,
      episodeDate: s.episodeDate,
      notes: s.notes,
      frameRate: s.frameRate,
      startOffsetFrames: s.startOffsetFrames,
      isRolling: s.isRolling,
      rollStartedAt: iso(s.rollStartedAt),
      elapsedFrames: s.elapsedFrames,
      take: s.take,
      eventCount,
      audioSeconds,
      transcriptStatus: transcriptStatus(segTotal, segDone, segFailed, imported),
      sourceKind: s.sourceKind,
      sourceUrl: s.sourceUrl,
      keyTerms: s.keyTerms,
      transcriptionEngine: s.transcriptionEngine,
      transcriptionQuality: s.transcriptionQuality,
      transcriptionStyle: s.transcriptionStyle,
      archivedAt: iso(s.archivedAt),
      createdAt: s.createdAt.toISOString(),
      updatedAt: s.updatedAt.toISOString(),
      createdBy: s.createdBy ? (users.get(s.createdBy) ?? null) : null,
      access: access.get(show.id)!,
    }));
}

export async function getSession(ctx: Ctx, sessionId: string): Promise<Session> {
  const [s] = await loadSessions(ctx, eq(sessions.id, sessionId), 1);
  return s!;
}

/** The unfinished job expected to finish last that leads to the session's transcript, or null. */
async function transcriptJob(ctx: Ctx, sessionId: string): Promise<TranscriptJob | null> {
  const rows = await ctx.db
    .select()
    .from(jobs)
    .where(
      and(
        eq(jobs.sessionId, sessionId),
        inArray(jobs.status, ['queued', 'running']),
        // Waveform jobs don't lead to the transcript.
        inArray(jobs.kind, ['transcribe', 'youtube_import']),
      ),
    );
  if (!rows.length) return null;
  const list = await withJobEstimates(ctx.db, rows.map(toJob), { untilTranscript: true });
  // No estimate (no history, or waiting out a retry) sorts as the latest.
  const last = list.reduce((a, b) =>
    (b.etaSec ?? Number.POSITIVE_INFINITY) > (a.etaSec ?? Number.POSITIVE_INFINITY) ? b : a,
  );
  return {
    id: last.id,
    kind: last.kind,
    status: last.status as TranscriptJob['status'],
    ...(last.queuePosition !== undefined ? { queuePosition: last.queuePosition } : {}),
    ...(last.etaSec !== undefined ? { etaSec: last.etaSec } : {}),
  };
}

/** Publish the session's new state to its live subscribers. */
export async function publishSession(ctx: Ctx, sessionId: string): Promise<Session> {
  const s = await getSession(ctx, sessionId);
  ctx.publish(`scope:session:${sessionId}`, { type: 'transport', session: s });
  ctx.publish(`scope:session:${sessionId}`, changeMessage('session', 'upsert', sessionId, s));
  // Companion devices following the show pick the live/newest session from show-level changes.
  ctx.publish(`scope:show:${s.showId}`, { type: 'show_changed', showId: s.showId, entity: 'show' });
  return s;
}

function defaultTitle(show: typeof shows.$inferSelect, episode: string, date: string): string {
  if (show.titleSuffix === 'episode') return `${show.code} ${episode}`.trim();
  if (show.titleSuffix === 'none') return show.name;
  return `${show.code} ${date}`;
}

/**
 * Atomically take `count` consecutive episode numbers from the show counter; returns the first.
 * Safe against concurrent session creation (one UPDATE … RETURNING).
 */
export async function reserveEpisodes(ctx: Ctx, showId: string, count: number): Promise<number> {
  const [row] = await ctx.db
    .update(shows)
    .set({ nextEpisode: sql`${shows.nextEpisode} + ${count}` })
    .where(eq(shows.id, showId))
    .returning({ next: shows.nextEpisode });
  return row!.next - count;
}

defineOp({
  name: 'sessions.list',
  description:
    'Sessions you can access, newest first. Filter by show; archived sessions are excluded unless asked for.',
  kind: 'read',
  surfaces: ['web', 'mcp'],
  async run(ctx, { showId, includeArchived, limit }) {
    if (showId) await requireShow(ctx, showId, 'read');
    return loadSessions(
      ctx,
      and(
        showId ? eq(sessions.showId, showId) : undefined,
        includeArchived ? undefined : isNull(sessions.archivedAt),
      ),
      limit,
    );
  },
});

defineOp({
  name: 'sessions.get',
  description:
    'One session: metadata, transport state, frame rate, event count and transcript status. transcriptJob is the queued or running background job that will produce the transcript, or null when none is (then transcriptStatus is final: done, partial, failed or none; done only means transcription finished — it may have found no speech, e.g. a music-only video, which transcript_text reports as "(transcript is empty: no speech detected)"): {id, kind, status, queuePosition?, etaSec?}. kind is "transcribe", or "youtube_import" while a YouTube import is still downloading (its transcription is queued when the download finishes). With several (one per audio segment) it is the one expected to finish last. queuePosition means the same as in jobs.list; etaSec is a rough estimate in seconds until the transcript is ready: for a youtube_import it includes the expected transcription time when the video length was read at import (media.importPlaylist and media.importYoutube read it; if YouTube did not say, it covers the download only, an underestimate); wait for the job with jobs.list (sessionId, waitSec, kinds ["youtube_import","transcribe"]). Waveform jobs (timeline drawing only) never count as transcriptJob. For agents it also lists the show\'s event buttons in hotkey order as categories: [{ id, name, kind, options?, onLabel?, offLabel? }] — pass a name as `category` to events_create / events_createMany (a "dropdown" lists its options and a "toggle" its onLabel / offLabel: the values it takes as `value`), so no categories_list call is needed.',
  kind: 'read',
  surfaces: ['web', 'mcp'],
  async run(ctx, { sessionId }): Promise<SessionDetail> {
    await requireSession(ctx, sessionId, 'read');
    const session = await getSession(ctx, sessionId);
    const detail = { ...session, transcriptJob: await transcriptJob(ctx, sessionId) };
    // Agents log events by button name; the web keeps its own live categories.list.
    if (ctx.actor.via !== 'mcp') return detail;
    const buttons = await ctx.db
      .select({
        id: categories.id,
        name: categories.name,
        kind: categories.kind,
        options: categories.options,
        onLabel: categories.onLabel,
        offLabel: categories.offLabel,
      })
      .from(categories)
      .where(eq(categories.showId, session.showId))
      .orderBy(asc(categories.position));
    return {
      ...detail,
      categories: buttons.map(({ options, onLabel, offLabel, ...b }) =>
        b.kind === 'dropdown'
          ? { ...b, options }
          : b.kind === 'toggle'
            ? { ...b, onLabel, offLabel }
            : b,
      ),
    };
  },
});

defineOp({
  name: 'sessions.create',
  description:
    "Create a session in a show. Title defaults from the show code and date or episode number. Omit `episode` to take the show's next episode number; the counter is advanced atomically, so parallel calls get distinct numbers. An explicit whole-number `episode` (e.g. \"19\") at or above the counter moves it past that number (next default becomes 20); non-numeric episodes (e.g. \"12b\") leave it alone. `keyTerms`: names and jargon to favour when this session's audio is transcribed (e.g. the guest's name), at most 50 terms of up to 50 characters and 1000 characters in total. They are sent before the show's key terms; if the two lists together exceed those limits, the show terms that don't fit are dropped. Prefer session terms for anything that is not said in every session: the transcriber pushes key terms into audio that doesn't contain them.",
  kind: 'write',
  surfaces: ['web', 'mcp'],
  async run(ctx, input) {
    const { show } = await requireShow(ctx, input.showId, 'write');
    const id = await insertSession(ctx, show, input);
    ctx.publish(`scope:show:${show.id}`, { type: 'show_changed', showId: show.id, entity: 'show' });
    return getSession(ctx, id);
  },
});

/**
 * Insert a session as sessions.create does (default title, episode from the show counter);
 * returns its id. The caller authorized write access to the show and publishes show_changed.
 */
export async function insertSession(
  ctx: Ctx,
  show: typeof shows.$inferSelect,
  input: Omit<OpInput<'sessions.create'>, 'showId'>,
): Promise<string> {
  const frameRate = input.frameRate ?? show.defaultFrameRate;
  let startOffsetFrames = 0;
  if (input.startTimecode) {
    const f = parseTimecode(input.startTimecode, frameRate);
    if (f === null) throw badRequest('Start timecode is not valid for this frame rate.');
    startOffsetFrames = f;
  }
  const date = input.episodeDate ?? new Date().toISOString().slice(0, 10);
  // Advance the show's counter atomically in this transaction: the row lock serializes parallel
  // creates, so each default number is handed out once.
  let episode = input.episode;
  if (!episode) {
    const [row] = await ctx.db
      .update(shows)
      .set({ nextEpisode: sql`${shows.nextEpisode} + 1` })
      .where(eq(shows.id, show.id))
      .returning({ next: shows.nextEpisode });
    episode = String(row!.next - 1);
  } else if (/^\d{1,9}$/.test(episode)) {
    await ctx.db
      .update(shows)
      .set({
        nextEpisode: sql`greatest(${shows.nextEpisode}, ${Number(episode) + 1})`,
      })
      .where(eq(shows.id, show.id));
  }
  const id = newId('ses');
  await ctx.db.insert(sessions).values({
    id,
    showId: show.id,
    title: input.title || defaultTitle(show, episode, date),
    episode,
    episodeDate: date,
    notes: input.notes ?? '',
    keyTerms: [...new Set(input.keyTerms ?? [])],
    frameRate,
    startOffsetFrames,
    createdBy: ctx.actor.user.id,
  });
  return id;
}

/** The session clock as the change log stores it; undo restores exactly these fields. */
export const clockOf = (s: {
  frameRate: number;
  startOffsetFrames: number;
  elapsedFrames: number;
}) => ({
  frameRate: s.frameRate,
  startOffsetFrames: s.startOffsetFrames,
  elapsedFrames: s.elapsedFrames,
});

/** Elapsed frames (no start offset) at `to` fps for the same seconds as `frames` at `from` fps. */
export const rescaleElapsed = (frames: number, from: number, to: number) =>
  Math.round((frames / from) * to);

defineOp({
  name: 'sessions.update',
  description:
    "Edit session metadata; only the fields you pass change. Returns the updated session. Frame rate and start timecode can only change while the transport is stopped (else conflict). `frameRate` is frames per second and may be fractional (e.g. 23.976, 29.97). Changing `frameRate` without `startTimecode` keeps the start timecode as written (01:00:00:00 stays 01:00:00:00); if its frames field does not exist at the new rate (e.g. :29 going to 24 fps) the call fails with bad_request, so pass `startTimecode` too. `retime` says what happens to logged events when the clock changes: 'keep_seconds' (default) keeps every event at the same atSec (seconds from the session start, lined up with audio and transcript) by converting its stored frames, so event timecodes are re-read on the new clock; 'keep_frames' keeps the stored frame counts and timecodes, so atSec shifts (use it only when event timecodes were typed from an external timecode source and the session clock was set wrong). A clock change that would leave any logged event before the new start timecode (negative atSec) fails with bad_request naming how many and the earliest; nothing is clamped, so move or delete those events or choose an earlier startTimecode. Either way the recorded clock (elapsed time) keeps its seconds; topics and transcript are in seconds and never move. A clock change is recorded in the change log together with each retimed event as one group: undo it with changes_revertGroup (groupId from changes_list), not event by event. `keyTerms` replaces this session's transcription key terms (same limits as in sessions_create; [] clears them); they apply to transcriptions that run from now on, so re-transcribe (media_retranscribe) to use them on audio already transcribed. `transcriptionEngine` (`deepgram` | `stt`), `transcriptionQuality` (`fast` | `accurate`, stt only) and `transcriptionStyle` (`verbatim` | `clean`, stt accurate only) override the show's transcription settings (shows_update) for this session; null goes back to the show's. They apply to transcriptions from now on (media_retranscribe also takes one-off engine/quality/style). Choosing `stt` fails with unavailable when the server has no stt service. Other metadata, key-term and transcription-setting changes are not in the change log and cannot be undone from it.",
  kind: 'write',
  surfaces: ['web', 'mcp'],
  async run(ctx, { sessionId, startTimecode, retime = 'keep_seconds', ...patch }) {
    // Locked: event writes hold the session row FOR SHARE, so none resolves against the old clock.
    const { session } = await requireSession(ctx, sessionId, 'write', 'update');
    const set: Partial<typeof sessions.$inferInsert> = Object.fromEntries(
      Object.entries(patch).filter(([, v]) => v !== undefined),
    );
    if ((set.frameRate !== undefined || startTimecode) && session.isRolling) {
      throw conflict('Stop the transport before changing frame rate or start timecode.');
    }
    if (set.keyTerms) set.keyTerms = [...new Set(set.keyTerms)];
    if (set.transcriptionEngine === 'stt') requireStt();
    if (startTimecode) {
      const f = parseTimecode(startTimecode, set.frameRate ?? session.frameRate);
      if (f === null) throw badRequest('Start timecode is not valid for this frame rate.');
      set.startOffsetFrames = f;
    } else if (set.frameRate !== undefined && set.frameRate !== session.frameRate) {
      // Keep the start timecode label: re-read it at the new rate rather than keeping its frames.
      const current = formatFrames(session.startOffsetFrames, session.frameRate);
      const f = parseTimecode(current, set.frameRate);
      if (f === null) {
        throw badRequest(
          `The start timecode ${current} is not valid at ${set.frameRate} fps; pass startTimecode with frameRate.`,
        );
      }
      set.startOffsetFrames = f;
    }
    const before = clockOf(session);
    const frameRate = set.frameRate ?? before.frameRate;
    const startOffsetFrames = set.startOffsetFrames ?? before.startOffsetFrames;
    const after = clockOf({
      frameRate,
      startOffsetFrames,
      // The recorded clock keeps its seconds (elapsed frames exclude the start offset).
      elapsedFrames: rescaleElapsed(before.elapsedFrames, before.frameRate, frameRate),
    });
    const clockMoved =
      frameRate !== before.frameRate || startOffsetFrames !== before.startOffsetFrames;
    if (clockMoved) {
      await refuseEventsBeforeStart(ctx, sessionId, before, after, retime);
      set.elapsedFrames = after.elapsedFrames;
      if (retime === 'keep_seconds') await retimeEvents(ctx, session, before, after);
    }
    await ctx.db
      .update(sessions)
      .set({ ...set, updatedAt: new Date() })
      .where(eq(sessions.id, sessionId));
    if (clockMoved) {
      // Recorded last, so the change log's folded row for this call names the clock change.
      await ctx.record({
        entity: 'session',
        entityId: sessionId,
        kind: 'update',
        summary: `Changed session clock (${clockLabel(before)} → ${clockLabel(after)})`,
        showId: session.showId,
        sessionId,
        before,
        after,
      });
      // Every event's atSec (keep_frames) or timecode (keep_seconds) changed.
      ctx.publish(`scope:session:${sessionId}`, { type: 'invalidate', entity: 'event' });
    }
    return publishSession(ctx, sessionId);
  },
});

export type Clock = ReturnType<typeof clockOf>;

const clockLabel = (c: Clock) =>
  `${c.frameRate} fps from ${formatFrames(c.startOffsetFrames, c.frameRate)}`;

/** An event's frames on clock `to` after a clock change from `from` that keeps its seconds. */
const keepSecondsFrames = (from: Clock, to: Clock) =>
  sql`${to.startOffsetFrames}::bigint + round((${events.timecodeFrames} - ${from.startOffsetFrames}::bigint)::numeric / ${from.frameRate}::numeric * ${to.frameRate}::numeric)::bigint`;

/**
 * Refuse a clock change that would leave a logged event before the new start timecode (a
 * negative atSec). With keep_frames that is any event earlier than the new start; with
 * keep_seconds only events already before the start (logged before #229 was fixed). Events are
 * not clamped or moved silently: the caller moves or deletes them, or picks another start.
 */
async function refuseEventsBeforeStart(
  ctx: Ctx,
  sessionId: string,
  from: Clock,
  to: Clock,
  retime: 'keep_seconds' | 'keep_frames',
): Promise<void> {
  const frames =
    retime === 'keep_seconds' ? keepSecondsFrames(from, to) : sql`${events.timecodeFrames}`;
  const [found] = await ctx.db
    .select({ n: sql<number>`count(*)::int`, first: sql<number>`min(${frames})::float8` })
    .from(events)
    .where(and(eq(events.sessionId, sessionId), sql`${frames} < ${to.startOffsetFrames}`));
  if (!found?.n) return;
  const firstSec = Math.round(((found.first - to.startOffsetFrames) / to.frameRate) * 1000) / 1000;
  throw badRequest(
    `${found.n} logged event${found.n > 1 ? 's' : ''} would fall before the start timecode ${formatFrames(to.startOffsetFrames, to.frameRate)} (earliest at atSec ${firstSec}). Move or delete ${found.n > 1 ? 'them' : 'it'} first, or choose an earlier startTimecode${retime === 'keep_frames' ? " or retime 'keep_seconds'" : ''}.`,
  );
}

/**
 * Convert every timed event of the session from clock `from` to clock `to` in one statement so
 * it keeps its seconds from the session start; each moved event is recorded for undo.
 */
async function retimeEvents(
  ctx: Ctx,
  session: { id: string; showId: string },
  from: Clock,
  to: Clock,
): Promise<void> {
  const timed = and(eq(events.sessionId, session.id), isNotNull(events.timecodeFrames));
  // Row locks keep the before snapshots exact (event undo does not take the session lock).
  const rows = await ctx.db.select().from(events).where(timed).for('update');
  if (rows.length === 0) return;
  const updated = await ctx.db
    .update(events)
    .set({
      timecodeFrames: keepSecondsFrames(from, to),
      updatedAt: new Date(),
    })
    .where(timed)
    .returning();
  const prev = new Map(rows.map((r) => [r.id, r]));
  await ctx.recordMany(
    updated
      .filter((r) => prev.get(r.id)?.timecodeFrames !== r.timecodeFrames)
      .map((r) => ({
        entity: 'event' as const,
        entityId: r.id,
        kind: 'update' as const,
        summary: `Retimed ${r.category} event to the new session clock`,
        showId: session.showId,
        sessionId: session.id,
        before: snapshot(prev.get(r.id)),
        after: snapshot(r),
      })),
  );
}

defineOp({
  name: 'sessions.archive',
  description: 'Archive or restore a session.',
  kind: 'write',
  surfaces: ['web'],
  async run(ctx, { sessionId, archived }) {
    const { session } = await requireSession(ctx, sessionId, 'write');
    if (archived && session.isRolling) throw conflict('Stop the transport before archiving.');
    await ctx.db
      .update(sessions)
      .set({ archivedAt: archived ? new Date() : null, updatedAt: new Date() })
      .where(eq(sessions.id, sessionId));
    return publishSession(ctx, sessionId);
  },
});

/**
 * Remove the stored objects (audio, waveform peaks) of deleted sessions once the deletion
 * commits. Their rows cascade in Postgres; the bucket does not.
 */
export function deleteSessionMedia(ctx: Ctx, sessionIds: string[]): void {
  if (!storageConfigured || sessionIds.length === 0) return;
  ctx.afterCommit(async () => {
    for (const id of sessionIds) {
      try {
        await deletePrefix(sessionPrefix(id));
      } catch (e) {
        console.warn(`could not delete objects of session ${id}: ${(e as Error).message}`);
      }
    }
  });
}

/**
 * Cancel, once the deletion commits, the stt service jobs of transcriptions that are queued or
 * running for these sessions (or only for one recording, `segmentId`): their worker would stop
 * polling at its next check, but the service would keep transcribing deleted audio. Call it
 * before the rows go (the job rows cascade with their session). The service job id is in the
 * job's `payload.stt.jobId` (worker/handlers.ts).
 */
export async function cancelSttJobsOf(
  ctx: Ctx,
  scope: { sessionIds: string[]; segmentId?: string },
): Promise<void> {
  if (!sttConfigured || scope.sessionIds.length === 0) return;
  const rows = await ctx.db
    .select({ sttJobId: sql<string>`${jobs.payload}->'stt'->>'jobId'` })
    .from(jobs)
    .where(
      and(
        eq(jobs.kind, 'transcribe'),
        inArray(jobs.status, ['queued', 'running']),
        inArray(jobs.sessionId, scope.sessionIds),
        sql`${jobs.payload}->'stt'->>'jobId' is not null`,
        scope.segmentId ? sql`${jobs.payload}->>'segmentId' = ${scope.segmentId}` : undefined,
      ),
    );
  if (!rows.length) return;
  ctx.afterCommit(async () => {
    await Promise.all(rows.map((r) => cancelSttJob(r.sttJobId)));
  });
}

/** Like deleteSessionMedia, for show-level objects (video compilations) of deleted shows. */
export function deleteShowMedia(ctx: Ctx, showIds: string[]): void {
  if (!storageConfigured || showIds.length === 0) return;
  ctx.afterCommit(async () => {
    for (const id of showIds) {
      try {
        await deletePrefix(showPrefix(id));
      } catch (e) {
        console.warn(`could not delete objects of show ${id}: ${(e as Error).message}`);
      }
    }
  });
}

defineOp({
  name: 'sessions.delete',
  description:
    'Permanently delete a session and everything in it (owner/admin), including its stored audio and waveforms.',
  kind: 'write',
  surfaces: ['web'],
  async run(ctx, { sessionId }) {
    const { session } = await requireSession(ctx, sessionId, 'manage');
    await cancelSttJobsOf(ctx, { sessionIds: [sessionId] });
    await deleteScopeRows(ctx.db, { sessionIds: [sessionId] });
    await ctx.db.delete(sessions).where(eq(sessions.id, sessionId));
    deleteSessionMedia(ctx, [sessionId]);
    ctx.publish(`scope:session:${sessionId}`, { type: 'closed', reason: 'deleted' });
    // The show's session list and jobs (deleted with the session) changed: show socket.
    ctx.publish(`scope:show:${session.showId}`, {
      type: 'show_changed',
      showId: session.showId,
      entity: 'show',
    });
    ctx.publish(`scope:show:${session.showId}`, { type: 'invalidate', entity: 'job' });
    return { deleted: true };
  },
});

// ── transport ────────────────────────────────────────────────

defineOp({
  name: 'transport.start',
  description: 'Start rolling the session clock. Each start begins a new take.',
  kind: 'write',
  surfaces: ['web', 'companion'],
  async run(ctx, { sessionId }) {
    const { session } = await requireSession(ctx, sessionId, 'write');
    if (session.archivedAt) throw conflict('This session is archived.');
    if (!session.isRolling) {
      await ctx.db
        .update(sessions)
        .set({
          isRolling: true,
          rollStartedAt: new Date(),
          take: session.take + 1,
          updatedAt: new Date(),
        })
        .where(and(eq(sessions.id, sessionId), eq(sessions.isRolling, false)));
    }
    return publishSession(ctx, sessionId);
  },
});

defineOp({
  name: 'transport.stop',
  description: 'Stop the session clock; elapsed time is kept.',
  kind: 'write',
  surfaces: ['web', 'companion'],
  async run(ctx, { sessionId }) {
    const { session } = await requireSession(ctx, sessionId, 'write');
    if (session.isRolling) {
      const elapsed = transportElapsed({
        isRolling: true,
        rollStartedAt: iso(session.rollStartedAt),
        elapsedFrames: session.elapsedFrames,
        take: session.take,
        frameRate: session.frameRate,
        startOffsetFrames: session.startOffsetFrames,
      });
      await ctx.db
        .update(sessions)
        .set({
          isRolling: false,
          rollStartedAt: null,
          elapsedFrames: elapsed,
          updatedAt: new Date(),
        })
        .where(eq(sessions.id, sessionId));
    }
    return publishSession(ctx, sessionId);
  },
});

defineOp({
  name: 'transport.reset',
  description: 'Reset the stopped session clock to its start timecode.',
  kind: 'write',
  surfaces: ['web'],
  async run(ctx, { sessionId }) {
    const { session } = await requireSession(ctx, sessionId, 'write');
    if (session.isRolling) throw conflict('Stop the transport before resetting it.');
    await ctx.db
      .update(sessions)
      .set({ elapsedFrames: 0, updatedAt: new Date() })
      .where(eq(sessions.id, sessionId));
    return publishSession(ctx, sessionId);
  },
});
