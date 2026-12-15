import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { CommentHotspot, YoutubeComment } from '@autologger/contract';
import { newId } from '@nrvo/kernel-pg';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { db, schema } from '../db/client.ts';
import { env } from '../env.ts';
import { buildWindows, textHash } from '../media/embeddings.ts';
import { call, failsWith, makeUser, resetDb, seedSegments, setupDb, studio } from './harness.ts';

// Embeddings on, against a fake OpenAI-compatible endpoint (no GPU, no network).
vi.mock('../env.ts', async (orig) => {
  const mod = await orig<typeof import('../env.ts')>();
  return { ...mod, embeddingsConfigured: true };
});
const { runEmbed, staleEmbeddedSessions } = await import('../worker/embed.ts');
const { EMBED_DIMS } = await import('../db/schema.ts');

/**
 * Bag of concepts: words of one concept land on the same dimension, so "sex worker" and
 * "hooker" mean the same thing here, as they would to a real model.
 */
const CONCEPTS: Record<string, string> = {
  hooker: 'hooker',
  prostitute: 'hooker',
  sex: 'hooker',
  worker: 'hooker',
  robbed: 'rob',
  ripped: 'rob',
  stole: 'rob',
  wallet: 'rob',
  taser: 'taser',
  stun: 'taser',
  shock: 'taser',
  league: 'league',
};
function fakeVector(input: string): number[] {
  const text = input.includes('\nQuery: ') ? input.split('\nQuery: ').at(-1)! : input;
  const v = new Array<number>(EMBED_DIMS).fill(0);
  const dim = (key: string) => {
    let h = 7;
    for (const ch of key) h = (h * 31 + ch.charCodeAt(0)) % (EMBED_DIMS - 1);
    return h;
  };
  // A concept weighs fully; any other word a little, on its own dimension.
  for (const w of text.toLowerCase().match(/[a-z]+/g) ?? [])
    v[dim(CONCEPTS[w] ?? `word:${w}`)]! += CONCEPTS[w] ? 1 : 0.3;
  v[EMBED_DIMS - 1] = 0.01; // never all zeros
  return v;
}

let server: Server;
/** Every text the fake endpoint was asked to embed. */
const embedded: string[] = [];
beforeAll(async () => {
  await setupDb();
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      const { input } = JSON.parse(body) as { input: string[] };
      embedded.push(...input);
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify({
          data: input.map((t, index) => ({ index, embedding: fakeVector(t) })),
        }),
      );
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  env.embed.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));
beforeEach(resetDb);

async function indexedSession() {
  const s = await studio();
  const line = (startSec: number, speaker: string, text: string) => ({
    sessionId: s.session.id,
    startSec,
    endSec: startSec + 8,
    speaker,
    text,
    words: [],
  });
  await seedSegments([
    line(10, 'Tom', 'Welcome back to the show, everybody.'),
    line(400, 'Sam', 'The same hooker came back and robbed me twice in one day.'),
    line(410, 'Sam', 'She took my wallet, man.'),
    line(800, 'Sam', 'I want a taser league, a pro league where you zap each other.'),
  ]);
  const comment = (id: string, text: string, likes: number) => ({
    id: newId('ycm'),
    sessionId: s.session.id,
    commentId: id,
    ordinal: likes,
    text,
    likeCount: likes,
  });
  await db
    .insert(schema.youtubeComments)
    .values([
      comment('c1', 'The prostitute who stole his wallet twice killed me', 50),
      comment('c2', 'Great episode, love these guys', 10),
    ]);
  const jobs = await call(s.owner, 'media.embed', { showId: s.show.id });
  expect(jobs).toHaveLength(1);
  const [job] = await db.select().from(schema.jobs).where(eq(schema.jobs.id, jobs[0]!.id));
  const note = await runEmbed(job!);
  return { ...s, note };
}

