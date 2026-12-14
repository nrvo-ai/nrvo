// Study as host of the media and transcripts modules. A **recording** (study.recordings, `rec_…`)
// is the source both modules hang off: media's audio file rows and the transcripts module's runs,
// edits and turns carry its id in their `session_id` columns, and the knowledge module cites it
// (`[label](@rec_…:start-end)`). Its space is the modules' space (`showId`). Also: the trust rule
// for imports, transcription status, the jobs that download and transcribe, and the cleanup when a
// recording is deleted. Imported by hosts.ts, so the modules are configured before any op runs.

import { docSources } from '@nrvo/documents/schema';
import {
  type Ctx,
  type DbOrTx,
  jobs,
  newId,
  notFound,
  type ScopeCtx,
  scopeTopic,
  unavailable,
} from '@nrvo/kernel-pg';
import { requireStorage } from '@nrvo/kernel-pg/storage';
import {
  configureMedia,
  deleteRecordings,
  type MediaHost,
  recordingStarts,
  type YoutubeChannel,
} from '@nrvo/media';
import { audioSegments } from '@nrvo/media/schema';
import {
  configureTranscripts,
  deleteRecordingTranscripts,
  deleteSourceTranscripts,
  ensureMigrated,
  lockTranscript,
  reanchorSession,
  type TranscriptStatus,
  type TranscriptsHost,
} from '@nrvo/transcripts';
import { sttRuns, transcriptSegments, transcriptTurns } from '@nrvo/transcripts/schema';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { env, storageConfigured, sttConfigured } from './env.ts';
import type { JobKind } from './kernel.ts';
import { recordings, spaces } from './schema.ts';
import { requireRecording, requireSpace, requireTeam, teamRole } from './scopes.ts';

export type RecordingRow = typeof recordings.$inferSelect;
type AudioRow = typeof audioSegments.$inferSelect;

// ── Storage keys: everything of a recording under its space's prefix ─────────────────────────

export const recordingPrefix = (spaceId: string, recordingId: string) =>
  `spaces/${spaceId}/recordings/${recordingId}/`;
export const audioKey = (spaceId: string, recordingId: string, audioId: string, ext: string) =>
  `${recordingPrefix(spaceId, recordingId)}${audioId}.${ext}`;
export const runKey = (spaceId: string, recordingId: string, runId: string) =>
  `${recordingPrefix(spaceId, recordingId)}runs/${runId}.json.gz`;

// ── Trust: who may bring a recording into a space without a person's approval ──────────────

export interface ImportDecision {
  status: 'approved' | 'proposed';
  trust: 'primary' | 'reputable' | 'community' | null;
  note: string | null;
}

/** The space's `youtube_channel` allowlist entry matching a video's channel, best tier first. */
export async function channelEntry(
  db: DbOrTx,
  spaceId: string,
  channel: Partial<YoutubeChannel> | null | undefined,
): Promise<{ value: string; trust: 'primary' | 'reputable' | 'community' } | null> {
  const keys = [channel?.channelId, channel?.channelHandle?.toLowerCase()].filter(
    (k): k is string => Boolean(k),
  );
  if (!keys.length) return null;
  const rows = await db
    .select({ value: docSources.value, trust: docSources.trust })
    .from(docSources)
    .where(
      and(
        eq(docSources.spaceId, spaceId),
        eq(docSources.kind, 'youtube_channel'),
        inArray(docSources.value, keys),
      ),
    );
  const rank = { primary: 3, reputable: 2, community: 1 } as const;
  return rows.sort((a, b) => rank[b.trust] - rank[a.trust])[0] ?? null;
}

/**
 * The import rule (the same as documents.propose): a person's import (web app) is their decision
 * and is approved at once. An agent's (MCP) import is approved only when the video's channel is a
 * primary or reputable `youtube_channel` entry of the space's allowlist; anything else — another
 * channel, a community-tier channel, an uploaded file — waits as `proposed` (nothing downloaded or
 * transcribed) until a person approves it in the web app.
 */
