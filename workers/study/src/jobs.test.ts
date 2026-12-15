// Feed polls, the sweep for due feeds, and waiting on jobs (jobs.list waitSec).

import { env } from 'cloudflare:test';
import type { FeedResult } from '@nrvo/documents/service';
import { docSources } from '@nrvo/documents/workers';
import { eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it } from 'vitest';
import { type FetchService, setFetchServiceForTests } from './fetchService.ts';
import { feedPollSteps } from './flows/feedPoll.ts';
import { setJobStartForTests } from './objects/space.ts';
import { jobs } from './schema/space.ts';
import { call, inlineStep, inSpace, jobStep, jobsOf, signUp, spaceObject } from './test/helpers.ts';

const feedOf = (items: { url: string; title: string }[]): FetchService => ({
  fetch: async () => ({ unchanged: true }),
  extract: async () => {
    throw new Error('not used');
  },
  feed: async (): Promise<FeedResult> => ({
    unchanged: false,
    items: items.map((i) => ({ ...i, publishedAt: '2026-12-14T10:00:00.000Z', authors: ['A'] })),
    etag: '"f1"',
    lastModified: null,
  }),
});

async function spaceWith(sources: object[]) {
  const ana = await signUp('ana@study.test');
  const space = await call(ana, 'spaces.create', { name: 'Feeds' });
  const saved = await call(ana, 'sources.save', { spaceId: space.id, sources });
  return {
    ana,
    spaceId: space.id as string,
    sources: saved.sources as { id: string; kind: string; value: string }[],
  };
}

let started: { jobId: string; kind: string }[];
beforeEach(() => {
  started = [];
  setJobStartForTests(async (m) => void started.push(m));
});

