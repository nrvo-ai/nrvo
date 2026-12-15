// AutoLogger as host of the transcripts module (packages/transcripts): its sources are sessions,
// their spaces shows, their recordings audio segments; transcription settings are the show's key
// terms and rules. Imported first by ops/index.ts (with knowledge.ts), so the module is configured
// before any op runs; the worker imports it too.

import { badRequest, type Ctx, conflict, notFound, type ScopeCtx } from '@nrvo/kernel-pg';
import { recordingStarts } from '@nrvo/media';
import { configureTranscripts, type TranscriptsHost } from '@nrvo/transcripts';
import { and, eq, inArray, or, sql } from 'drizzle-orm';
import {
  readableShowCondition,
  requireSession,
  requireShow,
  requireTeamRole,
} from './core/authz.ts';
import { changeMessage, sessionTopic, showTopic } from './core/bus.ts';
import { db, schema } from './db/client.ts';
import { env, sttConfigured } from './env.ts';
import { toAudioSegment } from './ops/map.ts';

const { sessions, shows, audioSegments, jobs, sessionEmbeddings } = schema;

/**
 * The session ops' helpers, loaded on first use: importing ops/sessions.ts here would register
 * the ops in another order (ops/index.ts decides it, and the MCP tool list follows it).
 */
const sessionOps = () => import('./ops/sessions.ts');

/** Host calls that only read carry the actor and transaction; the authz helpers want an op ctx. */
const asCtx = (ctx: ScopeCtx) => ctx as Ctx;