export async function decideImport(
  ctx: Ctx,
  spaceId: string,
  channel: Partial<YoutubeChannel> | null,
): Promise<ImportDecision> {
  const entry = await channelEntry(ctx.db, spaceId, channel);
  if (ctx.actor.via !== 'mcp')
    return { status: 'approved', trust: entry?.trust ?? null, note: null };
  if (entry && (entry.trust === 'primary' || entry.trust === 'reputable'))
    return {
      status: 'approved',
      trust: entry.trust,
      note: `Channel ${entry.value} is on the allowlist (${entry.trust}).`,
    };
  return {
    status: 'proposed',
    trust: entry?.trust ?? null,
    note: entry
      ? `Channel ${entry.value} is on the allowlist as community: a person approves its videos.`
      : channel?.channelId || channel?.channelHandle
        ? `Channel ${channel.channelHandle ?? channel.channelId} is not on the space's allowlist: a person approves it.`
        : 'Not from an allowlisted YouTube channel: a person approves it.',
  };
}

// ── Jobs ───────────────────────────────────────────────────────────────────────────────────

/** Queue a background job for a recording (jobs.session_id = the recording). */
export async function enqueueRecordingJob(
  db: DbOrTx,
  job: {
    kind: JobKind;
    spaceId: string;
    recordingId: string;
    payload: Record<string, unknown>;
    actorId: string | null;
    at?: Date;
  },
): Promise<string> {
  const id = newId('job');
  await db.insert(jobs).values({
    id,
    kind: job.kind,
    showId: job.spaceId,
    sessionId: job.recordingId,
    payload: job.payload,
    actorId: job.actorId,
    ...(job.at ? { runAfter: job.at, createdAt: job.at } : {}),
  });
  return id;
}

export function requireYoutube(): void {
  requireStorage();
  if (!env.youtubeEnabled)
    throw unavailable('YouTube import is turned off on this server (YOUTUBE_IMPORT=0).');
}

/**
 * Start what an approved recording needs: a YouTube download (which queues the transcription)
 * or, for an uploaded file, its transcription. Returns the job id, or null when nothing is queued.
 */
export async function startRecording(
  db: DbOrTx,
  rec: RecordingRow,
  actorId: string | null,
  opts: { transcribe?: boolean; quality?: 'fast' | 'accurate'; at?: Date } = {},
): Promise<string | null> {
  if (rec.status !== 'approved') return null;
  const transcribe = opts.transcribe !== false;
  if (rec.kind === 'youtube') {
    return enqueueRecordingJob(db, {
      kind: 'youtube_import',
      spaceId: rec.spaceId,
      recordingId: rec.id,
      actorId,
      at: opts.at,
      payload: {
        url: rec.url,
        ...(transcribe ? {} : { transcribe: false }),
        ...(opts.quality ? { quality: opts.quality } : {}),
      },
    });
  }
  if (!transcribe || !sttConfigured) return null;
  const [audio] = await db
    .select()
    .from(audioSegments)
    .where(and(eq(audioSegments.sessionId, rec.id), eq(audioSegments.status, 'ready')));
  if (!audio) return null;
  return enqueueTranscribe(db, rec, audio.id, actorId, { quality: opts.quality });
}

export function enqueueTranscribe(
  db: DbOrTx,
  rec: Pick<RecordingRow, 'id' | 'spaceId'>,
  audioId: string,
  actorId: string | null,
  opts: { quality?: 'fast' | 'accurate'; keyTerms?: string[] } = {},
): Promise<string> {
  return enqueueRecordingJob(db, {
    kind: 'transcribe',
    spaceId: rec.spaceId,
    recordingId: rec.id,
    actorId,
    payload: {
      segmentId: audioId,
      quality: opts.quality ?? 'fast',
      ...(opts.keyTerms ? { keyTerms: opts.keyTerms } : {}),
    },
  });
}

/** A queued or running job of the recording, newest first. */
export async function activeJobs(db: DbOrTx, recordingIds: string[]) {
  if (!recordingIds.length) return [];
  return db
    .select({
      id: jobs.id,
      kind: jobs.kind,
      status: jobs.status,
      progress: jobs.progress,
      sessionId: jobs.sessionId,
    })
    .from(jobs)
    .where(
      and(
        inArray(jobs.sessionId, recordingIds),
        inArray(jobs.kind, ['youtube_import', 'transcribe']),
        inArray(jobs.status, ['queued', 'running']),
      ),
    );
}

