// Study's background worker: document fetches and extraction, feed polls (scheduled here from
// documents' dueFeeds, which also spaces arXiv API calls), exports, and recordings (YouTube
// downloads and stt transcriptions, recordingJobs.ts). Several jobs at once (STUDY_WORKER_CONCURRENCY),
// recording jobs only in their own slots (STUDY_TRANSCRIBE_SLOTS). Run it beside main.ts.

import {
  dueFeeds,
  embedDocSections,
  runDocExtract,
  runDocFetch,
  runFeedPoll,
} from '@nrvo/documents';
import {
  claimJob,
  completeJob,
  failJob,
  type JobRow,
  jobs,
  PermanentError,
  recoverStuckJobs,
  releaseJob,
} from '@nrvo/kernel-pg';
import { type ExportJob, embedWikiBacklog } from '@nrvo/knowledge';
import { runKnowledgeExport } from '@nrvo/knowledge/ops/study';
import { STT_CALLBACK_CHANNEL } from '@nrvo/transcripts';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { db, sqlClient } from './db.ts';
import { env } from './env.ts';
import { enqueueJob } from './hosts.ts';
import { JOB_KINDS, type JobKind } from './kernel.ts';
import { runMigrations } from './migrate.ts';
import { runTranscribe, runYoutubeImport, sttWakeups, transcribeFailed } from './recordingJobs.ts';

const handlers: Record<JobKind, (job: JobRow) => Promise<string>> = {
  doc_fetch: (job) => runDocFetch(job.payload as { documentId?: string }),
  doc_extract: (job) => runDocExtract(job.payload as { snapshotId?: string }),
  feed_poll: (job) => runFeedPoll(job.payload as { sourceId?: string }),
  async knowledge_export(job) {
    const r = await runKnowledgeExport(job.payload as ExportJob);
    // jobs.list shows it as the job's `release` (the web app's export history).
    const result = { branch: r.branch, tag: r.tag, commit: r.commit };
    await db
      .update(jobs)
      .set({ payload: sql`${jobs.payload} || ${JSON.stringify({ result })}::jsonb` })
      .where(eq(jobs.id, job.id));
    return `Pushed ${r.branch} and ${r.tag}`;
  },
  youtube_import: runYoutubeImport,
  transcribe: runTranscribe,
  // Waveform peaks are not drawn in Study (the media module's kind; never queued).
  waveform: async () => 'Skipped: Study draws no waveforms',
};

/** Called once a job has failed for good. */
const onFinalFailure: Partial<Record<JobKind, (job: JobRow, message: string) => Promise<void>>> = {
  transcribe: transcribeFailed,
};

type Handler = (job: JobRow) => Promise<string>;

/** How often a running job's lockedAt is refreshed, so recoverStuckJobs leaves it alone. */
export const HEARTBEAT_MS = 60_000;

/**
 * Recording jobs: downloads and stt transcriptions, which can run for hours. They get their own
 * slots (STUDY_TRANSCRIBE_SLOTS) so document fetches, feed polls and exports always have one.
 */
export const RECORDING_KINDS: readonly JobKind[] = ['youtube_import', 'transcribe'];
const OTHER_KINDS = JOB_KINDS.filter((k) => !RECORDING_KINDS.includes(k));

/** Run one job to completion, recording success or failure (retried unless permanent). */
export async function runJob(
  job: JobRow,
  hs: Partial<Record<JobKind, Handler>> = handlers,
  heartbeatMs = HEARTBEAT_MS,
): Promise<void> {
  const heartbeat = setInterval(() => {
    db.update(jobs)
      .set({ lockedAt: new Date() })
      .where(and(eq(jobs.id, job.id), eq(jobs.status, 'running')))
      .catch(() => {});
  }, heartbeatMs);
  try {
    const handler = hs[job.kind as JobKind];
    if (!handler) throw new PermanentError(`Unknown job kind ${job.kind}.`);
    await completeJob(job, (await handler(job)) || 'Done');
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    const retried = await failJob(job, message, e instanceof PermanentError).catch(() => true);
    if (!retried) await onFinalFailure[job.kind as JobKind]?.(job, message).catch(() => {});
    console.warn(`job ${job.id} (${job.kind}) failed: ${message}`);
  } finally {
    clearInterval(heartbeat);
  }
}

/**
 * The worker's slots: `concurrency` jobs at once, at most `recordingSlots` of them recording
 * jobs, so the other `concurrency - recordingSlots` are always free for the rest.
 */
