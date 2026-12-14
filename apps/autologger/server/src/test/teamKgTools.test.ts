// Tool fixes from the team knowledge-graph test (#407–#415).

import { newId } from '@nrvo/kernel-pg';
import { inWebAddress } from '@nrvo/transcripts';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { db, schema } from '../db/client.ts';
import { createApp } from '../http/app.ts';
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

async function seed(sessionId: string, segs: [number, number, string, string][]) {
  await seedSegments(
    segs.map(([startSec, endSec, speaker, text]) => ({
      id: newId('seg'),
      sessionId,
      startSec,
      endSec,
      speaker,
      text,
      words: [],
    })),
  );
}

describe('MCP input checks (#408)', () => {
  it('rejects fields a tool does not take, and events_list filters by time', async () => {
    const { owner, session } = await studio();
    const agent = asAgent(owner);
    await call(owner, 'events.createMany', {
      sessionId: session.id,
      events: [
        { category: 'Note', message: 'early', atSec: 5 },
        { category: 'Note', message: 'late', atSec: 50 },
      ],
    });
    await expect(
      call(agent, 'events.list', { sessionId: session.id, from: 1 } as never),
    ).rejects.toThrow(/events_list has no field from; it takes sessionId, fromSec, toSec/);
    // The web app's RPC stays lenient.
    expect(
      await call(owner, 'events.list', { sessionId: session.id, from: 1 } as never),
    ).toHaveLength(2);
    const ranged = await call(agent, 'events.list', {
      sessionId: session.id,
      fromSec: 10,
      toSec: 60,
      compact: true,
    });
    expect(ranged.map((e) => e.message)).toEqual(['late']);
  });
});

describe('search teamId (#409)', () => {
  it('searches only the team asked for', async () => {
    const a = await studio();
    const b = await studio();
    for (const s of [a, b])
      await call(s.owner, 'events.create', {
        sessionId: s.session.id,
        category: 'Note',
        message: 'heckler',
      });
    const hits = await call(a.owner, 'search', { query: 'heckler', teamId: a.team.id });
    expect(hits.map((h) => h.sessionId)).toEqual([a.session.id]);
    await failsWith(call(a.owner, 'search', { query: 'heckler', teamId: b.team.id }), 'not_found');
  });
});

describe('transcript.text maxChars (#411)', () => {
  it('stops a page at maxChars and says where to read on', async () => {
    const { owner, session } = await studio();
    await seed(
      session.id,
      Array.from(
        { length: 40 },
        (_, i) =>
          [i * 10, i * 10 + 9, `S${i % 2}`, 'word '.repeat(40)] as [number, number, string, string],
      ),
    );
    const page = await call(owner, 'transcript.text', { sessionId: session.id, maxChars: 2000 });
    expect(page.chars).toBeLessThanOrEqual(2000);
    expect(page.nextFromSec).toBe(page.segments * 10);
    const rest = await call(owner, 'transcript.text', {
      sessionId: session.id,
      fromSec: page.nextFromSec!,
      maxChars: 100_000,
    });
    expect(page.segments + rest.segments).toBe(40);
    expect(rest.nextFromSec).toBeNull();
  });
});

describe('speaker ranges in one call (#412)', () => {
  it('relabels several stretches in one call and one undo group', async () => {
    const { owner, session } = await studio();
    await seed(session.id, [
      [0, 5, 'Speaker 1', 'a'],
      [5, 10, 'Speaker 1', 'b'],
      [10, 15, 'Speaker 1', 'c'],
      [15, 20, 'Speaker 2', 'd'],
    ]);
    await call(asAgent(owner), 'transcript.edit', {
      sessionId: session.id,
      edits: [
        { fromSec: 0, toSec: 10, speaker: 'Chris' },
        { speakerLabel: 'Speaker 1', fromSec: 10, toSec: 20, speaker: 'Yannis' },
      ],
    });
    const lines = await call(owner, 'transcript.get', { sessionId: session.id });
    expect(lines.map((l) => l.speaker)).toEqual(['Chris', 'Chris', 'Yannis', 'Speaker 2']);
    const groups = await call(owner, 'changes.list', { sessionId: session.id, grouped: true });
    expect(groups).toHaveLength(1);
    await call(owner, 'changes.revertGroup', { groupId: groups[0]!.groupId! });
    expect(
      (await call(owner, 'transcript.get', { sessionId: session.id })).map((l) => l.speaker),
    ).toEqual(['Speaker 1', 'Speaker 1', 'Speaker 1', 'Speaker 2']);
  });
});

