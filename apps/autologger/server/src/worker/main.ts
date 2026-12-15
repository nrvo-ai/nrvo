// Worker entrypoint: `node src/worker/main.ts`. Runs background jobs from the `jobs` table
// (transcribe, youtube_import, waveform, compile, youtube_comments, embed). Several workers may run side by side; claiming uses
// FOR UPDATE SKIP LOCKED.

import {
  beatWorker,
  claimJob,
  completeJob,
  failJob,
  newId,
  PermanentError,
  recoverStuckJobs,
  releaseJob,
  removeWorker,
} from '@nrvo/kernel-pg';
import { migrateAll, STT_CALLBACK_CHANNEL, summarize } from '@nrvo/transcripts';
import { eq } from 'drizzle-orm';
import { db, schema, sqlClient } from '../db/client.ts';
import { waitForMigrations } from '../db/migrate.ts';
import {
  embeddingsConfigured,
  env,
  storageConfigured,
  sttConfigured,
  transcriptionConfigured,
} from '../env.ts';
import { enqueueEmbedJob, JOBS_CHANNEL, type JobRow, WORKER_HEARTBEAT_SEC } from '../media/jobs.ts';
import { sttWakeups } from '../media/stt.ts';
import { staleEmbeddedSessions } from './embed.ts';
import { backfillWaveforms, handlers } from './handlers.ts';
import { queueAccurateReruns } from './rerun.ts';
import { sweepMedia } from './sweep.ts';
// Configures the transcripts module (its host) before any job uses it.
import '../transcripts.ts';
import '../media.ts';
import { ensureBucket } from '@nrvo/kernel-pg/storage';
import { ffmpegAvailable } from '@nrvo/media';

const CONCURRENCY = env.workerConcurrency;
const POLL_MS = 5000;
const RECOVER_MS = 60_000;
const HEARTBEAT_MS = 60_000;
const SWEEP_FIRST_MS = 5 * 60_000;
/** How often embedded sessions are checked for edits to re-embed. */
const EMBED_CHECK_MS = 60_000;

const KIND_CONCURRENCY = env.workerKindConcurrency;
// Without ffmpeg this worker leaves waveform and compile jobs to workers that have it.
const hasFfmpeg = await ffmpegAvailable(env.ffmpegPath);
const WORKER_ID = newId('wrk');

// Heartbeat row in `workers`: tells the API how many job slots are live (jobs.list etaSec).
const beat = () =>
  beatWorker(WORKER_ID, CONCURRENCY, KIND_CONCURRENCY).catch((e) =>
    console.error('worker heartbeat failed', e),
  );
let presence: ReturnType<typeof setInterval> | undefined;

const active = new Map<string, { kind: JobRow['kind']; done: Promise<void> }>();
let stopping = false;
let wake: (() => void) | null = null;

async function runJob(job: JobRow): Promise<void> {
  const handler = handlers[job.kind];
  const heartbeat = setInterval(() => {
    db.update(schema.jobs)
      .set({ lockedAt: new Date() })
      .where(eq(schema.jobs.id, job.id))
      .catch(() => {});
  }, HEARTBEAT_MS);
  try {
    if (!handler) throw new PermanentError(`Unknown job kind ${job.kind}.`);
    const note = await handler.run(job);
    await completeJob(job, note || 'Done');
    console.log(`job ${job.id} (${job.kind}) done${note ? `: ${note}` : ''}`);
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    const retry = await failJob(job, message, e instanceof PermanentError).catch((err) => {
      console.error('could not record job failure', err);
      return false;
    });
    console.warn(
      `job ${job.id} (${job.kind}) attempt ${job.attempts} failed${retry ? ', will retry' : ''}: ${message}`,
    );
    if (!retry) await handler?.onFinalFailure?.(job, message).catch((err) => console.error(err));
  } finally {
    clearInterval(heartbeat);
  }
}

/** Kinds that already fill their WORKER_CONCURRENCY_<KIND> slots in this worker. */
function fullKinds(): JobRow['kind'][] {
  const running = new Map<JobRow['kind'], number>();
  for (const { kind } of active.values()) running.set(kind, (running.get(kind) ?? 0) + 1);
  const full = (Object.keys(KIND_CONCURRENCY) as JobRow['kind'][]).filter(
    (kind) => (running.get(kind) ?? 0) >= KIND_CONCURRENCY[kind],
  );
  if (!hasFfmpeg)
    for (const kind of ['waveform', 'compile'] as const) if (!full.includes(kind)) full.push(kind);
  return full;
}

async function fillSlots(): Promise<void> {
  while (!stopping && active.size < CONCURRENCY) {
    const job = await claimJob(fullKinds());
    if (!job) return;
    const done = runJob(job).finally(() => {
      active.delete(job.id);
      wake?.();
    });
    active.set(job.id, { kind: job.kind, done });
  }
}

async function recover(): Promise<void> {
  try {
    for (const job of await recoverStuckJobs()) {
      await handlers[job.kind]?.onFinalFailure?.(
        job,
        job.error ?? 'The worker stopped while running this job.',
      );
    }
  } catch (e) {
    console.error('recovering stuck jobs failed', e);
  }
}

