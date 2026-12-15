// A space's background jobs: document fetches, extractions and feed polls (exports and
// recordings arrive in plans 2a-4 and 2b). A wait (waitSec) is a long-poll on the space's bus:
// the host's updateJob publishes { entity: 'job', id } after each commit. Description is
// Postgres Study's.

import { type Bus, type Db, defineOp, type OpWatch, scopeTopic } from '@nrvo/kernel';
import type { JobSummary } from '@nrvo/study-server/contract';
import { and, asc, desc, eq, inArray, lt } from 'drizzle-orm';
import { STUCK_AFTER_MS } from '../documents.ts';
import { jobs } from '../schema/space.ts';
import { requireSpace } from '../scopes.ts';

defineOp({
  name: 'jobs.list',
  description:
    'Background work of a space, newest first: document fetches and extraction (doc_fetch, doc_extract), feed polls, exports, YouTube downloads (youtube_import) and transcriptions (transcribe), with status (queued, running, done, failed), progress and error. ' +
    'documentId is set on doc_fetch/doc_extract jobs and recordingId on recording jobs; filter with documentId (one document\'s fetch and extraction) or recordingId (with kinds ["youtube_import","transcribe"] for a transcript). ' +
    'To wait, pass status ["queued","running"] and waitSec (1–55): while any listed job is unfinished the call holds until one of them changes status (starts, finishes, fails), then returns the fresh list — or returns after waitSec when nothing changed. Call it again until the list is empty (empty = nothing pending; a failed job\'s error says why — documents_refetch retries a document). No sleep loop is needed; without waitSec the call answers at once. ' +
    'Export jobs (kind knowledge_export) carry `release`: the version exported and, once done, the git branch, tag and commit sha pushed (null before); other kinds have release null.',
  kind: 'read',
  surfaces: ['web', 'mcp'],
  home: ({ spaceId }) => ({ kind: 'space', id: spaceId }),
  watch: ({ spaceId, waitSec }, bus) => (waitSec ? watchJobs(spaceId, bus, waitSec * 1000) : null),
  async run(ctx, input): Promise<JobSummary[]> {
    await requireSpace(ctx, input.spaceId, 'read');
    const rows = await ctx.db
      .select()
      .from(jobs)
      .where(
        and(
          input.recordingId ? eq(jobs.recordingId, input.recordingId) : undefined,
          input.documentId ? eq(jobs.documentId, input.documentId) : undefined,
          input.status?.length ? inArray(jobs.status, input.status) : undefined,
          input.kinds?.length ? inArray(jobs.kind, input.kinds) : undefined,
        ),
      )
      .orderBy(desc(jobs.createdAt))
      .limit(input.limit);
    return rows.map((j) => ({
      id: j.id,
      kind: j.kind,
      recordingId: j.recordingId,
      documentId: j.kind === 'doc_fetch' || j.kind === 'doc_extract' ? j.documentId : null,
      status: j.status,
      progress: j.progress,
      error: j.error,
      createdAt: j.createdAt.toISOString(),
      finishedAt: j.status === 'done' || j.status === 'failed' ? j.updatedAt.toISOString() : null,
      release:
        j.kind === 'knowledge_export'
          ? {
              version: j.release?.version ?? '',
              branch: j.release?.branch ?? null,
              tag: j.release?.tag ?? null,
              commit: j.release?.commit ?? null,
            }
          : null,
    }));
  },
});

const unfinished = (j: JobSummary) => j.status === 'queued' || j.status === 'running';

/**
 * The long poll: subscribes before the call runs, so a change while it ran is not missed.
 * `wait` holds only while a listed job is unfinished, and resolves when one of the listed jobs
 * changes (or at the deadline, `ms` after the call ran). No AbortSignal crosses a Durable Object
 * call: a wait whose client went away ends at its deadline. Holds neither the op queue nor a
 * transaction.
 */
function watchJobs(spaceId: string, bus: Bus, ms: number): OpWatch<JobSummary[]> {
  const seen = new Set<string>();
  let onJob = (id: string) => void seen.add(id);
  const unsubscribe = bus.subscribe(scopeTopic('space', spaceId), (m) => {
    if (m.type === 'invalidate' && m.entity === 'job' && typeof m.id === 'string') onJob(m.id);
  });
  let finish = () => {};
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cancel = () => {
    unsubscribe();
    clearTimeout(timer);
    finish();
  };
  return {
    cancel,
    wait(list) {
      const pending = new Set(list.filter(unfinished).map((j) => j.id));
      if (!pending.size) return null;
      // A listed job changed while the call ran: run it again at once.
      if ([...seen].some((id) => pending.has(id))) {
        cancel();
        return Promise.resolve();
      }
      return new Promise<void>((resolve) => {
        finish = () => {
          finish = () => {};
          resolve();
          cancel();
        };
        onJob = (id) => {
          if (pending.has(id)) finish();
        };
        timer = setTimeout(() => finish(), ms);
      });
    },
  };
}

defineOp({
  name: 'jobs.reap',
  description:
    "Internal (the space's alarm): fail every queued or running job not updated for 30 minutes (its Workflow was lost or could not reach the space), so it blocks no retry and no waiter.",
  kind: 'write',
  surfaces: ['internal'],
  home: ({ spaceId }) => ({ kind: 'space', id: spaceId }),
  async run(ctx, input) {
    const stuck = await ctx.db
      .update(jobs)
      .set({
        status: 'failed',
        error:
          'No progress for 30 minutes: the job was stopped. Retry it (documents_refetch, sources_poll).',
        updatedAt: new Date(),
      })
      .where(
        and(
          inArray(jobs.status, ['queued', 'running']),
          lt(jobs.updatedAt, new Date(Date.now() - STUCK_AFTER_MS)),
        ),
      )
      .returning({ id: jobs.id });
    for (const { id } of stuck)
      ctx.publish(scopeTopic('space', input.spaceId), { type: 'invalidate', entity: 'job', id });
    return { failed: stuck.length };
  },
});

/** When the space's oldest unfinished job times out (ms), or null when none is unfinished. */
export async function nextJobTimeoutAt(db: Db): Promise<number | null> {
  const [row] = await db
    .select({ updatedAt: jobs.updatedAt })
    .from(jobs)
    .where(inArray(jobs.status, ['queued', 'running']))
    .orderBy(asc(jobs.updatedAt))
    .limit(1);
  return row ? row.updatedAt.getTime() + STUCK_AFTER_MS : null;
}