/**
 * Transcription progress of recordings: `pending` while a download or transcription is queued or
 * running, `done` when every audio file is transcribed, `failed` when one failed, `partial` when
 * some are, else `none` (no audio, or not transcribed).
 */
export async function transcriptStatuses(
  db: DbOrTx,
  recordingIds: string[],
): Promise<Map<string, TranscriptStatus>> {
  const out = new Map<string, TranscriptStatus>();
  if (!recordingIds.length) return out;
  const audio = await db
    .select({ sessionId: audioSegments.sessionId, status: audioSegments.status })
    .from(audioSegments)
    .where(inArray(audioSegments.sessionId, recordingIds));
  const busy = new Set((await activeJobs(db, recordingIds)).map((j) => j.sessionId));
  for (const id of recordingIds) {
    const states = audio.filter((a) => a.sessionId === id).map((a) => a.status);
    out.set(
      id,
      busy.has(id) || states.includes('transcribing')
        ? 'pending'
        : states.includes('failed')
          ? 'failed'
          : states.length && states.every((s) => s === 'transcribed')
            ? 'done'
            : states.includes('transcribed')
              ? 'partial'
              : 'none',
    );
  }
  return out;
}

// ── Deletes ────────────────────────────────────────────────────────────────────────────────

/**
 * Audio files are gone: delete their transcript rows and re-anchor each recording that had some,
 * so edits over the lost words become conflicts (AutoLogger's removeRecordingTranscripts).
 */
async function removeAudioTranscripts(db: DbOrTx, audioIds: string[]): Promise<void> {
  if (!audioIds.length) return;
  const touched = new Set<string>();
  for (const t of [sttRuns, transcriptTurns, transcriptSegments] as const) {
    const rows = await db
      .selectDistinct({ sessionId: t.sessionId })
      .from(t)
      .where(inArray(t.audioSegmentId, audioIds));
    for (const r of rows) touched.add(r.sessionId);
  }
  const live = touched.size
    ? (
        await db
          .select({ id: recordings.id })
          .from(recordings)
          .where(inArray(recordings.id, [...touched]))
      )
        .map((r) => r.id)
        .sort()
    : [];
  for (const id of live) {
    await ensureMigrated(db, id);
    await lockTranscript(db, id);
  }
  await deleteRecordingTranscripts(db, audioIds);
  for (const id of live) await reanchorSession(db, id);
}

/**
 * Delete a recording's rows in every module (transcripts, audio files) and then the recording;
 * returns the storage prefix to delete after commit. Wiki citations of it stay in the pages and
 * lint as unknown sources.
 */
export async function deleteRecordingRows(db: DbOrTx, rec: RecordingRow): Promise<string> {
  await deleteSourceTranscripts(db, [rec.id]);
  const audio = await db
    .select({ id: audioSegments.id })
    .from(audioSegments)
    .where(eq(audioSegments.sessionId, rec.id));
  await deleteRecordings(
    db,
    audio.map((a) => a.id),
  );
  await db.delete(recordings).where(eq(recordings.id, rec.id));
  return recordingPrefix(rec.spaceId, rec.id);
}

// ── Hosts ──────────────────────────────────────────────────────────────────────────────────

const invalidate = (spaceId: string, entity: string, id?: string) => ({
  topic: scopeTopic('space', spaceId),
  message: { type: 'invalidate' as const, entity, id },
});

export const studyMediaHost: MediaHost = {
  async spaceTeam(db, spaceId) {
    const [s] = await db
      .select({ teamId: spaces.teamId })
      .from(spaces)
      .where(eq(spaces.id, spaceId));
    return s?.teamId ?? null;
  },
  // Compilations are not part of Study; recordings are the only sources.
  async sourceVideos(db, ids) {
    if (!ids.length) return [];
    const rows = await db.select().from(recordings).where(inArray(recordings.id, ids));
    return rows.map((r) => ({
      id: r.id,
      spaceId: r.spaceId,
      title: r.title,
      kind: r.kind,
      url: r.url,
    }));
  },
  recordingsDeleted: (db, ids) => removeAudioTranscripts(db, ids),
};

