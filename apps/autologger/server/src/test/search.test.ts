import { newId } from '@nrvo/kernel-pg';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  asAgent,
  call,
  failsWith,
  makeUser,
  resetDb,
  seedSegments,
  setupDb,
  studio,
} from './harness.ts';

beforeAll(setupDb);
beforeEach(resetDb);

describe('search', () => {
  it('tells same-titled sessions apart by their date', async () => {
    const { owner, show } = await studio();
    const a = await call(owner, 'sessions.create', {
      showId: show.id,
      title: 'Weekly roundup',
      episodeDate: '2026-11-01',
    });
    const b = await call(owner, 'sessions.create', {
      showId: show.id,
      title: 'Weekly roundup',
      episodeDate: '2026-11-08',
    });
    await call(owner, 'events.create', { sessionId: b.id, category: 'Note', message: 'banana' });

    const sessions = await call(owner, 'search', { query: 'roundup', kinds: ['session'] });
    expect(sessions.map((h) => [h.sessionId, h.sessionDate]).sort()).toEqual(
      [
        [a.id, '2026-11-01'],
        [b.id, '2026-11-08'],
      ].sort(),
    );

    const [moment] = await call(owner, 'search', { query: 'banana', kinds: ['event'] });
    expect(moment).toMatchObject({
      sessionId: b.id,
      sessionTitle: 'Weekly roundup',
      sessionDate: '2026-11-08',
    });
  });

  it('falls back to the creation time when there is no episode date, and is null for wiki pages', async () => {
    const { owner, show, session } = await studio();
    await call(owner, 'sessions.update', { sessionId: session.id, episodeDate: null });
    // The fixture session is titled "LNT <date>" (show code + date).
    await call(owner, 'wiki.upsert', {
      showId: show.id,
      kind: 'bit',
      title: 'Cold open',
      bodyMd: 'Every LNT starts here.',
    });

    const hits = await call(owner, 'search', { query: 'LNT', kinds: ['session', 'wiki'] });
    const sessionHit = hits.find((h) => h.kind === 'session');
    const wikiHit = hits.find((h) => h.kind === 'wiki');
    expect(sessionHit?.sessionDate).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    expect(
      Math.abs(Date.parse(sessionHit!.sessionDate!) - Date.parse(session.createdAt)),
    ).toBeLessThan(1000);
    expect(wikiHit?.sessionDate).toBeNull();
  });

  it('gives transcript lines and topics an end, not events', async () => {
    const { owner, show, session } = await studio();
    await seedSegments({
      id: newId('seg'),
      sessionId: session.id,
      startSec: 12.5,
      endSec: 17,
      text: 'the bombing story',
      words: [],
    });
    await call(owner, 'topics.create', {
      sessionId: session.id,
      startSec: 60,
      durationSec: 90,
      title: 'Bombing on stage',
    });
    await call(owner, 'topics.create', { sessionId: session.id, startSec: 300, title: 'Bombing' });
    await call(owner, 'events.create', {
      sessionId: session.id,
      category: 'Note',
      message: 'bombing',
    });

    const hits = await call(owner, 'search', { query: 'bombing', showId: show.id });
    const ends = hits.map((h) => `${h.kind} ${h.kind === 'event' ? '' : h.atSec} ${h.endSec}`);
    expect(ends.sort()).toEqual([
      'event  null',
      'topic 300 null',
      'topic 60 150',
      'transcript 12.5 17',
    ]);

    const outsider = await makeUser('outsider@example.com');
    await failsWith(call(outsider, 'search', { query: 'bombing', showId: show.id }), 'not_found');
  });

  it('returns more than 100 hits when asked, up to 500', async () => {
    const { owner, show, session } = await studio();
    await call(owner, 'events.createMany', {
      sessionId: session.id,
      events: Array.from({ length: 150 }, (_, i) => ({
        category: 'Note',
        message: `bombing ${i}`,
        atSec: i,
      })),
    });
    const hits = await call(owner, 'search', {
      query: 'bombing',
      showId: show.id,
      kinds: ['event'],
      limit: 500,
    });
    expect(hits).toHaveLength(150);
    expect(await call(owner, 'search', { query: 'bombing', kinds: ['event'] })).toHaveLength(30);
    await failsWith(call(owner, 'search', { query: 'bombing', limit: 501 }), 'bad_request');
  });

  it('pages through tied hits with offset, without repeats or gaps', async () => {
    const { owner, show, session } = await studio();
    // Identical messages rank the same, so only the tiebreaker keeps the pages apart.
    await call(owner, 'events.createMany', {
      sessionId: session.id,
      events: Array.from({ length: 25 }, (_, i) => ({
        category: 'Note',
        message: 'heckle',
        atSec: i,
      })),
    });
    const input = { query: 'heckle', showId: show.id, kinds: ['event' as const], limit: 10 };
    const pages = [
      await call(owner, 'search', input),
      await call(owner, 'search', { ...input, offset: 10 }),
      await call(owner, 'search', { ...input, offset: 20 }),
    ];
    expect(pages.map((p) => p.length)).toEqual([10, 10, 5]);
    const ids = pages.flat().map((h) => h.id);
    expect(new Set(ids).size).toBe(25);
    const all = await call(owner, 'search', { ...input, limit: 500 });
    expect(ids).toEqual(all.map((h) => h.id));
  });

  it('gives agents compact hits, each session once, paged by nextOffset', async () => {
    const { owner, team, show, session } = await studio();
    await call(owner, 'events.createMany', {
      sessionId: session.id,
      events: [
        { category: 'Note', message: 'heckle from the back', atSec: 5 },
        { category: 'Note', message: 'another heckle', atSec: 9 },
      ],
    });
    const agent = asAgent(owner);
    const input = { query: 'heckle', showId: show.id, kinds: ['event' as const], limit: 1 };
    const first = await call(agent, 'search', input);
    expect(first).toEqual({
      hits: [
        {
          kind: 'event',
          id: expect.any(String),
          sessionId: session.id,
          atSec: expect.any(Number),
          title: 'Note',
          snippet: expect.stringContaining('«heckle»'),
        },
      ],
      sessions: {
        [session.id]: { title: session.title, date: expect.any(String), show: show.name },
      },
      nextOffset: 1,
    });
    const last = await call(agent, 'search', { ...input, offset: 1, compact: true });
    expect(last.hits).toHaveLength(1);
    expect(last.nextOffset).toBeNull();

    // A recap hit's session is listed too.
    await call(owner, 'wiki.upsert', {
      showId: show.id,
      kind: 'session',
      sessionId: session.id,
      title: 'Recap',
      bodyMd: 'The heckle.',
    });
    const recap = await call(agent, 'search', {
      ...input,
      kinds: ['wiki'],
      limit: 5,
      compact: true,
    });
    expect(recap.hits[0]).toMatchObject({ kind: 'wiki', sessionId: session.id, showId: show.id });
    expect(recap.sessions[session.id]).toMatchObject({ title: session.title, show: show.name });

    // A team wiki page names its team.
    await call(owner, 'wiki.upsert', {
      teamId: team.id,
      kind: 'bit',
      title: 'Heckles',
      bodyMd: 'Every heckle.',
    });
    const teamHits = await call(agent, 'search', {
      ...input,
      kinds: ['wiki'],
      limit: 5,
      compact: true,
    });
    expect(teamHits.hits).toContainEqual(
      expect.objectContaining({ title: 'Heckles', teamId: team.id, teamName: team.name }),
    );
  });

  it('stops a compact page at the size cap', async () => {
    const { owner, show, session } = await studio();
    const long = `bombing ${'word '.repeat(80)}`;
    await call(owner, 'events.createMany', {
      sessionId: session.id,
      events: Array.from({ length: 300 }, (_, i) => ({
        category: 'Note',
        message: long,
        atSec: i,
      })),
    });
    const page = await call(asAgent(owner), 'search', {
      query: 'bombing',
      showId: show.id,
      limit: 500,
      compact: true,
    });
    expect(page.hits.length).toBeLessThan(300);
    expect(
      JSON.stringify(page.hits).length + JSON.stringify(page.sessions).length,
    ).toBeLessThanOrEqual(24_000);
    expect(page.nextOffset).toBe(page.hits.length);
  });

  it('interleaves kinds by reciprocal rank fusion and pages without overlap', async () => {
    const { owner, session } = await studio();
    // Many events that say "llama" often: their ts_rank beats a transcript line saying it once.
    for (let i = 0; i < 6; i++)
      await call(owner, 'events.create', {
        sessionId: session.id,
        category: 'Note',
        message: `llama llama llama ${i}`,
      });
    await seedSegments({
      id: newId('seg'),
      sessionId: session.id,
      startSec: 5,
      endSec: 9,
      text: 'then a llama walked into the studio and everyone lost it over the whole thing',
      words: [],
    });
    const hits = await call(owner, 'search', { query: 'llama', kinds: ['event', 'transcript'] });
    // The line is its kind's best hit, so it comes with the best event, not after all six.
    expect(hits.findIndex((h) => h.kind === 'transcript')).toBeLessThan(2);
    expect(hits[0]!.rank).toBeGreaterThan(hits.at(-1)!.rank);
    const ids = hits.map((h) => h.id);
    const paged = [];
    for (let offset = 0; offset < ids.length; offset += 3)
      paged.push(
        ...(await call(owner, 'search', {
          query: 'llama',
          kinds: ['event', 'transcript'],
          limit: 3,
          offset,
        })),
      );
    expect(paged.map((h) => h.id)).toEqual(ids);
  });

  it('keeps lines and events on the first page when many session titles match', async () => {
    const { owner, show, session } = await studio();
    for (let i = 0; i < 35; i++)
      await call(owner, 'sessions.create', { showId: show.id, title: `Pelican hour ${i}` });
    await call(owner, 'events.create', {
      sessionId: session.id,
      category: 'Note',
      message: 'pelican',
    });
    await seedSegments({
      id: newId('seg'),
      sessionId: session.id,
      startSec: 1,
      endSec: 4,
      text: 'a pelican flew in',
      words: [],
    });
    const hits = await call(owner, 'search', {
      query: 'pelican',
      kinds: ['session', 'event', 'transcript'],
    });
    expect(hits).toHaveLength(30);
    expect(
      hits
        .slice(0, 3)
        .map((h) => h.kind)
        .sort(),
    ).toEqual(['event', 'session', 'transcript']);
  });
});
