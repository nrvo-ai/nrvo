// Factory's background worker: GitHub event processing and PR checks. Run it beside main.ts.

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
import { and, eq } from 'drizzle-orm';
import { db, sqlClient } from './db.ts';
import { runGitHubEvent, runPrCheck } from './github/apply.ts';
import { JOB_KINDS, type JobKind } from './kernel.ts';
import { runMigrations } from './migrate.ts';

type Handler = (job: JobRow) => Promise<string>;

const handlers: Record<JobKind, Handler> = {
  github_event: runGitHubEvent,
  pr_check: runPrCheck,
};

/** How often a running job's lockedAt is refreshed, so recoverStuckJobs leaves it alone. */
export const HEARTBEAT_MS = 60_000;
/** Jobs run at once (FACTORY_WORKER_CONCURRENCY, default 2). */
const CONCURRENCY = Math.max(1, Number(process.env.FACTORY_WORKER_CONCURRENCY) || 2);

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
    await failJob(job, message, e instanceof PermanentError).catch(() => true);
    console.warn(`job ${job.id} (${job.kind}) failed: ${message}`);
  } finally {
    clearInterval(heartbeat);
  }
}

async function main(): Promise<void> {
  await runMigrations();
  await import('./ops/index.ts');
  let stopping = false;
  let wake: (() => void) | null = null;
  const active = new Map<string, Promise<void>>();
  for (const sig of ['SIGINT', 'SIGTERM'] as const)
    process.on(sig, () => {
      stopping = true;
      wake?.();
    });
  let lastRecover = 0;
  console.log(`factory worker started (${CONCURRENCY} slots, kinds ${JOB_KINDS.join(', ')})`);
  while (!stopping) {
    const now = Date.now();
    if (now - lastRecover > 60_000) {
      lastRecover = now;
      await recoverStuckJobs().catch((e) => console.error('recover failed', e));
    }
    try {
      while (active.size < CONCURRENCY) {
        const job = await claimJob();
        if (!job) break;
        const done = runJob(job).finally(() => {
          active.delete(job.id);
          wake?.();
        });
        active.set(job.id, done);
      }
    } catch (e) {
      console.error('claim failed', e);
    }
    await new Promise<void>((resolve) => {
      const t = setTimeout(resolve, 2000);
      wake = () => {
        clearTimeout(t);
        wake = null;
        resolve();
      };
    });
  }
  console.log(`factory worker stopping; waiting for ${active.size} job(s)`);
  const ids = [...active.keys()];
  await Promise.race([
    Promise.allSettled([...active.values()]),
    new Promise((r) => setTimeout(r, 20_000)),
  ]);
  for (const id of ids) if (active.has(id)) await releaseJob(id).catch(() => {});
  await sqlClient.end();
}

if (import.meta.url === `file://${process.argv[1]}`) await main();
