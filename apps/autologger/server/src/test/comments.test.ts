import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { db, schema } from '../db/client.ts';
import { env } from '../env.ts';
import { asAgent, call, failsWith, makeUser, resetDb, setupDb, studio } from './harness.ts';

// No network: yt-dlp is a shell script printing canned comment JSON.
vi.mock('../env.ts', async (orig) => {
  const mod = await orig<typeof import('../env.ts')>();
  return { ...mod, env: { ...mod.env, youtubeEnabled: true } };
});
const { claimJob, completeJob } = await import('@nrvo/kernel-pg');
const { handlers } = await import('../worker/handlers.ts');
const { PermanentError } = await import('@nrvo/kernel-pg');

let jsonFile = '';
/** While this file exists, the fake yt-dlp fails like an age-restricted video. */
let blockFile = '';
/** What the fake yt-dlp answers for the video's comment count (empty: YouTube didn't say). */
let countFile = '';
const fakeComments = (comments: unknown[], duration = 3600) =>
  writeFile(jsonFile, JSON.stringify({ duration, comments }));
const c = (id: string, text: string, likes = 0, extra: Record<string, unknown> = {}) => ({
  id,
  parent: 'root',
  text,
  like_count: likes,
  author: `@${id}`,
  author_id: `UC${id}`,
  author_is_uploader: false,
  ...extra,
});

beforeAll(async () => {
  await setupDb();
  const dir = await mkdtemp(join(tmpdir(), 'fake-yt-dlp-'));
  jsonFile = join(dir, 'comments.json');
  blockFile = join(dir, 'blocked');
  countFile = join(dir, 'count');
  await writeFile(countFile, '');
  const script = join(dir, 'yt-dlp');
  await writeFile(
    script,
    `#!/bin/sh\nif [ -e '${blockFile}' ]; then echo 'ERROR: [youtube] x: Sign in to confirm your age.' >&2; exit 1; fi\ncase "$*" in *comment_count*) cat '${countFile}';; *) cat '${jsonFile}';; esac\n`,
  );
  await chmod(script, 0o755);
  env.ytDlpPath = script;
});
beforeEach(resetDb);

async function youtubeSession() {
  const s = await studio();
  await db
    .update(schema.sessions)
    .set({ sourceKind: 'youtube', sourceUrl: 'https://youtu.be/aaaaaaaaaaa' })
    .where(eq(schema.sessions.id, s.session.id));
  return s;
}

async function runCommentJob(jobId: string) {
  const [row] = await db.select().from(schema.jobs).where(eq(schema.jobs.id, jobId));
  const note = await handlers.youtube_comments.run(row!);
  await completeJob(row!, note);
  return note;
}