describe('transcript.find speakers and transcript.replace counts (#415)', () => {
  it('filters by speaker, counts only real changes and keeps web addresses lower case', async () => {
    const { owner, session } = await studio();
    await seed(session.id, [
      [0, 5, 'Speaker 3', 'Go to satva.com/ymh for Satva.'],
      [5, 10, 'Tom', 'Shark Tank is on.'],
      [10, 15, 'Speaker 3', 'shark tank again.'],
    ]);
    const found = await call(owner, 'transcript.find', {
      sessionId: session.id,
      speakers: ['Speaker 3'],
      idsOnly: true,
    });
    expect(found.total).toBe(2);
    const run = await call(owner, 'transcript.replace', {
      sessionId: session.id,
      rules: [
        { find: 'satva', replace: 'Saatva' },
        { find: 'shark tank', replace: 'Shark Tank' },
      ],
    });
    expect(run.rules.map((r) => r.count)).toEqual([2, 1]);
    const text = (await call(owner, 'transcript.get', { sessionId: session.id })).map(
      (l) => l.text,
    );
    expect(text[0]).toBe('Go to saatva.com/ymh for Saatva.');
  });
});

describe('wiki: hub kind, lint, cross-show links, episode refs, labels (#407, #413, #414, #415)', () => {
  it('allows one hub per show wiki and never in the team wiki', async () => {
    const { owner, team, show } = await studio();
    await call(owner, 'wiki.upsert', {
      showId: show.id,
      kind: 'hub',
      title: 'Late Night Talk',
      bodyMd: 'Hub.',
    });
    await failsWith(
      call(owner, 'wiki.upsert', { showId: show.id, kind: 'hub', title: 'Other hub', bodyMd: 'x' }),
      'conflict',
    );
    await failsWith(
      call(owner, 'wiki.upsert', { teamId: team.id, kind: 'hub', title: 'Team hub', bodyMd: 'x' }),
      'bad_request',
    );
    expect((await call(owner, 'wiki.lint', { showId: show.id })).orphans).toEqual([]);
  });

  it('lint reports stray brackets and links that tag the wrong citations', async () => {
    const { owner, show, session } = await studio();
    const s = session.id;
    await call(owner, 'wiki.upsert', {
      showId: show.id,
      kind: 'person',
      title: 'Dana',
      bodyMd: 'Host.',
    });
    await call(owner, 'wiki.upsert', {
      showId: show.id,
      kind: 'bit',
      title: 'Pig Talk',
      bodyMd: 'Bit.',
    });
    await call(owner, 'wiki.upsert', {
      showId: show.id,
      kind: 'topic',
      title: 'Episodes',
      bodyMd: [
        `See [[Tom and [[Dana]]'s Divorce]].`,
        '',
        `- [[Dana]] tells the airport story [a](@${s}:10-20); later the moose [b](@${s}:900-920)`,
        '',
        '| Episode | Segments | Moment |',
        '| --- | --- | --- |',
        `| One | [[Pig Talk]] | [c](@${s}:30-40) |`,
      ].join('\n'),
    });
    const lint = await call(owner, 'wiki.lint', { showId: show.id });
    // One excerpt per bracket that forms no link: the outer `[[` and `]]`.
    expect(lint.strayBrackets).toMatchObject([
      { title: 'Episodes', excerpts: [expect.stringContaining('[[Tom and'), expect.anything()] },
    ]);
    expect(lint.tagWarnings[0]!.blocks.map((b) => [b.reason, b.links])).toEqual([
      ['story_spread', ['Dana']],
      ['row_columns', ['Pig Talk']],
    ]);
    expect(lint.counts).toMatchObject({ strayBrackets: 2, tagWarnings: 2 });
  });

  it('links across shows of a team and cites a session by show code and episode', async () => {
    const { owner, team, show } = await studio();
    await call(owner, 'shows.update', { showId: show.id, code: 'LNT' });
    const other = await call(owner, 'shows.create', {
      teamId: team.id,
      name: 'History Hour',
      code: 'HH',
    });
    const ep = await call(owner, 'sessions.create', { showId: other.id, episode: '28' });
    await call(owner, 'wiki.upsert', {
      showId: other.id,
      kind: 'hub',
      title: 'History Hour',
      bodyMd: 'Hub.',
    });
    // A show page links another show's hub; a team page cites its session by code and episode.
    const page = await call(asAgent(owner), 'wiki.upsert', {
      showId: show.id,
      kind: 'topic',
      title: 'Crossovers',
      bodyMd: 'Also on [[History Hour]].',
      compact: true,
    });
    expect(page.unresolvedLinks).toEqual([]);
    const teamPage = await call(asAgent(owner), 'wiki.upsert', {
      teamId: team.id,
      kind: 'topic',
      title: 'Rumspringa',
      bodyMd: 'Told on [[History Hour]] [Rumspringa](@HH-28:10-20).',
    });
    expect(teamPage).toMatchObject({ unresolvedLinks: [], badCitations: [] });
    expect((await call(owner, 'wiki.get', { pageId: teamPage.id })).bodyMd).toBe(
      `Told on [[History Hour]] [Rumspringa](@${ep.id}:10-20).`,
    );
    expect((await call(owner, 'wiki.get', { showId: show.id, title: 'History Hour' })).showId).toBe(
      other.id,
    );
  });

  it('wiki_patch relabels a timecode after an episode number', async () => {
    const { owner, show, session } = await studio();
    const page = await call(owner, 'wiki.upsert', {
      showId: show.id,
      kind: 'topic',
      title: 'Labels',
      bodyMd: `Line [17 51:40](@${session.id}:3100-3110).`,
    });
    const saved = await call(owner, 'wiki.get', { pageId: page.id });
    expect(saved.bodyMd).toBe(`Line [17 51:40](@${session.id}:3100-3110).`);
    const patched = await call(asAgent(owner), 'wiki.patch', {
      pageId: page.id,
      edits: [{ find: '3100-3110', replace: '3200-3210' }],
    });
    expect(patched.relabeledCitations).toEqual([
      expect.objectContaining({ label: '17 53:20', sentLabel: '17 51:40' }),
    ]);
  });
});