export const autologgerTranscriptsHost: TranscriptsHost = {
  speakerMatch: env.stt.match,

  voiceprintsChanged(ctx, teamId) {
    if (!sttConfigured) return;
    // Loaded on use: the profile builder imports this app's media and db modules.
    ctx.afterCommit(() =>
      import('./transcription/profile.ts')
        .then(({ syncTeamProfile }) => syncTeamProfile(db, teamId))
        .then(() => undefined)
        .catch((e) =>
          console.warn(
            `stt: could not resend the profile of team ${teamId}: ${(e as Error).message}`,
          ),
        ),
    );
  },

  async requireSource(ctx, sessionId, need, lock) {
    const { session, show } = await requireSession(ctx, sessionId, need, lock);
    return { id: session.id, showId: session.showId, teamId: show.teamId };
  },

  async requireSpace(ctx, showId, need) {
    await requireShow(ctx, showId, need);
  },

  async requireTeamMember(ctx, teamId) {
    await requireTeamRole(ctx, teamId, 'member');
  },

  async sourcesIn(ctx, where) {
    const rows =
      'showId' in where
        ? await ctx.db
            .select({ id: sessions.id })
            .from(sessions)
            .where(eq(sessions.showId, where.showId))
        : await ctx.db
            .select({ id: sessions.id })
            .from(sessions)
            .innerJoin(shows, eq(shows.id, sessions.showId))
            .where(
              and(eq(shows.teamId, where.teamId), readableShowCondition(asCtx(ctx), shows.id)),
            );
    return rows.map((r) => r.id);
  },

  async sourceLabels(db, ids) {
    if (!ids.length) return new Map();
    const rows = await db
      .select({ id: sessions.id, title: sessions.title, show: shows.name })
      .from(sessions)
      .innerJoin(shows, eq(shows.id, sessions.showId))
      .where(inArray(sessions.id, ids));
    return new Map(rows.map((r) => [r.id, { title: r.title, show: r.show }]));
  },

  async source(db, sessionId) {
    const [row] = await db
      .select({ showId: sessions.showId, teamId: shows.teamId })
      .from(sessions)
      .innerJoin(shows, eq(shows.id, sessions.showId))
      .where(eq(sessions.id, sessionId));
    return row ?? null;
  },

  recordingStarts: (db, ids) => recordingStarts(db, ids),

  async sourceStatus(ctx, sessionId) {
    return (await sessionOps()).sessionTranscriptStatus(asCtx(ctx), sessionId);
  },

  publishTranscript(ctx, sessionId) {
    ctx.publish(sessionTopic(sessionId), { type: 'invalidate', entity: 'transcript' });
  },

  async transcriptionSettings(db, showId) {
    const [show] = await db
      .select({ keyTerms: shows.keyTerms, transcriptRules: shows.transcriptRules })
      .from(shows)
      .where(eq(shows.id, showId));
    return show ?? { keyTerms: [], transcriptRules: [] };
  },

  async setTranscriptionSettings(ctx, showId, next) {
    await ctx.db
      .update(shows)
      .set({ keyTerms: next.keyTerms, transcriptRules: next.transcriptRules })
      .where(eq(shows.id, showId));
    ctx.publish(showTopic(showId), { type: 'show_changed', showId, entity: 'show' });
  },

  async prepareImport(ctx, session, audioSegmentId) {
    let offsetSec = 0;
    let label: string | null = null;
    let prev: { ordinal: number; status: string; error: string | null } | undefined;
    if (audioSegmentId) {
      const [audio] = await ctx.db
        .select()
        .from(audioSegments)
        .where(and(eq(audioSegments.id, audioSegmentId), eq(audioSegments.sessionId, session.id)));
      if (!audio) throw notFound('Audio segment');
      if (audio.status === 'uploading')
        throw badRequest('This audio segment has not finished uploading.');
      offsetSec = audio.startSec;
      label = `recording ${audio.ordinal}`;
      prev = { ordinal: audio.ordinal, status: audio.status, error: audio.error };
    }
    const [busy] = await ctx.db
      .select({ id: jobs.id, kind: jobs.kind })
      .from(jobs)
      .where(
        and(
          eq(jobs.sessionId, session.id),
          inArray(jobs.status, ['queued', 'running']),
          audioSegmentId
            ? and(
                eq(jobs.kind, 'transcribe'),
                sql`${jobs.payload}->>'segmentId' = ${audioSegmentId}`,
              )
            : or(
                eq(jobs.kind, 'transcribe'),
                and(
                  eq(jobs.kind, 'youtube_import'),
                  sql`coalesce(${jobs.payload}->>'transcribe', 'true') <> 'false'`,
                ),
              ),
        ),
      )
      .limit(1);
    if (busy)
      throw conflict(
        `A ${busy.kind} job (${busy.id}) will write this transcript; wait for it with jobs_list, then import.`,
      );
    // The recording's status is part of the import, so undoing it puts the status back (#294).
    // First, so the group's newest change (its headline) is the transcript.
    if (prev)
      await ctx.record({
        entity: 'audio_segment',
        entityId: audioSegmentId!,
        kind: 'update',
        summary: `Transcript import marked recording ${prev.ordinal} transcribed`,
        showId: session.showId,
        sessionId: session.id,
        before: { status: prev.status, error: prev.error },
        after: { status: 'transcribed', error: null },
      });
    return { offsetSec, label };
  },

  async importDone(ctx, sessionId, audioSegmentId) {
    if (audioSegmentId) {
      const [audio] = await ctx.db
        .update(audioSegments)
        .set({ status: 'transcribed', error: null })
        .where(eq(audioSegments.id, audioSegmentId))
        .returning();
      const out = toAudioSegment(audio!);
      ctx.publish(sessionTopic(sessionId), changeMessage('audio_segment', 'upsert', out.id, out));
    }
    return (await (await sessionOps()).publishSession(ctx, sessionId)).transcriptStatus;
  },

  async embeddingTranscriptAt(db, sessionId) {
    const [row] = await db.execute<{ at: string | null }>(
      sql`select transcript_at::text as at from ${sessionEmbeddings} where session_id = ${sessionId}`,
    );
    return row ? row.at : undefined;
  },

  async setEmbeddingTranscriptAt(db, sessionId, at) {
    await db
      .update(sessionEmbeddings)
      .set({ transcriptAt: at === null ? null : sql`${at}::timestamptz` })
      .where(eq(sessionEmbeddings.sessionId, sessionId));
  },
};

configureTranscripts(autologgerTranscriptsHost);
