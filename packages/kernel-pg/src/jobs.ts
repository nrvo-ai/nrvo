// Job queue mechanics: claim, progress, finish, retry with backoff, recover stuck jobs. Modules
// enqueue rows into `jobs` and the variant's worker runs their handlers; the variant may set a
// claim policy (extra conditions and order) and how a job's changes are announced.

import { eq, type SQL, sql } from 'drizzle-orm';
import { db } from './db.ts';
import { jobs, workers } from './schema.ts';

export type JobRow = typeof jobs.$inferSelect;

/** A job that must not be retried (bad input, missing configuration). */
export class PermanentError extends Error {}

export const MAX_ATTEMPTS = 3;
export const STUCK_AFTER_MIN = 15;
const BACKOFF_BASE_SEC = 30;

export interface ClaimPolicy {
  /** Extra conditions on the candidate job, aliased `q` (e.g. per-team limits). */
  where?: SQL;
  /** The candidates' order (alias `q`); default run_after, created_at, id. */
  orderBy?: SQL;
}

let policy: ClaimPolicy = {};
let announce: ((job: JobRow) => void) | null = null;

/** The variant's claim policy (see claimJob). */
export function useClaimPolicy(p: ClaimPolicy): void {
  policy = p;
}

/** How a job's changes reach clients (e.g. a realtime message on its scope's topic). */
export function useJobAnnouncer(fn: (job: JobRow) => void): void {
  announce = fn;
}

function publishJob(job: JobRow): void {
  announce?.(job);
}

/**
 * Atomically take the next runnable job, or null: the first queued job whose run_after has
 * passed, in the policy's order, skipping kinds in `skipKinds` (kinds this worker has no free
 * slot for) and jobs the policy's `where` rules out. FOR UPDATE SKIP LOCKED, so workers never
 * claim the same job.
 */
export async function claimJob(skipKinds: readonly JobRow['kind'][] = []): Promise<JobRow | null> {
  const skip = skipKinds.length
    ? sql`and q.kind not in (${sql.join(
        skipKinds.map((k) => sql`${k}`),
        sql`, `,
      )})`
    : sql``;
  const extra = policy.where ? sql`and (${policy.where})` : sql``;
  const order = policy.orderBy ?? sql`q.run_after, q.created_at, q.id`;
  const rows = await db.execute<{ id: string }>(sql`
    update ${jobs} set status = 'running', locked_at = now(), started_at = now(),
      updated_at = now(), attempts = attempts + 1, progress = 'Starting'
    where id = (
      select q.id from ${jobs} q
      where q.status = 'queued' and q.run_after <= now() ${skip} ${extra}
      order by ${order}
      limit 1
      for update skip locked
    )
    returning id`);
  const id = rows[0]?.id;
  if (!id) return null;
  const [job] = await db.select().from(jobs).where(eq(jobs.id, id));
  if (job) publishJob(job);
  return job ?? null;
}

export async function setProgress(job: JobRow, progress: string): Promise<void> {
  const [row] = await db
    .update(jobs)
    .set({ progress, lockedAt: new Date(), updatedAt: new Date() })
    .where(eq(jobs.id, job.id))
    .returning();
  if (row) publishJob(row);
}

export async function completeJob(job: JobRow, progress = 'Done'): Promise<void> {
  const [row] = await db
    .update(jobs)
    .set({ status: 'done', progress, error: null, lockedAt: null, updatedAt: new Date() })
    .where(eq(jobs.id, job.id))
    .returning();
  if (row) publishJob(row);
}

/** Record a failure. Returns true when the job will be retried. */
export async function failJob(job: JobRow, message: string, permanent: boolean): Promise<boolean> {
  const retry = !permanent && job.attempts < MAX_ATTEMPTS;
  const delaySec = BACKOFF_BASE_SEC * 2 ** Math.max(0, job.attempts - 1);
  const [row] = await db
    .update(jobs)
    .set(
      retry
        ? {
            status: 'queued',
            error: message.slice(0, 1000),
            progress: `Retrying (attempt ${job.attempts + 1} of ${MAX_ATTEMPTS})`,
            runAfter: new Date(Date.now() + delaySec * 1000),
            lockedAt: null,
            startedAt: null,
            updatedAt: new Date(),
          }
        : {
            status: 'failed',
            error: message.slice(0, 1000),
            progress: null,
            lockedAt: null,
            updatedAt: new Date(),
          },
    )
    .where(eq(jobs.id, job.id))
    .returning();
  if (row) publishJob(row);
  return retry;
}

/** Put a job we hold back in the queue without counting the attempt (worker shutdown). */
export async function releaseJob(jobId: string): Promise<void> {
  await db.execute(sql`
    update ${jobs} set status = 'queued', locked_at = null, started_at = null, updated_at = now(),
      attempts = greatest(attempts - 1, 0), progress = 'Queued'
    where id = ${jobId} and status = 'running'`);
}

/**
 * Jobs left `running` by a crashed worker: requeue them, or fail them when out of attempts.
 * Returns the failed ones so their handlers can clean up.
 */
export async function recoverStuckJobs(): Promise<JobRow[]> {
  const requeued = await db.execute<{ id: string }>(sql`
    update ${jobs} set status = 'queued', locked_at = null, started_at = null, updated_at = now(), progress = 'Requeued after a worker stopped'
    where status = 'running' and locked_at < now() - make_interval(mins => ${STUCK_AFTER_MIN})
      and attempts < ${MAX_ATTEMPTS}
    returning id`);
  const failed = await db.execute<{ id: string }>(sql`
    update ${jobs} set status = 'failed', locked_at = null, updated_at = now(), progress = null,
      error = 'The worker stopped while running this job.'
    where status = 'running' and locked_at < now() - make_interval(mins => ${STUCK_AFTER_MIN})
    returning id`);
  const ids = [...requeued.map((r) => r.id), ...failed.map((r) => r.id)];
  if (ids.length) console.warn(`recovered ${ids.length} stuck job(s)`);
  const rows: JobRow[] = [];
  for (const { id } of ids.map((id) => ({ id }))) {
    const [row] = await db.select().from(jobs).where(eq(jobs.id, id));
    if (row) {
      publishJob(row);
      if (row.status === 'failed') rows.push(row);
    }
  }
  return rows;
}

/**
 * Announce (or keep announcing) a running worker and its slots; withJobEstimates sums the live
 * rows. An upsert, so a row removed by hand comes back on the next beat.
 */
export async function beatWorker(
  id: string,
  concurrency: number,
  kindConcurrency: Record<string, number>,
): Promise<void> {
  await db
    .insert(workers)
    .values({ id, concurrency, kindConcurrency })
    .onConflictDoUpdate({ target: workers.id, set: { lastSeenAt: sql`now()` } });
  // Rows of crashed workers stop counting after WORKER_STALE_SEC; drop them after a day.
  await db.delete(workers).where(sql`${workers.lastSeenAt} < now() - interval '1 day'`);
}

/** Clean shutdown: stop counting this worker's slots right away. */
export async function removeWorker(id: string): Promise<void> {
  await db.delete(workers).where(eq(workers.id, id));
}