describe('search by meaning', () => {
  it('builds overlapping windows that never cut a line', () => {
    const seg = (startSec: number, speaker: string, text: string) => ({
      startSec,
      endSec: startSec + 10,
      speaker,
      text,
    });
    const windows = buildWindows(
      [seg(0, 'A', 'one'), seg(10, 'A', 'two'), seg(50, 'B', 'three'), seg(200, 'A', 'four')],
      'm',
    );
    expect(windows[0]).toMatchObject({ startSec: 0, endSec: 60, text: 'A: one two\nB: three' });
    // A long gap: the window starting at 30 s holds only "three"; the one at 120 s only "four".
    expect(windows.map((w) => w.text)).toEqual(['A: one two\nB: three', 'B: three', 'A: four']);
  });

  it('heads each window with its show, session and chapter, embedded and hashed but not stored', () => {
    const seg = (startSec: number, text: string) => ({
      startSec,
      endSec: startSec + 10,
      speaker: 'A',
      text,
    });
    const context = {
      show: 'Late Night',
      sessionTitle: 'Episode 12',
      date: '2026-11-01',
      topics: [
        { startSec: 0, endSec: null, title: 'Cold open', summary: 'Tom tells the airport story.' },
        { startSec: 100, endSec: 200, title: 'Mailbag', summary: 'x'.repeat(300) },
      ],
    };
    const [first, , last] = buildWindows(
      [seg(0, 'one'), seg(50, 'two'), seg(150, 'three')],
      'm',
      context,
    );
    expect(first!.text).toBe('A: one two');
    expect(first!.header).toBe(
      'Late Night — Episode 12 (2026-11-01)\nTopic: Cold open — Tom tells the airport story.',
    );
    expect(first!.input).toBe(`${first!.header}\n\n${first!.text}`);
    expect(first!.hash).toBe(textHash('m', first!.input));
    // A long summary is left out; the bare window hashes differently.
    expect(last!.header).toBe('Late Night — Episode 12 (2026-11-01)\nTopic: Mailbag');
    expect(buildWindows([seg(0, 'one')], 'm')[0]!.hash).not.toBe(
      buildWindows([seg(0, 'one')], 'm', context)[0]!.hash,
    );
  });

  it('re-embeds the windows a chapter edit changes, once edits are quiet', async () => {
    const { session, show } = await indexedSession();
    await db.update(schema.jobs).set({ status: 'done' });
    // The transcript was last edited an hour ago (past the quiet period), as embedded.
    const hourAgo = new Date(Date.now() - 3_600_000);
    await db.update(schema.transcriptTurns).set({ updatedAt: hourAgo });
    await db.update(schema.sessionEmbeddings).set({ transcriptAt: hourAgo });
    const windows = await db
      .select()
      .from(schema.transcriptWindows)
      .where(eq(schema.transcriptWindows.sessionId, session.id));
    expect(windows[0]!.text.startsWith('Tom: Welcome back')).toBe(true);
    expect(embedded).toContainEqual(expect.stringContaining(`${show.name} — ${session.title}`));
    expect(await staleEmbeddedSessions()).not.toContain(session.id);

    const [topic] = await db
      .insert(schema.topics)
      .values({
        id: newId('top'),
        sessionId: session.id,
        startSec: 790,
        durationSec: 60,
        title: 'Taser league',
        via: 'web',
      })
      .returning();
    // Just edited: wait for the quiet period.
    expect(await staleEmbeddedSessions()).not.toContain(session.id);
    await db
      .update(schema.topics)
      .set({ updatedAt: hourAgo })
      .where(eq(schema.topics.id, topic!.id));
    expect(await staleEmbeddedSessions()).toContain(session.id);

    // The sweep queues it at low priority; a user asking for it lifts the waiting job.
    const { enqueueEmbedJob } = await import('../media/jobs.ts');
    const job = (await enqueueEmbedJob(db, session.id, null, { sweep: true }))!;
    expect(job.payload).toEqual({ sweep: true });
    expect(await staleEmbeddedSessions()).not.toContain(session.id);
    expect(await enqueueEmbedJob(db, session.id, null)).toBeNull();
    const [lifted] = await db.select().from(schema.jobs).where(eq(schema.jobs.id, job.id));
    expect(lifted!.payload).toEqual({});

    embedded.length = 0;
    const note = await runEmbed(job);
    // Only the windows under the new chapter are sent again, with it in their header.
    const resent = Number(/\((\d+) embedded\)/.exec(note)![1]);
    expect(resent).toBeGreaterThan(0);
    expect(resent).toBeLessThan(windows.length);
    expect(embedded.filter((t) => t.includes('Topic: Taser league'))).toHaveLength(resent);
    await db.update(schema.jobs).set({ status: 'done' });
    expect(await staleEmbeddedSessions()).not.toContain(session.id);
    // A team speaker's new name is a header-context change too.
    const [sp] = await db
      .insert(schema.speakers)
      .values({ id: newId('spk'), teamId: show.teamId, name: 'Samuel' })
      .returning();
    await db
      .update(schema.transcriptTurns)
      .set({ speakerId: sp!.id })
      .where(eq(schema.transcriptTurns.speaker, 'Sam'));
    await runEmbed(job);
    await db.update(schema.jobs).set({ status: 'done' });
    expect(await staleEmbeddedSessions()).not.toContain(session.id);
    await db.update(schema.speakers).set({ name: 'Sammy' }).where(eq(schema.speakers.id, sp!.id));
    expect(await staleEmbeddedSessions()).toContain(session.id);
  });

  it('indexes a session, places a comment without a timestamp, and finds paraphrases', async () => {
    const { owner, show, session, note } = await indexedSession();
    expect(note).toMatch(/comments without a timestamp matched/);
    const [state] = await db
      .select()
      .from(schema.sessionEmbeddings)
      .where(eq(schema.sessionEmbeddings.sessionId, session.id));
    expect(state).toMatchObject({ comments: 2, matched: 1 });

    // The comment about the robbery lands on the robbery; praise matches nothing.
    const listed = (await call(owner, 'comments.list', { sessionId: session.id })) as {
      comments: YoutubeComment[];
    };
    const c1 = listed.comments.find((c) => c.id === 'c1')!;
    expect(c1.anchors).toEqual([
      expect.objectContaining({ startSec: 400, source: 'meaning', score: expect.any(Number) }),
    ]);
    expect(listed.comments.find((c) => c.id === 'c2')!.anchors).toEqual([]);
    const spots = (await call(owner, 'comments.list', {
      sessionId: session.id,
      groupBy: 'hotspot',
    })) as { hotspots: CommentHotspot[] };
    expect(spots.hotspots[0]).toMatchObject({ startSec: 400, byMeaning: 1 });
    // Written timestamps only: the matched comment is no hotspot, and not "timestamped".
    expect(
      (
        await call(owner, 'comments.list', {
          sessionId: session.id,
          groupBy: 'hotspot',
          meaning: false,
        })
      ).total,
    ).toBe(0);
    expect(
      (await call(owner, 'comments.list', { sessionId: session.id, timestamped: true })).total,
    ).toBe(0);

    await db.insert(schema.topics).values({
      id: newId('top'),
      sessionId: session.id,
      startSec: 790,
      durationSec: 30,
      title: 'Taser league',
      via: 'web',
    });
    // "sex worker" is never said; meaning finds the story, words alone find nothing.
    const query = 'the time he got ripped off by a sex worker';
    const found = await call(owner, 'moments.search', { showId: show.id, query });
    expect(found.byMeaning).toBe(true);
    expect(found.moments[0]).toMatchObject({ startSec: 400, matchedBy: 'meaning' });
    // Moments are scored on their own text too; their vectors are kept for the next search.
    await call(owner, 'moments.search', { showId: show.id, query: 'stun league' });
    expect((await db.select().from(schema.textVectors)).length).toBeGreaterThan(0);
    const words = await call(owner, 'moments.search', { showId: show.id, query, meaning: false });
    expect(words.byMeaning).toBeUndefined();
    expect(words.moments.some((m) => m.startSec === 400)).toBe(false);
    // Quoted phrases stay literal.
    const quoted = await call(owner, 'moments.search', { showId: show.id, query: '"sex worker"' });
    expect(quoted.total).toBe(0);
    // Excluded words still exclude.
    const minus = await call(owner, 'moments.search', {
      showId: show.id,
      query: 'sex worker -wallet -hooker',
    });
    expect(minus.moments.some((m) => m.startSec === 400)).toBe(false);
  });

  it('lists highlights per episode from comments placed by meaning', async () => {
    const { owner, session, show } = await indexedSession();
    const res = await call(owner, 'moments.highlights', { showId: show.id, minComments: 1 });
    expect(res.sessions).toHaveLength(1);
    const [h] = res.sessions[0]!.highlights;
    expect(h).toMatchObject({
      signals: ['comments'],
      comments: 1,
      byMeaning: 1,
      startSec: 400,
      topComments: [expect.objectContaining({ byMeaning: true })],
    });
    expect(h!.transcript).toMatch(/^Sam: The same hooker/);
    // Complaints, ad reads and the opening minute are no highlights.
    const sponsor = (startSec: number, text: string) => ({
      id: newId('seg'),
      sessionId: session.id,
      startSec,
      endSec: startSec + 8,
      speaker: 'Tom',
      text,
      words: [],
    });
    await seedSegments([
      sponsor(600, 'This episode is brought to you by Helix Sleep.'),
      sponsor(610, 'Go to helixsleep.com/ymh for 20 percent off.'),
    ]);
    const stamped = async (id: string, text: string, atSec: number) => {
      const rowId = newId('ycm');
      await db.insert(schema.youtubeComments).values({
        id: rowId,
        sessionId: session.id,
        commentId: id,
        ordinal: 0,
        text,
        likeCount: 5,
      });
      await db.insert(schema.youtubeCommentAnchors).values({
        id: newId('yca'),
        commentRowId: rowId,
        sessionId: session.id,
        startSec: atSec,
        endSec: null,
      });
    };
    await stamped('c3', '10:05 lol the mattress', 605);
    await stamped('c4', '0:20 clicked for the comments', 20);
    await stamped('c5', '13:20 this part was so boring, skip this segment, terrible', 800);
    const jobs = await call(owner, 'media.embed', { sessionId: session.id });
    const [job] = await db.select().from(schema.jobs).where(eq(schema.jobs.id, jobs[0]!.id));
    await runEmbed(job!);
    const reactionOf = async (id: string) =>
      (
        await db
          .select({ reaction: schema.youtubeComments.reaction })
          .from(schema.youtubeComments)
          .where(eq(schema.youtubeComments.commentId, id))
      )[0]?.reaction;
    const c5 = { reaction: await reactionOf('c5') };
    expect(c5?.reaction).toBe('complaint');
    const cleaned = await call(owner, 'moments.highlights', {
      sessionId: session.id,
      minComments: 1,
      wiki: false,
    });
    expect(cleaned.sessions[0]!.highlights.map((x) => x.startSec)).toEqual([400]);
    // Short timestamped comments are labelled too; a bare timestamp is "other".
    await stamped('c6', '0:30', 30);
    await runEmbed(job!);
    expect(await reactionOf('c6')).toBe('other');
    const complaints = (await call(owner, 'comments.list', {
      sessionId: session.id,
      reaction: 'complaint',
    })) as { comments: YoutubeComment[] };
    expect(complaints.comments.map((c) => [c.id, c.reaction])).toEqual([['c5', 'complaint']]);
    // Written timestamps only: nothing to show.
    const strict = await call(owner, 'moments.highlights', {
      sessionId: session.id,
      minComments: 1,
      meaning: false,
    });
    expect(strict.sessions[0]!.highlights).toEqual([]);
  });

  it('re-embeds only what changed, and needs write access to start', async () => {
    const { owner, session, show } = await indexedSession();
    const before = await db
      .select({ id: schema.transcriptWindows.id })
      .from(schema.transcriptWindows)
      .where(eq(schema.transcriptWindows.sessionId, session.id));
    await call(owner, 'transcript.edit', {
      sessionId: session.id,
      edits: [{ at: 800, text: 'I want a stun gun league.', force: true }],
    });
    const jobs = await call(owner, 'media.embed', { sessionId: session.id });
    const [job] = await db.select().from(schema.jobs).where(eq(schema.jobs.id, jobs[0]!.id));
    const note = await runEmbed(job!);
    expect(note).toMatch(/^\d+ windows \(1 embedded\), 0 comments embedded/);
    const after = await db
      .select({ id: schema.transcriptWindows.id })
      .from(schema.transcriptWindows)
      .where(eq(schema.transcriptWindows.sessionId, session.id));
    expect(after.length).toBe(before.length);
    const stranger = await makeUser('stranger@example.com');
    await failsWith(call(stranger, 'media.embed', { showId: show.id }), 'not_found');
  });
});
