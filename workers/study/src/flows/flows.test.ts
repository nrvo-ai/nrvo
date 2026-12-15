// Fetching and extraction as Workflows, with a fake fetch service: the steps driven inline (one
// run each, no retries) and one fetch end to end in the pool's Workflows runtime.

import {
  env,
  introspectWorkflow,
  introspectWorkflowInstance,
  runInDurableObject,
} from 'cloudflare:test';
import type { ExtractResult, FetchedMeta } from '@nrvo/documents/service';
import { docSnapshots, documents } from '@nrvo/documents/workers';
import { eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it } from 'vitest';
import { type FetchService, FetchServiceError, setFetchServiceForTests } from '../fetchService.ts';
import { setJobStartForTests } from '../objects/space.ts';
import { call, inlineStep, inSpace, jobsOf, signUp, spaceObject } from '../test/helpers.ts';
import { docFetchSteps, FETCH_STEP, flowInstanceId } from './docFetch.ts';

const HTML = '<html><body><h1>Caching</h1><p>Cache reads cost a tenth.</p></body></html>';

async function sha256(bytes: Uint8Array) {
  const d = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** A fetch service answering `body` for every URL and extracting it as one section. */
function fakeService(
  body = HTML,
  more: Partial<FetchService> = {},
): FetchService & { fetches: number } {
  const svc = {
    fetches: 0,
    async fetch(req: { url: string }) {
      svc.fetches++;
      const bytes = new TextEncoder().encode(body);
      const meta: FetchedMeta = {
        finalUrl: req.url,
        contentType: 'text/html',
        etag: null,
        lastModified: null,
        sizeBytes: bytes.length,
        sha256: await sha256(bytes),
      };
      return { meta, bytes };
    },
    async extract(bytes: Uint8Array): Promise<ExtractResult> {
      const text = new TextDecoder()
        .decode(bytes)
        .replace(/<[^>]+>/g, ' ')
        .trim();
      return {
        title: 'Caching',
        text,
        sections: [
          {
            path: '1',
            heading: 'Caching',
            trail: ['Caching'],
            level: 1,
            start: 0,
            end: text.length,
            page: null,
          },
        ],
        licence: null,
        extractor: 'documents/2/test',
      };
    },
    async feed() {
      return { unchanged: true as const };
    },
    ...more,
  };
  return svc;
}

/** An approved document in a fresh space (its doc_fetch job queued, not started). */
async function approvedDoc(url = 'https://example.com/caching') {
  const ana = await signUp('ana@study.test');
  const space = await call(ana, 'spaces.create', { name: 'Fetch space' });
  await call(ana, 'sources.save', {
    spaceId: space.id,
    sources: [{ kind: 'domain', value: 'example.com', trust: 'primary' }],
  });
  const { document } = await call(ana, 'documents.propose', { spaceId: space.id, url });
  const [job] = await jobsOf(space.id);
  return { ana, spaceId: space.id as string, documentId: document.id as string, jobId: job!.id };
}

const docRow = (spaceId: string, id: string) =>
  inSpace(
    spaceId,
    async (db) => (await db.select().from(documents).where(eq(documents.id, id)))[0]!,
  );
const snapshotsOf = (spaceId: string, documentId: string) =>
  inSpace(spaceId, (db) =>
    db.select().from(docSnapshots).where(eq(docSnapshots.documentId, documentId)),
  );

describe('DocFetchFlow steps', () => {
  let started: string[];
  beforeEach(() => {
    started = [];
    setJobStartForTests(async (m) => void started.push(m.jobId));
  });

  const run = (p: { spaceId: string; jobId: string; documentId: string }) =>
    docFetchSteps(env, p, inlineStep);

  it('approve, fetch, extract: the document has a latest snapshot with sections; jobs end done', async () => {
    setFetchServiceForTests(fakeService());
    const p = await approvedDoc();
    expect(started).toEqual([p.jobId]);
    await run(p);
    const doc = await docRow(p.spaceId, p.documentId);
    expect(doc.latestSnapshotId).toMatch(/^dsn_space\./);
    expect(doc.fetchError).toBeNull();
    const jobs = await jobsOf(p.spaceId);
    expect(jobs.map((j) => [j.kind, j.status])).toEqual([
      ['doc_fetch', 'done'],
      ['doc_extract', 'done'],
    ]);
    const read = await call(p.ana, 'documents.read', { documentId: p.documentId });
    expect(read.sections[0].text).toContain('Cache reads cost a tenth.');
    const [snap] = await snapshotsOf(p.spaceId, p.documentId);
    const stored = await env.DOCUMENTS.get(snap!.objectKey!);
    expect(await stored!.text()).toBe(HTML);
    expect(snap!.objectKey).toBe(`spaces/${p.spaceId}/documents/${p.documentId}/${snap!.id}.html`);
  });

  it('an unchanged fetch adds no snapshot', async () => {
    const svc = fakeService();
    setFetchServiceForTests(svc);
    const p = await approvedDoc();
    await run(p);
    const { jobs } = await import('../schema/space.ts');
    await inSpace(p.spaceId, (db) => db.update(jobs).set({ status: 'done' }));
    await call(p.ana, 'documents.refetch', { documentId: p.documentId });
    const again = (await jobsOf(p.spaceId)).find((j) => j.status === 'queued')!;
    expect(await run({ ...p, jobId: again.id })).toMatch(/Unchanged/);
    expect(await snapshotsOf(p.spaceId, p.documentId)).toHaveLength(1);
    expect(svc.fetches).toBe(2);
  });

  it('a permanent refusal (robots) fails the job at once with the reason on fetchError', async () => {
    setFetchServiceForTests(
      fakeService(HTML, {
        fetch: async () => {
          throw new FetchServiceError(
            'robots',
            'robots.txt of https://example.com disallows it',
            true,
          );
        },
      }),
    );
    const p = await approvedDoc();
    await run(p);
    const [job] = await jobsOf(p.spaceId);
    expect(job).toMatchObject({ status: 'failed', error: expect.stringContaining('robots.txt') });
    expect((await docRow(p.spaceId, p.documentId)).fetchError).toContain('robots.txt');
  });

  it('the service down: retries, then the job is failed with fetchError set', async () => {
    setFetchServiceForTests(
      fakeService(HTML, {
        fetch: async () => {
          throw new Error('fetch service unreachable: connect ECONNREFUSED');
        },
      }),
    );
    const p = await approvedDoc();
    await run(p);
    const [job] = await jobsOf(p.spaceId);
    expect(job!.status).toBe('failed');
    expect((await docRow(p.spaceId, p.documentId)).fetchError).toContain('ECONNREFUSED');
    // The Workflow retries the fetch step before that (inline steps run once; the pool has no
    // way to skip retry delays, so the retry policy itself is what is checked).
    expect(FETCH_STEP.retries).toEqual({ limit: 3, delay: '10 seconds', backoff: 'exponential' });
  });

  it('rejected while fetching: no snapshot, job done "no longer approved"', async () => {
    let p!: Awaited<ReturnType<typeof approvedDoc>>;
    const svc = fakeService();
    setFetchServiceForTests({
      ...svc,
      async fetch(req) {
        await call(p.ana, 'documents.withdraw', { documentId: p.documentId, note: 'wrong page' });
        return svc.fetch(req);
      },
    });
    p = await approvedDoc();
    await run(p);
    expect(await snapshotsOf(p.spaceId, p.documentId)).toEqual([]);
    const [job] = await jobsOf(p.spaceId);
    expect(job).toMatchObject({ status: 'done', progress: 'no longer approved' });
  });

  it('an extraction of 2 MB text is saved (steps return summaries, not text)', async () => {
    const big = `${'word '.repeat(600_000)}`.trim(); // 3 MB of text
    setFetchServiceForTests(
      fakeService(HTML, {
        async extract() {
          return {
            title: 'Big',
            text: big,
            sections: [
              {
                path: '1',
                heading: 'Big',
                trail: ['Big'],
                level: 1,
                start: 0,
                end: 3000,
                page: null,
              },
            ],
            licence: null,
            extractor: 'documents/2/test',
          };
        },
      }),
    );
    const p = await approvedDoc();
    const out = await run(p);
    expect(out.length).toBeLessThan(500);
    const read = await call(p.ana, 'documents.read', { documentId: p.documentId });
    expect(read.snapshot.chars).toBe(big.length);
  });

  it('without FETCH_SECRET a fetch fails with "The fetch service is not configured."', async () => {
    setFetchServiceForTests(null);
    const p = await approvedDoc();
    await docFetchSteps({ ...env, FETCH_SECRET: undefined }, p, inlineStep);
    expect((await docRow(p.spaceId, p.documentId)).fetchError).toBe(
      'The fetch service is not configured.',
    );
  });

  it('job.start delivered twice starts one Workflow', async () => {
    setJobStartForTests(null);
    setFetchServiceForTests(fakeService());
    const p = await approvedDoc(); // its own job.start was recorded, not started
    setJobStartForTests(null);
    await using flow = await introspectWorkflowInstance(
      env.DOC_FETCH_FLOW,
      flowInstanceId(p.jobId),
    );
    const message = {
      jobId: p.jobId,
      kind: 'doc_fetch',
      spaceId: p.spaceId,
      documentId: p.documentId,
    };
    await runInDurableObject(spaceObject(p.spaceId), async (obj) => {
      const deliver = (
        obj as unknown as { deliver(k: string, m: unknown): Promise<void> }
      ).deliver.bind(obj);
      await deliver('job.start', message);
      await deliver('job.start', message);
    });
    await flow.waitForStatus('complete');
    expect(await snapshotsOf(p.spaceId, p.documentId)).toHaveLength(1);
  });
});

describe('DocFetchFlow end to end', () => {
  beforeEach(() => setJobStartForTests(null));

  it('approving a document runs its fetch Workflow to the end', async () => {
    setFetchServiceForTests(fakeService());
    await using flows = await introspectWorkflow(env.DOC_FETCH_FLOW);
    const p = await approvedDoc();
    const [instance] = flows.get();
    expect(instance).toBeDefined();
    await instance!.waitForStatus('complete');
    expect((await docRow(p.spaceId, p.documentId)).latestSnapshotId).not.toBeNull();
  });
});
