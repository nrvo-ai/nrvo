// The worker's recording jobs: youtube_import (yt-dlp downloads a video's audio, stores it as the
// recording's audio file, queues its transcription) and transcribe (apps/stt through the
// transcripts module's pipeline: runSttJob, then storeTranscribedRun). They run in the
// worker's recording slots (worker.ts); machine writes, not in the change log (the space's rules have none in Study).

import {
  type JobRow,
  jobs,
  newId,
  PermanentError,
  publish,
  scopeTopic,
  setProgress,
} from '@nrvo/kernel-pg';
import { deleteObject, putObjectFromFile, requireStorage } from '@nrvo/kernel-pg/storage';
import { downloadAudio, nextSegmentSlot, youtubeCookiesForShow } from '@nrvo/media';
import { audioSegments } from '@nrvo/media/schema';
import {
  createSttClient,
  createSttWakeups,
  isUniqueViolation,
  RecordingGone,
  runSttJob,
  STT_CALLBACK_ROUTE,
  type SttJobState,
  storeTranscribedRun,
  sttPollDelayMs,
} from '@nrvo/transcripts';
import { sttRuns } from '@nrvo/transcripts/schema';
import { eq, sql } from 'drizzle-orm';
import { db } from './db.ts';
import { env, sttConfigured } from './env.ts';
import { audioKey, enqueueTranscribe, recordingPrefix, runKey } from './recordings.ts';
import { recordings } from './schema.ts';
import { sessionTermsFor, syncSpaceProfile } from './sttProfile.ts';

/** The stt client (tests point STT_URL at a fake service). */
export const sttClient = createSttClient(() => env.stt);

/** Poll delay; tests make it instant. */
export const sttTiming = { pollDelayMs: sttPollDelayMs };

/** Early wake-ups of polling transcribe jobs (the worker LISTENs on STT_CALLBACK_CHANNEL). */
export const sttWakeups = createSttWakeups();

/** Where the service posts job `jobId`'s callback; undefined without STT_CALLBACK_URL. */
function sttCallbackUrl(jobId: string): string | undefined {
  const base = env.stt.callbackUrl;
  return base ? base + STT_CALLBACK_ROUTE.replace(':jobId', encodeURIComponent(jobId)) : undefined;
}

interface TranscribePayload {
  segmentId?: string;
  quality?: 'fast' | 'accurate';
  keyTerms?: string[];
  stt?: SttJobState;
}

const invalidate = (spaceId: string, recordingId: string) => {
  publish(scopeTopic('space', spaceId), {
    type: 'invalidate',
    entity: 'recording',
    id: recordingId,
  });
  publish(scopeTopic('recording', recordingId), {
    type: 'invalidate',
    entity: 'transcript',
    id: recordingId,
  });
};

async function recordingOf(job: JobRow) {
  if (!job.sessionId) throw new PermanentError('The job names no recording.');
  const [rec] = await db.select().from(recordings).where(eq(recordings.id, job.sessionId));
  return rec ?? null;
}

export async function runYoutubeImport(job: JobRow): Promise<string> {
  requireStorage();
  const rec = await recordingOf(job);
  if (!rec) return 'Recording was deleted';
  if (rec.status !== 'approved') throw new PermanentError('The recording is not approved.');
  const payload = job.payload as {
    url?: string;
    transcribe?: boolean;
    quality?: 'fast' | 'accurate';
  };
  const url = payload.url ?? rec.url;
  if (!url) throw new PermanentError('The job names no video URL.');
  await setProgress(job, 'Downloading from YouTube');
  const dl = await downloadAudio(env.ytDlpPath, url, await youtubeCookiesForShow(rec.spaceId));
  try {
    const audioId = newId('aud');
    const objectKey = audioKey(rec.spaceId, rec.id, audioId, dl.ext);
    await setProgress(job, 'Storing audio');
    const size = await putObjectFromFile(objectKey, dl.path, dl.mimeType);
    const queued = await db.transaction(async (tx) => {
      const [still] = await tx
        .select()
        .from(recordings)
        .where(eq(recordings.id, rec.id))
        .for('update');
      if (!still) return null;
      const slot = await nextSegmentSlot(tx, rec.id);
      await tx.insert(audioSegments).values({
        id: audioId,
        sessionId: rec.id,
        ordinal: slot.ordinal,
        startSec: 0,
        durationSec: dl.durationSec,
        mimeType: dl.mimeType,
        origin: 'youtube',
        fileName: dl.title,
        sourceUrl: url,
        objectKey,
        sizeBytes: size,
        status: 'ready',
        createdBy: job.actorId,
      });
      const fill = {
        ...(still.durationSec === null && dl.durationSec ? { durationSec: dl.durationSec } : {}),
        ...(!still.publishedOn && dl.uploadDate ? { publishedOn: dl.uploadDate } : {}),
      };
      if (Object.keys(fill).length)
        await tx.update(recordings).set(fill).where(eq(recordings.id, rec.id));
      if (payload.transcribe === false || !sttConfigured) return false;
      await enqueueTranscribe(tx, rec, audioId, job.actorId, { quality: payload.quality });
      return true;
    });
    if (queued === null) {
      await deleteObject(objectKey).catch(() => {});
      return 'Recording was deleted';
    }
    invalidate(rec.spaceId, rec.id);
    return queued
      ? 'Imported; transcription queued'
      : sttConfigured
        ? 'Imported'
        : 'Imported (no transcription: STT_URL is not set)';
  } finally {
    await dl.cleanup();
  }
}

