// A document's fetch as a Workflow (instance id: its doc_fetch job's id): plan in the space
// object, fetch through services/fetch, store new bytes in R2, record the snapshot, then extract
// it through the service and store the text and sections. Steps return summaries, never the
// bytes or the text (a step's result is at most 1 MiB): bytes go to R2 and text goes straight to
// the space object inside the step. A step that fails for good ends its job failed (jobFailed),
// so a job never stays running.

import {
  WorkflowEntrypoint,
  type WorkflowEvent,
  type WorkflowStep,
  type WorkflowStepConfig,
} from 'cloudflare:workers';
import { NonRetryableError } from 'cloudflare:workflows';
import type { DocFetchPlan, JobFetchedResult } from '@nrvo/documents/workers';
import type { Env } from '../env.ts';
import { fetchService } from '../fetchService.ts';
import { failure, inSpace, type Steps, serviceError } from './steps.ts';

export { flowInstanceId } from './steps.ts';

export type DocFetchParams = { spaceId: string; jobId: string; documentId: string };

export const FETCH_STEP: WorkflowStepConfig = {
  retries: { limit: 3, delay: '10 seconds', backoff: 'exponential' },
  timeout: '2 minutes',
};
const EXTRACT: WorkflowStepConfig = {
  retries: { limit: 2, delay: '10 seconds', backoff: 'exponential' },
  timeout: '2 minutes',
};

const EXT: Record<string, string> = {
  'text/html': 'html',
  'application/xhtml+xml': 'html',
  'application/pdf': 'pdf',
  'text/plain': 'txt',
  'text/markdown': 'md',
};

/** Where a snapshot's raw bytes live in R2 (Postgres Study's storage key layout). */
export const snapshotKey = (p: DocFetchParams, snapshotId: string, contentType: string) =>
  `spaces/${p.spaceId}/documents/${p.documentId}/${snapshotId}.${EXT[contentType] ?? 'bin'}`;

export async function docFetchSteps(
  env: Pick<Env, 'SPACE' | 'DOCUMENTS' | 'FETCH_URL' | 'FETCH_SECRET'>,
  p: DocFetchParams,
  step: Steps,
): Promise<string> {
  // The job a failure belongs to: the fetch, then its extraction.
  let failing: { jobId: string; snapshotId?: string } = { jobId: p.jobId };
  try {
    const plan = await step.do('plan', () =>
      inSpace<DocFetchPlan | null>(env, p.spaceId, 'documents.jobPlan', {
        jobId: p.jobId,
        documentId: p.documentId,
      }),
    );
    if (!plan) return 'no longer approved';
    const fetched = await step.do('fetch', FETCH_STEP, async () => {
      let got: Awaited<ReturnType<ReturnType<typeof fetchService>['fetch']>>;
      try {
        got = await fetchService(env).fetch(plan.request);
      } catch (e) {
        throw serviceError(e);
      }
      const record = (meta: unknown, objectKey: string | null) =>
        inSpace<JobFetchedResult>(env, p.spaceId, 'documents.jobFetched', {
          jobId: p.jobId,
          documentId: p.documentId,
          snapshotId: plan.snapshotId,
          extractJobId: plan.extractJobId,
          meta,
          objectKey,
        });
      if ('unchanged' in got) return record(null, null);
      let objectKey: string | null = null;
      if (got.meta.sha256 !== plan.latestHash) {
        objectKey = snapshotKey(p, plan.snapshotId, got.meta.contentType);
        await env.DOCUMENTS.put(objectKey, got.bytes, {
          httpMetadata: { contentType: got.meta.contentType },
        });
      }
      return record(got.meta, objectKey);
    });
    if (!fetched.extractJobId || !fetched.snapshotId) return fetched.summary;
    failing = { jobId: fetched.extractJobId, snapshotId: fetched.snapshotId };
    return await step.do('extract', EXTRACT, async () => {
      const object = fetched.objectKey ? await env.DOCUMENTS.get(fetched.objectKey) : null;
      if (!object) throw new NonRetryableError('Snapshot bytes are missing from storage.');
      let result: Awaited<ReturnType<ReturnType<typeof fetchService>['extract']>>;
      try {
        result = await fetchService(env).extract(
          new Uint8Array(await object.arrayBuffer()),
          fetched.contentType ?? 'application/octet-stream',
          fetched.finalUrl ?? '',
        );
      } catch (e) {
        throw serviceError(e);
      }
      const out = await inSpace<{ sections: number; chars: number }>(
        env,
        p.spaceId,
        'documents.jobExtracted',
        { jobId: fetched.extractJobId, snapshotId: fetched.snapshotId, result },
      );
      return `extracted ${out.sections} sections, ${out.chars} characters`;
    });
  } catch (e) {
    const message = failure(e);
    await step.do('fail', async () => {
      await inSpace(env, p.spaceId, 'documents.jobFailed', {
        jobId: failing.jobId,
        documentId: p.documentId,
        ...(failing.snapshotId ? { snapshotId: failing.snapshotId } : {}),
        message,
      });
    });
    return `failed: ${message}`.slice(0, 300);
  }
}

export class DocFetchFlow extends WorkflowEntrypoint<Env, DocFetchParams> {
  override run(event: Readonly<WorkflowEvent<DocFetchParams>>, step: WorkflowStep) {
    return docFetchSteps(this.env, event.payload, step);
  }
}