describe('moments.search pages / minDurationSec and wiki.list body cap (#410)', () => {
  it("lists a page's wide citations, and pages bodies by size", async () => {
    const { owner, show, session } = await studio();
    const s = session.id;
    await call(owner, 'wiki.upsert', {
      showId: show.id,
      kind: 'bit',
      title: 'Pig Talk',
      bodyMd: `- Wide [a](@${s}:0-400)\n- Tight [b](@${s}:500-520)`,
    });
    const wide = await call(owner, 'moments.search', {
      showId: show.id,
      pages: ['Pig Talk'],
      minDurationSec: 180,
      compact: true,
    });
    expect(wide.moments.map((m) => [m.startSec, m.endSec])).toEqual([[0, 400]]);
    for (const i of [1, 2, 3])
      await call(owner, 'wiki.upsert', {
        showId: show.id,
        kind: 'topic',
        title: `Long ${i}`,
        bodyMd: 'x'.repeat(30_000),
      });
    const first = await call(owner, 'wiki.list', {
      showId: show.id,
      kind: 'topic',
      include: 'body',
    });
    expect(first.pages).toHaveLength(1);
    expect(first.nextOffset).toBe(1);
  });
});

describe('review fixes for #416', () => {
  it('exports the whole transcript past the page size, and never splits same-start segments', async () => {
    const { owner, session } = await studio();
    await seed(
      session.id,
      Array.from(
        { length: 300 },
        (_, i) =>
          [
            Math.floor(i / 2) * 10,
            Math.floor(i / 2) * 10 + 9,
            'S',
            `line ${i} ${'word '.repeat(40)}`,
          ] as [number, number, string, string],
      ),
    );
    const { token } = await call(owner, 'tokens.createPat', { name: 'export' });
    const res = await createApp().request(`/api/sessions/${session.id}/export/transcript.txt`, {
      headers: { authorization: `Bearer ${token}` },
    });
    const text = await res.text();
    expect(text.length).toBeGreaterThan(40_000);
    expect(text.split('\n')).toHaveLength(300);
    // Pages stop between start times, never inside a pair that shares one.
    let fromSec: number | undefined;
    let seen = 0;
    for (let guard = 0; guard < 100; guard++) {
      const page = await call(owner, 'transcript.text', {
        sessionId: session.id,
        fromSec,
        maxChars: 5000,
      });
      seen += page.segments;
      if (page.nextFromSec === null) break;
      expect(page.segments % 2).toBe(0);
      fromSec = page.nextFromSec;
    }
    expect(seen).toBe(300);
  });

  it('updates a hub by alias without conflicting with itself; the database allows one hub', async () => {
    const { owner, show } = await studio();
    await call(owner, 'wiki.upsert', {
      showId: show.id,
      kind: 'hub',
      title: 'Late Night Talk',
      aliases: ['LNT'],
      bodyMd: 'v1',
    });
    await call(owner, 'wiki.upsert', { showId: show.id, kind: 'hub', title: 'lnt', bodyMd: 'v2' });
    const list = await call(owner, 'wiki.list', { showId: show.id, kind: 'hub' });
    expect(list.pages).toHaveLength(1);
  });

  it('backlinks and lint see cross-show links; members never resolve shows they cannot read', async () => {
    const { owner, team, show } = await studio();
    const other = await call(owner, 'shows.create', { teamId: team.id, name: 'Morning Pod' });
    const hub = await call(owner, 'wiki.upsert', {
      showId: other.id,
      kind: 'hub',
      title: 'Morning Pod',
      bodyMd: 'Hub.',
    });
    await call(owner, 'wiki.upsert', {
      showId: show.id,
      kind: 'topic',
      title: 'Crossovers',
      bodyMd: 'See [[Morning Pod]].',
    });
    expect(
      (await call(owner, 'wiki.get', { pageId: hub.id })).backlinks.map((b) => b.title),
    ).toEqual(['Crossovers']);
    // A member with a grant on the first show only.
    const member = await makeUser(`m-${newId('x')}@example.com`);
    await db
      .insert(schema.teamMembers)
      .values({ teamId: team.id, userId: member.user.id, role: 'member' });
    await db
      .insert(schema.showGrants)
      .values({ showId: show.id, userId: member.user.id, canWrite: true });
    await failsWith(
      call(member, 'wiki.get', { showId: show.id, title: 'Morning Pod' }),
      'not_found',
    );
    const saved = await call(asAgent(member), 'wiki.upsert', {
      showId: show.id,
      kind: 'topic',
      title: 'Member page',
      bodyMd: 'See [[Morning Pod]].',
      compact: true,
    });
    expect(saved.unresolvedLinks).toEqual(['Morning Pod']);
  });

  it('treats only real web addresses as web addresses', () => {
    const at = (t: string, w: string) => inWebAddress(t, t.indexOf(w));
    expect(at('go to satva.com/ymh now', 'satva')).toBe(true);
    expect(at('www.satva.com', 'satva')).toBe(true);
    expect(at('follow @satva', 'satva')).toBe(true);
    expect(at('and/or satva', 'satva')).toBe(false);
    expect(at('AC/DC', 'DC')).toBe(false);
    expect(at('well...satva', 'satva')).toBe(false);
  });
});
