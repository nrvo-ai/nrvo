// Feed polls, the sweep for due feeds, and waiting on jobs (jobs.list waitSec).

import { env, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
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

describe("a space's own feed alarm", () => {
  const alarmOf = (spaceId: string) =>
    runInDurableObject(spaceObject(spaceId), (_o, state) => state.storage.getAlarm());

  it('a space with a feed arms its alarm, and the alarm starts the poll of its due feed', async () => {
    const s = await spaceWith([
      { kind: 'rss', value: 'https://example.com/feed', trust: 'primary' },
    ]);
    // Never polled: due now; the alarm comes a minute after the object started (no burst).
    const at = await alarmOf(s.spaceId);
    expect(at).not.toBeNull();
    expect(at!).toBeGreaterThan(Date.now() + 30_000);
    expect(at!).toBeLessThanOrEqual(Date.now() + 60_000);
    expect(await runDurableObjectAlarm(spaceObject(s.spaceId))).toBe(true);
    const ran = Date.now();
    expect(started.map((m) => m.kind)).toEqual(['feed_poll']);
    // Its poll is running, so the feed is still due: the alarm waits a minute after it ran (no
    // busy loop), and reads do not move it.
    const next = await alarmOf(s.spaceId);
    expect(next!).toBeGreaterThanOrEqual(ran + 59_000);
    expect(next!).toBeLessThanOrEqual(ran + 61_000);
    await call(s.ana, 'jobs.list', { spaceId: s.spaceId });
    expect(await alarmOf(s.spaceId)).toBe(next);
    // Polled now: the next alarm is the feed's interval away.
    const [source] = await inSpace(s.spaceId, (db) => db.select().from(docSources));
    await jobStep(s.spaceId, 'sources.jobPolled', {
      jobId: (await jobsOf(s.spaceId))[0]!.id,
      sourceId: source!.id,
      result: { unchanged: true },
    });
    expect(await alarmOf(s.spaceId)).toBeGreaterThan(
      Date.now() + source!.pollIntervalMin * 60_000 - 5_000,
    );
  });

  it('reads do not postpone a due feed alarm', async () => {
    const s = await spaceWith([
      { kind: 'rss', value: 'https://example.com/feed', trust: 'primary' },
    ]);
    const at = await alarmOf(s.spaceId);
    await new Promise((r) => setTimeout(r, 20));
    await call(s.ana, 'jobs.list', { spaceId: s.spaceId });
    await call(s.ana, 'sources.list', { spaceId: s.spaceId });
    expect(await alarmOf(s.spaceId)).toBe(at);
  });

  it('a space without feeds has no alarm', async () => {
    const s = await spaceWith([{ kind: 'domain', value: 'example.com', trust: 'primary' }]);
    expect(await alarmOf(s.spaceId)).toBeNull();
  });
});

describe('stuck jobs', () => {
  const alarmOf = (spaceId: string) =>
    runInDurableObject(spaceObject(spaceId), (_o, state) => state.storage.getAlarm());

  it('a job with no progress for 30 minutes no longer blocks, and the alarm fails it', async () => {
    const s = await spaceWith([{ kind: 'domain', value: 'example.com', trust: 'primary' }]);
    const { document } = await call(s.ana, 'documents.propose', {
      spaceId: s.spaceId,
      url: 'https://example.com/a',
    });
    const [job] = await jobsOf(s.spaceId);
    // A queued job arms the alarm for its timeout.
    const armed = await alarmOf(s.spaceId);
    expect(armed!).toBeGreaterThan(Date.now() + 29 * 60_000);
    expect(armed!).toBeLessThanOrEqual(job!.updatedAt.getTime() + 30 * 60_000);
    await expect(call(s.ana, 'documents.refetch', { documentId: document.id })).rejects.toThrow(
      /already/i,
    );
    // Its Workflow was lost: 31 minutes pass with no update.
    await inSpace(s.spaceId, (db) =>
      db
        .update(jobs)
        .set({ updatedAt: new Date(Date.now() - 31 * 60_000) })
        .where(eq(jobs.id, job!.id)),
    );
    expect(await runDurableObjectAlarm(spaceObject(s.spaceId))).toBe(true);
    const [stuck] = await jobsOf(s.spaceId);
    expect(stuck).toMatchObject({ status: 'failed', error: expect.stringMatching(/no progress/i) });
    // A retry is accepted again.
    await call(s.ana, 'documents.refetch', { documentId: document.id });
    expect((await jobsOf(s.spaceId)).map((j) => j.status)).toEqual(['failed', 'queued']);
  });

  it('a stuck job blocks nothing even before the alarm runs', async () => {
    const s = await spaceWith([
      { kind: 'rss', value: 'https://example.com/feed', trust: 'primary' },
    ]);
    await call(s.ana, 'sources.poll', { sourceId: s.sources[0]!.id });
    await inSpace(s.spaceId, (db) =>
      db.update(jobs).set({ updatedAt: new Date(Date.now() - 31 * 60_000) }),
    );
    await inSpace(s.spaceId, (db) => db.update(docSources).set({ lastPolledAt: null }));
    await call(s.ana, 'sources.poll', { sourceId: s.sources[0]!.id });
    expect((await jobsOf(s.spaceId)).filter((j) => j.kind === 'feed_poll')).toHaveLength(2);
  });
});
