// A space's background jobs. Nothing queues jobs on Workers yet (documents, exports and
// recordings arrive in plans 2a-3, 2a-4 and 2b), so the list is empty and a wait (waitSec)
// answers at once: nothing listed is queued or running. Description is Postgres Study's.

import { defineOp } from '@nrvo/kernel';
import type { JobSummary } from '@nrvo/study-server/contract';
import { and, desc, eq, inArray } from 'drizzle-orm';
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