export function createSlots(opts: {
  concurrency: number;
  recordingSlots: number;
  handlers?: Partial<Record<JobKind, Handler>>;
  heartbeatMs?: number;
  onDone?: () => void;
}) {
  const active = new Map<string, { kind: JobKind; done: Promise<void> }>();
  const generalSlots = opts.concurrency - opts.recordingSlots;
  function skipKinds(): JobKind[] {
    let recording = 0;
    for (const { kind } of active.values()) if (RECORDING_KINDS.includes(kind)) recording++;
    return [
      ...(recording >= opts.recordingSlots ? RECORDING_KINDS : []),
      ...(active.size - recording >= generalSlots ? OTHER_KINDS : []),
    ];
  }
  /** Claim jobs until the slots are full or nothing is runnable; returns the claimed jobs. */
  async function fill(): Promise<JobRow[]> {
    const claimed: JobRow[] = [];
    while (active.size < opts.concurrency) {
      const skip = skipKinds();
      if (skip.length === JOB_KINDS.length) break;
      const job = await claimJob(skip);
      if (!job) break;
      const done = runJob(job, opts.handlers, opts.heartbeatMs).finally(() => {
        active.delete(job.id);
        opts.onDone?.();
      });
      active.set(job.id, { kind: job.kind as JobKind, done });
      claimed.push(job);
    }
    return claimed;
  }
  return { active, fill };
}

/**
 * Requeue jobs a stopped worker left running; the ones out of attempts failed for good, so run
 * their failure handling (a transcription's audio is marked failed, not left `transcribing`).
 */
export async function recover(): Promise<void> {
  for (const job of await recoverStuckJobs())
    await onFinalFailure[job.kind as JobKind]?.(
      job,
      job.error ?? 'The worker stopped while running this job.',
    ).catch((e) => console.error(`failure handling of job ${job.id}`, e));
}

/** Queue a feed_poll for every due feed that has none queued or running. */
export async function scheduleFeeds(): Promise<number> {
  let queued = 0;
  for (const source of await dueFeeds()) {
    const [busy] = await db
      .select({ id: jobs.id })
      .from(jobs)
      .where(
        and(
          eq(jobs.kind, 'feed_poll'),
          inArray(jobs.status, ['queued', 'running']),
          sql`${jobs.payload}->>'sourceId' = ${source.id}`,
        ),
      )
      .limit(1);
    if (busy) continue;
    await enqueueJob(db, {
      kind: 'feed_poll',
      spaceId: source.spaceId,
      payload: { sourceId: source.id },
      actorId: null,
    });
    queued++;
  }
  return queued;
}

/**
 * Search by meaning: embed document sections and wiki chunks that have no vector yet, a batch per
 * tick (a fetch embeds its own sections at once; this catches up older ones and wiki edits).
 * Never more than one pass at a time; off without EMBED_URL.
 */
let embedding = false;
function embedBacklog(): void {
  if (embedding) return;
  embedding = true;
  (async () => {
    await embedDocSections(db, { max: 256 });
    await embedWikiBacklog(db, 256);
  })()
    .catch((e) => console.error('embedding backlog failed', e))
    .finally(() => {
      embedding = false;
    });
}

async function main(): Promise<void> {
  await runMigrations();
  await import('./ops/index.ts');
  // The API process NOTIFYs when the stt service calls back: the polling job polls at once.
  await sqlClient.listen(STT_CALLBACK_CHANNEL, (jobId) => sttWakeups.wake(jobId));
  let stopping = false;
  let wake: (() => void) | null = null;
  const slots = createSlots({ ...env.worker, onDone: () => wake?.() });
  for (const sig of ['SIGINT', 'SIGTERM'] as const)
    process.on(sig, () => {
      stopping = true;
      wake?.();
    });
  let lastFeeds = 0;
  let lastRecover = 0;
  console.log(
    `study worker started (${env.worker.concurrency} slots, ${env.worker.recordingSlots} for downloads and transcriptions)`,
  );
  while (!stopping) {
    const now = Date.now();
    if (now - lastRecover > 60_000) {
      lastRecover = now;
      await recover().catch((e) => console.error('recover failed', e));
    }
    if (now - lastFeeds > env.feedTickSec * 1000) {
      lastFeeds = now;
      await scheduleFeeds().catch((e) => console.error('feed scheduling failed', e));
      embedBacklog();
    }
    await slots.fill().catch((e) => console.error('claim failed', e));
    await new Promise<void>((resolve) => {
      const t = setTimeout(resolve, 2000);
      wake = () => {
        clearTimeout(t);
        wake = null;
        resolve();
      };
    });
  }
  console.log(`study worker stopping; waiting for ${slots.active.size} job(s)`);
  const ids = [...slots.active.keys()];
  await Promise.race([
    Promise.allSettled([...slots.active.values()].map((a) => a.done)),
    new Promise((r) => setTimeout(r, 20_000)),
  ]);
  for (const id of ids) if (slots.active.has(id)) await releaseJob(id).catch(() => {});
  await sqlClient.end();
}

if (import.meta.url === `file://${process.argv[1]}`) await main();