/** Recording rows and their space and team, by id (no access check). */
async function recordingInfo(db: DbOrTx, ids: string[]) {
  if (!ids.length) return [];
  return db
    .select({
      id: recordings.id,
      title: recordings.title,
      spaceId: recordings.spaceId,
      teamId: spaces.teamId,
      space: spaces.name,
    })
    .from(recordings)
    .innerJoin(spaces, eq(spaces.id, recordings.spaceId))
    .where(inArray(recordings.id, ids));
}

export const studyTranscriptsHost: TranscriptsHost = {
  // Voices changed: resend the profiles the service holds for the team's spaces (after commit),
  // so a forgotten voice leaves it promptly. Loaded on use (the profile code imports this file).
  voiceprintsChanged(ctx, teamId) {
    if (!sttConfigured) return;
    ctx.afterCommit(async () => {
      const [{ db }, { syncSpaceProfile }, { sttClient }, { sttProfiles }] = await Promise.all([
        import('./db.ts'),
        import('./sttProfile.ts'),
        import('./recordingJobs.ts'),
        import('./schema.ts'),
      ]);
      const synced = await db
        .select({ id: spaces.id })
        .from(spaces)
        .innerJoin(sttProfiles, eq(sttProfiles.profileId, spaces.id))
        .where(eq(spaces.teamId, teamId));
      for (const { id } of synced)
        await syncSpaceProfile(db, sttClient, id).catch((e) =>
          console.warn(`stt: could not resend the profile of space ${id}: ${(e as Error).message}`),
        );
    });
  },
  async requireSource(ctx, recordingId, need, lock) {
    const { recording, teamId } = await requireRecording(ctx, recordingId, need);
    if (lock)
      await ctx.db.execute(
        lock === 'update'
          ? sql`select 1 from study.recordings where id = ${recordingId} for update`
          : sql`select 1 from study.recordings where id = ${recordingId} for share`,
      );
    return { id: recording.id, showId: recording.spaceId, teamId };
  },
  async requireSpace(ctx, spaceId, need) {
    await requireSpace(ctx, spaceId, need);
  },
  async requireTeamMember(ctx, teamId) {
    await requireTeam(ctx, teamId, 'read');
  },
  async sourcesIn(ctx, where) {
    if ('showId' in where)
      return (
        await ctx.db
          .select({ id: recordings.id })
          .from(recordings)
          .where(eq(recordings.spaceId, where.showId))
      ).map((r) => r.id);
    if (!(await teamRole(ctx, where.teamId))) return [];
    return (
      await ctx.db
        .select({ id: recordings.id })
        .from(recordings)
        .innerJoin(spaces, eq(spaces.id, recordings.spaceId))
        .where(eq(spaces.teamId, where.teamId))
    ).map((r) => r.id);
  },
  async sourceLabels(db, ids) {
    const rows = await recordingInfo(db, ids);
    return new Map(rows.map((r) => [r.id, { title: r.title, show: r.space }]));
  },
  async source(db, id) {
    const [r] = await recordingInfo(db, [id]);
    return r ? { showId: r.spaceId, teamId: r.teamId } : null;
  },
  recordingStarts: (db, ids) => recordingStarts(db, ids),
  async sourceStatus(ctx, id) {
    return (await transcriptStatuses(ctx.db, [id])).get(id) ?? 'none';
  },
  publishTranscript(ctx, id) {
    // Study's clients refetch on invalidations of the recording's scope.
    ctx.publish(scopeTopic('recording', id), { type: 'invalidate', entity: 'transcript', id });
  },
  // Study has no space-wide transcript rules or key terms yet (per-recording key terms go to stt).
  transcriptionSettings: async () => ({ keyTerms: [], transcriptRules: [] }),
  async setTranscriptionSettings() {
    throw unavailable('Study has no space-wide transcription settings.');
  },
  // transcript.import is not mounted in Study (recordings are transcribed by apps/stt).
  async prepareImport() {
    throw unavailable('Transcript import is not available in Study.');
  },
  async importDone(ctx, id) {
    return (await transcriptStatuses(ctx.db, [id])).get(id) ?? 'none';
  },
  embeddingTranscriptAt: async () => undefined,
  setEmbeddingTranscriptAt: async () => {},
};