describe('feed polls', () => {
  it('feed poll: new items proposed; autoApprove + primary + domain entry approves and queues a fetch', async () => {
    const s = await spaceWith([
      { kind: 'domain', value: 'example.com', trust: 'primary' },
      { kind: 'rss', value: 'https://example.com/feed', trust: 'primary', autoApprove: true },
    ]);
    const feed = s.sources.find((x) => x.kind === 'rss')!;
    setFetchServiceForTests(
      feedOf([
        { url: 'https://example.com/post-1', title: 'On the list' },
        { url: 'https://elsewhere.org/post-2', title: 'Off the list' },
      ]),
    );
    await call(s.ana, 'sources.poll', { sourceId: feed.id });
    const poll = (await jobsOf(s.spaceId)).find((j) => j.kind === 'feed_poll')!;
    expect(poll.sourceId).toBe(feed.id);
    const out = await feedPollSteps(
      env,
      { spaceId: s.spaceId, jobId: poll.id, sourceId: feed.id },
      inlineStep,
    );
    expect(out).toMatch(/2 new documents, 1 queued/);
    const { documents } = await call(s.ana, 'documents.list', { spaceId: s.spaceId });
    const by = Object.fromEntries(
      documents.map((d: { url: string; status: string }) => [d.url, d.status]),
    );
    expect(by).toEqual({
      'https://example.com/post-1': 'approved',
      'https://elsewhere.org/post-2': 'proposed',
    });
    const after = await jobsOf(s.spaceId);
    expect(after.find((j) => j.id === poll.id)!.status).toBe('done');
    expect(started.map((m) => m.kind)).toEqual(['feed_poll', 'doc_fetch']);
    const [source] = await inSpace(s.spaceId, (db) =>
      db.select().from(docSources).where(eq(docSources.id, feed.id)),
    );
    expect(source).toMatchObject({ etag: '"f1"', pollError: null });
    expect(source!.lastPolledAt).not.toBeNull();
    // The same items again add nothing.
    await inSpace(s.spaceId, (db) => db.update(docSources).set({ lastPolledAt: null }));
    await call(s.ana, 'sources.poll', { sourceId: feed.id });
    const second = (await jobsOf(s.spaceId)).find(
      (j) => j.kind === 'feed_poll' && j.status === 'queued',
    )!;
    expect(
      await feedPollSteps(
        env,
        { spaceId: s.spaceId, jobId: second.id, sourceId: feed.id },
        inlineStep,
      ),
    ).toMatch(/0 new documents/);
  });

  it('a failed poll sets pollError and fails the job', async () => {
    const s = await spaceWith([
      { kind: 'rss', value: 'https://example.com/feed', trust: 'primary' },
    ]);
    setFetchServiceForTests({
      ...feedOf([]),
      feed: async () => {
        throw new Error('fetch service unreachable');
      },
    });
    await call(s.ana, 'sources.poll', { sourceId: s.sources[0]!.id });
    const [poll] = await jobsOf(s.spaceId);
    await feedPollSteps(
      env,
      { spaceId: s.spaceId, jobId: poll!.id, sourceId: s.sources[0]!.id },
      inlineStep,
    );
    expect((await jobsOf(s.spaceId))[0]!.status).toBe('failed');
    const { sources } = await call(s.ana, 'sources.list', { spaceId: s.spaceId });
    expect(sources[0].pollError).toContain('unreachable');
  });

  it('sweep starts a poll only for due feeds without an active poll', async () => {
    const s = await spaceWith([
      { kind: 'domain', value: 'example.com', trust: 'primary' },
      { kind: 'rss', value: 'https://example.com/due', trust: 'primary' },
      { kind: 'rss', value: 'https://example.com/recent', trust: 'primary' },
      { kind: 'rss', value: 'https://example.com/busy', trust: 'primary' },
    ]);
    const id = (v: string) => s.sources.find((x) => x.value.endsWith(v))!.id;
    await inSpace(s.spaceId, (db) =>
      db
        .update(docSources)
        .set({ lastPolledAt: new Date() })
        .where(eq(docSources.id, id('recent'))),
    );
    await call(s.ana, 'sources.poll', { sourceId: id('busy') });
    started = [];
    await spaceObject(s.spaceId).pollDueFeeds();
    const polls = (await jobsOf(s.spaceId)).filter((j) => j.kind === 'feed_poll');
    expect(polls.map((j) => j.sourceId).sort()).toEqual([id('busy'), id('due')].sort());
    expect(started).toHaveLength(1);
    // Again: the due feed has an active poll now.
    await spaceObject(s.spaceId).pollDueFeeds();
    expect((await jobsOf(s.spaceId)).filter((j) => j.kind === 'feed_poll')).toHaveLength(2);
  });

  it('the account lists its spaces for the sweep', async () => {
    const s = await spaceWith([]);
    const { accountObject } = await import('./objects/stubs.ts');
    expect(await accountObject(env).spaceIds()).toContain(s.spaceId);
  });
});

describe('jobs.list waitSec', () => {
  it('jobs.list waitSec returns when the job finishes, not at the deadline', async () => {
    const s = await spaceWith([
      { kind: 'rss', value: 'https://example.com/feed', trust: 'primary' },
    ]);
    await call(s.ana, 'sources.poll', { sourceId: s.sources[0]!.id });
    const [poll] = await jobsOf(s.spaceId);
    const t0 = Date.now();
    const waiting = call(s.ana, 'jobs.list', {
      spaceId: s.spaceId,
      status: ['queued', 'running'],
      waitSec: 20,
    });
    await new Promise((r) => setTimeout(r, 300));
    await jobStep(s.spaceId, 'documents.jobFailed', {
      jobId: poll!.id,
      sourceId: s.sources[0]!.id,
      message: 'stopped',
    });
    expect(await waiting).toEqual([]);
    expect(Date.now() - t0).toBeLessThan(10_000);
  });

  it('jobs.list waitSec with nothing pending answers at once', async () => {
    const s = await spaceWith([]);
    const t0 = Date.now();
    expect(
      await call(s.ana, 'jobs.list', {
        spaceId: s.spaceId,
        status: ['queued', 'running'],
        waitSec: 20,
      }),
    ).toEqual([]);
    expect(Date.now() - t0).toBeLessThan(2_000);
    await inSpace(s.spaceId, (db) => db.select().from(jobs));
  });
});