describe('YouTube comments', () => {
  it('imports comments, lists them with anchors and hotspots, searches them, and refreshes', async () => {
    const { owner, show, session } = await youtubeSession();
    const agent = asAgent(owner);
    await fakeComments([
      c('c1', '12:34 when he falls off the chair 💀', 900, { is_pinned: true }),
      c('c1.r', 'the chair bit again', 40, { parent: 'c1' }),
      c('c2', '12:50 I can not breathe', 300),
      c('c3', 'bring back the fish segment', 120, { author: '@Host', author_is_uploader: true }),
      c('c4', '2:00:00 past the end', 5),
      c('c5', 'Chapters: 1:00 intro / 12:40 the chair / 20:00 ads / 30:00 outro', 500),
    ]);

    const [job] = await call(agent, 'media.importComments', { sessionId: session.id });
    expect(job).toMatchObject({
      kind: 'youtube_comments',
      sourceUrl: 'https://www.youtube.com/watch?v=aaaaaaaaaaa',
    });
    // A second call keeps the queued job.
    const [again] = await call(agent, 'media.importComments', { sessionIds: [session.id] });
    expect(again!.id).toBe(job!.id);
    expect(await runCommentJob(job!.id)).toMatch(/Stored 6 comments; 3 with timestamps/);

    const all = await call(agent, 'comments.list', { sessionId: session.id });
    expect(all.total).toBe(6);
    if (!('comments' in all)) throw new Error('expected comments');
    expect(all.comments.map((x) => x.id)).toEqual(['c1', 'c1.r', 'c2', 'c3', 'c4', 'c5']);
    expect(all.comments[0]).toMatchObject({
      pinned: true,
      anchors: [{ startSec: 754, endSec: null }],
    });
    expect(all.comments[1]!.parentId).toBe('c1');
    // Names only for the uploader; ids never.
    expect(all.comments.map((x) => x.uploaderName)).toEqual([
      null,
      null,
      null,
      '@Host',
      null,
      null,
    ]);
    expect(JSON.stringify(all)).not.toContain('UCc1');
    expect(all.comments[4]!.anchors).toEqual([]);

    const filtered = await call(agent, 'comments.list', {
      showId: show.id,
      timestamped: true,
      replies: false,
      fromSec: 750,
      toSec: 760,
    });
    if (!('comments' in filtered)) throw new Error('expected comments');
    expect(filtered.comments.map((x) => [x.id, x.sessionTitle])).toEqual([['c1', session.title]]);
    const channel = await call(agent, 'comments.list', {
      sessionId: session.id,
      fromChannel: true,
    });
    expect(channel.total).toBe(2);

    // The chapter list (c5, 4 timestamps, one at 12:40) is not a vote: the hotspot stays c1 + c2.
    const hot = await call(agent, 'comments.list', { sessionId: session.id, groupBy: 'hotspot' });
    if (!('hotspots' in hot)) throw new Error('expected hotspots');
    expect(hot.hotspots).toEqual([
      expect.objectContaining({
        startSec: 754,
        endSec: 770,
        comments: 2,
        likes: 1200,
        score: 1210,
      }),
    ]);

    // search: opt-in kind; id is YouTube's, atSec the first timestamp.
    const plain = await call(agent, 'search', { query: 'chair', showId: show.id, compact: true });
    expect(plain.hits).not.toContainEqual(expect.objectContaining({ kind: 'comment' }));
    const hits = await call(agent, 'search', {
      query: 'chair',
      kinds: ['comment'],
      compact: false,
    });
    expect(hits.map((h) => [h.id, h.atSec])).toEqual(
      expect.arrayContaining([
        ['c1', 754],
        ['c1.r', null],
      ]),
    );

    // A refetch replaces the snapshot.
    await fakeComments([c('n1', '5:00 new top comment', 10)]);
    const [refresh] = await call(agent, 'media.importComments', { sessionId: session.id });
    expect(refresh!.id).not.toBe(job!.id);
    await runCommentJob(refresh!.id);
    const after = await call(agent, 'comments.list', { sessionId: session.id });
    if (!('comments' in after)) throw new Error('expected comments');
    expect(after.comments.map((x) => [x.id, x.anchors])).toEqual([
      ['n1', [{ startSec: 300, endSec: null }]],
    ]);
  });

  it('refuses sessions not imported from YouTube and readers', async () => {
    const { owner, show, session } = await studio();
    await failsWith(call(owner, 'media.importComments', { sessionId: session.id }), 'bad_request');
    const outsider = await makeUser('outsider@example.com');
    await failsWith(call(outsider, 'comments.list', { showId: show.id }), 'not_found');
    expect((await db.select().from(schema.jobs)).length).toBe(0);
  });

  it('skips a refresh while the video comment count has not moved, unless forced', async () => {
    const { owner, session } = await youtubeSession();
    const refresh = async (force = false) => {
      const [job] = await call(owner, 'media.importComments', { sessionId: session.id, force });
      return runCommentJob(job!.id);
    };
    await writeFile(countFile, '1000\n');
    await fakeComments([c('a', '1:00 first', 1)]);
    expect(await refresh()).toMatch(/Stored 1 comment/);
    // 1004 is within max(5, 1%) of 1000: nothing is fetched.
    await writeFile(countFile, '1004\n');
    await fakeComments([c('b', '2:00 second', 1)]);
    expect(await refresh()).toMatch(/^Unchanged: 1004 comments on YouTube, 1 stored/);
    expect(await refresh(true)).toMatch(/Stored 1 comment/);
    const forced = await call(owner, 'comments.list', { sessionId: session.id });
    if (!('comments' in forced)) throw new Error('expected comments');
    expect(forced.comments.map((x) => x.id)).toEqual(['b']);
    // The forced fetch stored 1004 as the new baseline; 1100 has moved.
    await writeFile(countFile, '1100\n');
    await fakeComments([c('c', '3:00 third', 1)]);
    expect(await refresh()).toMatch(/Stored 1 comment/);
    await writeFile(countFile, '');
  });

  it('counts per session, carries episode and date show-wide, and cuts long texts', async () => {
    const { owner, show, session } = await youtubeSession();
    const other = await call(owner, 'sessions.create', {
      showId: show.id,
      episode: '42',
      episodeDate: '2026-01-02',
    });
    await db
      .update(schema.sessions)
      .set({ sourceKind: 'youtube', sourceUrl: 'https://youtu.be/bbbbbbbbbbb' })
      .where(eq(schema.sessions.id, other.id));
    await fakeComments([c('a1', 'the fish segment again', 3), c('a2', 'fish fish', 1)]);
    const [j1] = await call(owner, 'media.importComments', { sessionId: session.id });
    await runCommentJob(j1!.id);
    await fakeComments([c('b1', `bring back the fish ${'x'.repeat(1200)}`, 7)]);
    const [j2] = await call(owner, 'media.importComments', { sessionId: other.id });
    await runCommentJob(j2!.id);

    const counts = await call(owner, 'comments.list', {
      showId: show.id,
      query: 'fish',
      groupBy: 'session',
    });
    if (!('sessions' in counts)) throw new Error('expected sessions');
    expect(counts.total).toBe(2);
    expect(counts.sessions).toEqual([
      expect.objectContaining({ sessionId: session.id, comments: 2, likes: 4 }),
      expect.objectContaining({
        sessionId: other.id,
        episode: '42',
        episodeDate: '2026-01-02',
        comments: 1,
      }),
    ]);

    const listed = await call(owner, 'comments.list', { showId: show.id, query: 'bring' });
    if (!('comments' in listed)) throw new Error('expected comments');
    expect(listed.comments[0]).toMatchObject({
      episode: '42',
      episodeDate: '2026-01-02',
      truncated: true,
    });
    expect(listed.comments[0]!.text).toHaveLength(1000);
    const full = await call(owner, 'comments.list', { sessionId: other.id, fullText: true });
    if (!('comments' in full)) throw new Error('expected comments');
    expect(full.comments[0]!.text.length).toBeGreaterThan(1200);
    expect(full.comments[0]!.truncated).toBeUndefined();
  });

  it('keeps one queued comment fetch per session, also from an import with comments: true', async () => {
    const { owner, session } = await youtubeSession();
    const [a, b] = await Promise.all([
      call(owner, 'media.importComments', { sessionId: session.id }),
      call(owner, 'media.importComments', { sessionId: session.id }),
    ]);
    expect(a[0]!.id).toBe(b[0]!.id);
    const { enqueueCommentsJob } = await import('../media/jobs.ts');
    const again = await enqueueCommentsJob(db, {
      kind: 'youtube_comments',
      sessionId: session.id,
      actorId: owner.user.id,
      payload: { url: 'https://www.youtube.com/watch?v=aaaaaaaaaaa', maxComments: 10 },
    });
    expect(again).toMatchObject({ created: false, job: { id: a[0]!.id } });
    const all = await db.select().from(schema.jobs).where(eq(schema.jobs.kind, 'youtube_comments'));
    expect(all).toHaveLength(1);
  });

  it('fails a fetch YouTube refuses for good, without pointing at the import helper', async () => {
    const { owner, session } = await youtubeSession();
    const [job] = await call(owner, 'media.importComments', { sessionId: session.id });
    await writeFile(blockFile, '');
    try {
      const err = await runCommentJob(job!.id).catch((e: Error) => e);
      expect(err).toBeInstanceOf(PermanentError);
      expect((err as Error).message).toMatch(/requires a signed-in account/);
      expect((err as Error).message).not.toMatch(/import helper/);
    } finally {
      await rm(blockFile, { force: true });
    }
  });

  it('runs one comment fetch at a time for a signed-in team, several for a signed-out one', async () => {
    async function teamWithTwo() {
      const t = await youtubeSession();
      const second = await call(t.owner, 'sessions.create', { showId: t.show.id });
      await db
        .update(schema.sessions)
        .set({ sourceKind: 'youtube', sourceUrl: 'https://youtu.be/bbbbbbbbbbb' })
        .where(eq(schema.sessions.id, second.id));
      await call(t.owner, 'media.importComments', { sessionIds: [t.session.id, second.id] });
      return { ...t, second };
    }
    const signedIn = await teamWithTwo();
    await db
      .insert(schema.teamYoutubeCookies)
      .values({ teamId: signedIn.team.id, cookies: '# Netscape HTTP Cookie File\n' });
    const signedOut = await teamWithTwo();

    const claimed: string[] = [];
    for (let job = await claimJob(); job; job = await claimJob()) claimed.push(job.sessionId!);
    // The signed-in team's second fetch waits for its first; the other team runs both.
    expect(claimed).toEqual([signedIn.session.id, signedOut.session.id, signedOut.second.id]);
  });
});