async function savePayload(job: JobRow, patch: Partial<TranscribePayload>): Promise<void> {
  const payload = { ...(job.payload as TranscribePayload), ...patch };
  (job as { payload: unknown }).payload = payload;
  await db.update(jobs).set({ payload }).where(eq(jobs.id, job.id));
}

async function runStored(runId: string): Promise<boolean> {
  const [r] = await db.select({ id: sttRuns.id }).from(sttRuns).where(eq(sttRuns.id, runId));
  return Boolean(r);
}

export async function runTranscribe(job: JobRow): Promise<string> {
  if (!sttConfigured)
    throw new PermanentError(
      'Transcription needs the stt service (STT_URL) and storage on the worker.',
    );
  const payload = (job.payload ?? {}) as TranscribePayload;
  if (!payload.segmentId) throw new PermanentError('Job payload has no segmentId.');
  const [audio] = await db
    .select()
    .from(audioSegments)
    .where(eq(audioSegments.id, payload.segmentId));
  if (!audio) return 'Audio file was deleted';
  if (audio.status === 'uploading')
    throw new PermanentError('The audio file has not finished uploading.');
  const rec = await recordingOf(job);
  if (!rec) return 'Recording was deleted';
  if (payload.stt?.runId && (await runStored(payload.stt.runId))) {
    invalidate(rec.spaceId, rec.id);
    return `Run ${payload.stt.runId} was already stored by an earlier attempt`;
  }
  await db
    .update(audioSegments)
    .set({ status: 'transcribing', error: null })
    .where(eq(audioSegments.id, audio.id));
  invalidate(rec.spaceId, rec.id);
  await setProgress(job, 'Transcribing');
  const quality = payload.quality ?? 'fast';
  let result: Awaited<ReturnType<typeof runSttJob>>;
  try {
    const callbackUrl = sttCallbackUrl(job.id);
    result = await runSttJob({
      client: sttClient,
      pollDelayMs: (n, opts) => sttTiming.pollDelayMs(n, opts),
      callbackUrl,
      wait: (ms) => sttWakeups.wait(job.id, ms),
      jobId: job.id,
      state: payload.stt,
      saveState: (stt) => savePayload(job, { stt }),
      audio: { objectKey: audio.objectKey, mimeType: audio.mimeType },
      resultKeyFor: (runId) => runKey(rec.spaceId, rec.id, runId),
      profileId: rec.spaceId,
      syncProfile: (force) => syncSpaceProfile(db, sttClient, rec.spaceId, force),
      sessionTerms: await sessionTermsFor(db, rec.id, payload.keyTerms),
      quality,
      style: null,
      timeoutMin: env.stt.jobTimeoutMin,
      async recordingExists() {
        const [still] = await db
          .select({ id: audioSegments.id })
          .from(audioSegments)
          .where(eq(audioSegments.id, audio.id));
        return Boolean(still);
      },
      setProgress: (text) => setProgress(job, text),
    });
  } catch (e) {
    if (e instanceof RecordingGone) return 'Audio file was deleted';
    throw e;
  } finally {
    sttWakeups.forget(job.id);
  }
  const { run, runId, blobKey, note } = result;
  const done = await storeTranscribedRun(db, {
    sourceId: rec.id,
    recordingId: audio.id,
    runId,
    run,
    blobKey,
    actorId: job.actorId,
    quality,
    rules: [],
    async lockRecording(tx) {
      const [still] = await tx
        .select({ id: audioSegments.id })
        .from(audioSegments)
        .where(eq(audioSegments.id, audio.id))
        .for('update');
      return Boolean(still);
    },
    async markTranscribed(tx, duration) {
      await tx
        .update(audioSegments)
        .set({
          status: 'transcribed',
          error: null,
          ...(audio.durationSec === null && duration !== undefined
            ? { durationSec: duration }
            : {}),
        })
        .where(eq(audioSegments.id, audio.id));
      if (duration !== undefined)
        await tx
          .update(recordings)
          .set({ durationSec: sql`coalesce(${recordings.durationSec}, ${duration})` })
          .where(eq(recordings.id, rec.id));
      return true;
    },
  }).catch(async (e) => {
    if (isUniqueViolation(e) && (await runStored(runId))) return 'stored' as const;
    throw e;
  });
  invalidate(rec.spaceId, rec.id);
  if (done === 'stored') return `Run ${runId} was already stored by an earlier attempt`;
  if (!done) {
    await deleteObject(blobKey).catch(() => {});
    return 'Audio file was deleted';
  }
  const { applied, conflict, satisfied } = done.anchored;
  const kept =
    applied + conflict + satisfied
      ? `; edits kept: ${applied} re-applied, ${satisfied} already right${conflict ? `, ${conflict} in conflict (recordings_reviewTranscript)` : ''}`
      : '';
  return `Transcribed ${done.words} word${done.words === 1 ? '' : 's'} in ${done.texts.length} turn${done.texts.length === 1 ? '' : 's'}${kept}; ${note}`;
}

/** A transcription failed for good: mark its audio file failed. */
export async function transcribeFailed(job: JobRow, message: string): Promise<void> {
  const segmentId = (job.payload as TranscribePayload | null)?.segmentId;
  if (!segmentId) return;
  const [row] = await db
    .update(audioSegments)
    .set({ status: 'failed', error: message.slice(0, 1000) })
    .where(eq(audioSegments.id, segmentId))
    .returning();
  if (row) {
    const [rec] = await db.select().from(recordings).where(eq(recordings.id, row.sessionId));
    if (rec) invalidate(rec.spaceId, rec.id);
  }
}

export { recordingPrefix };