async function loop(): Promise<void> {
  let lastRecover = 0;
  while (!stopping) {
    if (Date.now() - lastRecover > RECOVER_MS) {
      lastRecover = Date.now();
      await recover();
    }
    try {
      await fillSlots();
    } catch (e) {
      console.error('claiming jobs failed', e);
    }
    await new Promise<void>((resolve) => {
      const t = setTimeout(resolve, POLL_MS);
      wake = () => {
        clearTimeout(t);
        wake = null;
        resolve();
      };
    });
  }
}

async function shutdown(): Promise<void> {
  if (stopping) return;
  stopping = true;
  wake?.();
  console.log(`worker stopping; waiting for ${active.size} job(s)`);
  const ids = [...active.keys()];
  await Promise.race([
    Promise.allSettled([...active.values()].map((a) => a.done)),
    new Promise((r) => setTimeout(r, 20_000)),
  ]);
  for (const id of ids) if (active.has(id)) await releaseJob(id).catch(() => {});
  clearInterval(presence);
  await removeWorker(WORKER_ID).catch(() => {});
  await sqlClient.end({ timeout: 5 });
  process.exit(0);
}

for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => void shutdown());

// The API applies migrations; claiming or beating first can hit a missing table or column.
await waitForMigrations();
console.log(
  `autologger worker starting (concurrency ${CONCURRENCY}, per kind ${JSON.stringify(KIND_CONCURRENCY)}; storage ${storageConfigured ? 'on' : 'off'}, ` +
    `transcription ${transcriptionConfigured ? 'on' : 'off'}, youtube ${env.youtubeEnabled ? `on via ${env.ytDlpPath}${env.ytDlpCookiesFile ? ' with cookies' : ''}${env.ytDlpProxy ? ' via proxy' : ''}` : 'off'}, ` +
    `waveforms ${hasFfmpeg ? `on via ${env.ffmpegPath}` : `off: ffmpeg not found (FFMPEG_PATH=${env.ffmpegPath}), this worker does not claim waveform or compile jobs`}, ` +
    `embeddings ${embeddingsConfigured ? `on via ${env.embed.url} (${env.embed.model})` : 'off'}, ` +
    `media sweep ${storageConfigured && env.mediaSweep.intervalMin > 0 ? `every ${env.mediaSweep.intervalMin} min${env.mediaSweep.dryRun ? ' (dry run)' : ''}` : 'off'})`,
);
await ensureBucket();
await beat();
presence = setInterval(beat, WORKER_HEARTBEAT_SEC * 1000);
// Peaks for stored audio that has none yet (older audio, jobs skipped without ffmpeg).
if (storageConfigured && hasFfmpeg)
  await backfillWaveforms()
    .then((n) => n && console.log(`queued ${n} waveform job(s) for audio without peaks`))
    .catch((e) => console.error('waveform backfill failed', e));
// Transcripts from before v2 (transcript_segments) become runs + edits, once.
// Transcripts from before v2 (transcript_segments) become runs + edits: in the background, while
// jobs run (any read or write of a session not reached yet moves it first, ensureMigrated).
const migrateLegacyTranscripts = () =>
  migrateAll({
    shouldStop: () => stopping,
    log: (r, done, total) => {
      if (r.outcome === 'baked' || r.outcome === 'failed')
        console.warn(`transcripts v2: session ${r.sessionId} ${r.outcome}: ${r.reason}`);
      if (done % 25 === 0 || done === total)
        console.log(`transcripts v2: ${done}/${total} session(s) moved`);
    },
  })
    .then((rs) => rs.length && console.log('transcripts v2: migration pass done', summarize(rs)))
    .catch((e) => console.error('transcripts v2 migration pass failed', e));
// Abandoned uploads and orphaned objects (src/worker/sweep.ts). First run a few minutes after
// start, then every MEDIA_SWEEP_INTERVAL_MIN; the sweep's advisory lock keeps workers from overlapping.
if (storageConfigured && env.mediaSweep.intervalMin > 0) {
  const sweep = () => void sweepMedia().catch((e) => console.error('media sweep failed', e));
  setTimeout(() => {
    if (stopping) return;
    sweep();
    setInterval(() => !stopping && sweep(), env.mediaSweep.intervalMin * 60_000).unref();
  }, SWEEP_FIRST_MS).unref();
}
// Embedded sessions whose transcript or comments changed since: re-embed (worker/embed.ts).
if (embeddingsConfigured) {
  const restale = async () => {
    for (const id of await staleEmbeddedSessions())
      await enqueueEmbedJob(db, id, null, { sweep: true });
  };
  setInterval(
    () => !stopping && void restale().catch((e) => console.error('embed check failed', e)),
    EMBED_CHECK_MS,
  ).unref();
}
// Nightly accurate re-run of stt shows that ask for it (worker/rerun.ts); checked every 15 min,
// acts only inside the STT_RERUN_HOUR window.
if (sttConfigured && env.stt.rerunMax > 0) {
  setInterval(
    () =>
      !stopping &&
      void queueAccurateReruns()
        .then((n) => n && console.log(`stt: queued ${n} accurate re-run(s)`))
        .catch((e) => console.error('accurate re-run check failed', e)),
    15 * 60_000,
  ).unref();
}
await sqlClient.listen(JOBS_CHANNEL, () => wake?.());
// The API process NOTIFYs when the stt service calls back: the polling job polls at once.
await sqlClient.listen(STT_CALLBACK_CHANNEL, (jobId) => sttWakeups.wake(jobId));
void migrateLegacyTranscripts();
await loop();