configureMedia(studyMediaHost, () => ({
  ytDlpPath: env.ytDlpPath,
  ytDlpCookiesFile: env.ytDlpCookiesFile,
  ytDlpProxy: env.ytDlpProxy,
  ytDlpJsRuntime: env.ytDlpJsRuntime,
  ytDlpExtraArgs: env.ytDlpExtraArgs,
  youtubeEnabled: env.youtubeEnabled && storageConfigured,
  ffmpegPath: env.ffmpegPath,
}));
configureTranscripts(studyTranscriptsHost);

// ── Knowledge host: recordings as citation sources ─────────────────────────────────────────

/** SourceInfo of recordings (knowledge's sources): no episode numbers; date = published date. */
export async function sourceInfos(db: DbOrTx, where: { spaceIds: string[] } | { ids: string[] }) {
  const cond =
    'spaceIds' in where
      ? where.spaceIds.length
        ? inArray(recordings.spaceId, where.spaceIds)
        : null
      : where.ids.length
        ? inArray(recordings.id, where.ids)
        : null;
  if (!cond) return [];
  const rows = await db
    .select({
      id: recordings.id,
      showId: recordings.spaceId,
      title: recordings.title,
      publishedOn: recordings.publishedOn,
      createdAt: recordings.createdAt,
      teamId: spaces.teamId,
    })
    .from(recordings)
    .innerJoin(spaces, eq(spaces.id, recordings.spaceId))
    .where(cond);
  return rows.map((r) => ({
    id: r.id,
    showId: r.showId,
    title: r.title,
    episode: '',
    episodeDate: r.publishedOn,
    createdAt: r.createdAt,
    teamId: r.teamId,
  }));
}

/** Where each recording's audio ends (its audio files' end on its clock; null: not measured). */
export async function recordingEnds(db: DbOrTx, ids: string[]) {
  const out = new Map<string, number | null>();
  if (!ids.length) return out;
  const rows = await db
    .select({
      id: audioSegments.sessionId,
      end: sql<
        number | null
      >`max(${audioSegments.startSec} + ${audioSegments.durationSec})::float8`,
    })
    .from(audioSegments)
    .where(and(inArray(audioSegments.sessionId, ids), sql`${audioSegments.status} <> 'failed'`))
    .groupBy(audioSegments.sessionId);
  for (const id of ids) out.set(id, rows.find((r) => r.id === id)?.end ?? null);
  return out;
}

/**
 * Recordings among `ids`, in spaces of `spaceId`'s team, that have no transcript to cite until a
 * person acts: proposed or rejected (wiki.lint study.untranscribedCitations).
 */
export async function untranscribedRecordings(
  db: DbOrTx,
  spaceId: string,
  ids: string[],
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (!ids.length) return out;
  const [space] = await db
    .select({ teamId: spaces.teamId })
    .from(spaces)
    .where(eq(spaces.id, spaceId));
  if (!space) return out;
  const rows = await db
    .select({ id: recordings.id, status: recordings.status })
    .from(recordings)
    .innerJoin(spaces, eq(spaces.id, recordings.spaceId))
    .where(and(inArray(recordings.id, ids), eq(spaces.teamId, space.teamId)));
  for (const r of rows)
    if (r.status !== 'approved')
      out.set(
        r.id,
        r.status === 'rejected'
          ? 'no transcript (recording rejected)'
          : 'no transcript (recording not approved)',
      );
  return out;
}

/** The recording a job, op or citation names, or not_found. */
export async function loadRecording(db: DbOrTx, id: string): Promise<RecordingRow> {
  const [r] = await db.select().from(recordings).where(eq(recordings.id, id));
  if (!r) throw notFound('Recording');
  return r;
}

export type { AudioRow, ScopeCtx };
export { invalidate };
