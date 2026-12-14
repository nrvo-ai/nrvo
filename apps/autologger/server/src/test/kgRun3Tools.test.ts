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
  turnsOf,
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

describe('transcript.find whole words, regex syntax, lines across a show (#426)', () => {
  it('matches whole words, refuses regex syntax in plain text and lists lines per session', async () => {
    const { owner, team, show, session } = await studio();
    const second = await call(owner, 'sessions.create', { showId: show.id, title: 'Two' });
    await seed(session.id, [
      [0, 5, 'Dana', 'Liberty for all, said Bert'],
      [5, 9, 'Tom', "Bert's back. AI is here"],
    ]);
    await seed(second.id, [[0, 5, 'Dana', 'Bert again, and the ratio']]);
    const agent = asAgent(owner);
    const find = (input: object) => call(agent, 'transcript.find', input as never);

    expect(await find({ sessionId: session.id, pattern: 'bert', countOnly: true })).toMatchObject({
      total: 2,
    });
    const whole = await find({ sessionId: session.id, patterns: ['ber', 'ai'], wholeWord: true });
    expect(whole).toMatchObject({ total: 1, lines: [{ matches: ['AI'], patternIndexes: [1] }] });
    // Literal text: regex characters in it are not special.
    expect(
      await find({ sessionId: session.id, pattern: "Bert's", wholeWord: true, countOnly: true }),
    ).toMatchObject({ total: 1 });
    expect(
      await find({ sessionId: session.id, pattern: 'b.rt', regex: true, wholeWord: true }),
    ).toMatchObject({ total: 2 });
    await failsWith(find({ sessionId: session.id, pattern: '\\mAI\\M' }), 'bad_request');
    await failsWith(find({ sessionId: session.id, pattern: '(?:Bert)' }), 'bad_request');
    // A literal | is fine in plain text.
    expect(await find({ sessionId: session.id, pattern: 'A | B', countOnly: true })).toMatchObject({
      total: 0,
    });

    const across = await find({ teamId: team.id, pattern: 'bert', wholeWord: true, limit: 2 });
    expect(across).toMatchObject({ total: 3, sessionsTotal: 2, returned: 2 });
    if (!('sessions' in across) || !across.sessions || 'counts' in across)
      throw new Error('expected sessions');
    expect(across.sessions.map((s) => [s.sessionId, s.total, s.lines.length])).toEqual([
      [session.id, 2, 2],
      [second.id, 1, 0],
    ]);
    expect(across.sessions[0]!.lines[1]).toMatchObject({ startSec: 5, matches: ['Bert'] });
    await failsWith(find({ showId: show.id, pattern: 'x', limit: 201 }), 'bad_request');
    await failsWith(find({ teamId: team.id, pattern: 'x', context: 1 }), 'bad_request');
    // Outsiders get not_found, for a show or a team.
    const stranger = asAgent(await makeUser('stranger@example.com'));
    for (const scope of [{ teamId: team.id }, { showId: show.id }])
      await failsWith(
        call(stranger, 'transcript.find', { ...scope, pattern: 'bert' } as never),
        'not_found',
      );
  });
});

describe('wiki_lint unheard links (#427)', () => {
  it('flags a link whose name is not heard in the cited range', async () => {
    const { owner, show, session } = await studio();
    // Another team's session, whose transcript must never be read for this wiki.
    const other = await studio();
    await seed(other.session.id, [[0, 30, 'X', 'Nothing about sponsors']]);
    await seed(session.id, [
      [0, 30, 'Dana', 'This episode is brought to you by Helix sleep'],
      [200, 230, 'Dana', 'Quince has the best linen'],
    ]);
    const agent = asAgent(owner);
    for (const title of ['Quince', 'Helix'])
      await call(agent, 'wiki.upsert', {
        showId: show.id,
        kind: 'person',
        title,
        bodyMd: 'Sponsor.',
      });
    const recap = await call(agent, 'wiki.upsert', {
      showId: show.id,
      kind: 'session',
      sessionId: session.id,
      title: 'Ep 1',
      bodyMd: [
        '- A read for [[Quince]] [00:00:00](@0-30)',
        '- [[Quince]] linen [00:03:20](@200-230)',
        '- Helix again [[Helix]] [00:00:00](@0-30)',
        `- Elsewhere [[Quince]] [00:00:00](@${other.session.id}:0-30)`,
      ].join('\n'),
    });
    const lint = await call(agent, 'wiki.lint', { showId: show.id });
    expect(lint.counts.unheardLinks).toBe(1);
    expect(lint.unheardLinks).toEqual([
      expect.objectContaining({
        pageId: recap.id,
        items: [
          expect.objectContaining({
            startSec: 0,
            endSec: 30,
            links: ['Quince'],
            markdown: '- A read for [[Quince]] [00:00:00](@0-30)',
          }),
        ],
      }),
    ]);
    // Moving the link to the citation it belongs to clears it.
    await call(agent, 'wiki.patch', {
      pageId: recap.id,
      edits: [{ find: '- A read for [[Quince]]', replace: '- A read for Helix' }],
    });
    expect((await call(agent, 'wiki.lint', { showId: show.id })).counts.unheardLinks).toBe(0);
  });
});

describe('wiki_patch outside links and raw lines from wiki_list (#428)', () => {
  it('leaves names inside links alone and lists raw lines holding a text', async () => {
    const { owner, show } = await studio();
    const agent = asAgent(owner);
    const page = await call(agent, 'wiki.upsert', {
      showId: show.id,
      kind: 'person',
      title: 'Ari',
      bodyMd:
        "Ari Shaffir hosts [[You Be Trippin' w/ Ari Shaffir]]. [[Ari Shaffir]] again.\n\nAri Shaffir [Ari Shaffir at 1:00](@x:60-70) said so.",
    });
    await call(agent, 'wiki.patch', {
      pageId: page.id,
      edits: [{ find: 'Ari Shaffir', replace: '[[Ari Shaffir]]', all: true }],
    });
    expect((await call(agent, 'wiki.get', { pageId: page.id })).bodyMd).toBe(
      "[[Ari Shaffir]] hosts [[You Be Trippin' w/ Ari Shaffir]]. [[Ari Shaffir]] again.\n\n[[Ari Shaffir]] [Ari Shaffir at 1:00](@x:60-70) said so.",
    );
    await failsWith(
      call(agent, 'wiki.patch', {
        pageId: page.id,
        edits: [{ find: 'Trippin', replace: 'Tripping', all: true }],
      }),
      'bad_request',
    );
    // As read, the second line says "Ari Shaffir Ari Shaffir at 1:00 said so".
    const found = await call(agent, 'wiki.list', { showId: show.id, find: 'shaffir at 1:00 said' });
    expect(found.total).toBe(1);
    expect(found.pages[0]!.lines).toEqual([
      { line: 3, markdown: '[[Ari Shaffir]] [Ari Shaffir at 1:00](@x:60-70) said so.' },
    ]);
    expect((await call(agent, 'wiki.list', { showId: show.id, find: 'nowhere' })).total).toBe(0);
    await failsWith(call(agent, 'wiki.list', { showId: show.id, find: '--' }), 'bad_request');
    await failsWith(
      call(asAgent(await makeUser('stranger@example.com')), 'wiki.list', {
        showId: show.id,
        find: 'shaffir',
      }),
      'not_found',
    );
  });
});

describe('double-bracket citations and a second recap (#429)', () => {
  it('reports [[…]](@…) on save and in lint, and refuses a second recap of a session', async () => {
    const { owner, show, session } = await studio();
    const agent = asAgent(owner);
    const recap = await call(agent, 'wiki.upsert', {
      showId: show.id,
      kind: 'session',
      sessionId: session.id,
      title: 'Ep 1',
      bodyMd: `Opening [[00:00:11]](@${session.id}:11-20).`,
    });
    expect(recap).toMatchObject({
      citationCount: 0,
      brokenCitations: [`[[00:00:11]](@${session.id}:11-20)`],
    });
    const lint = await call(agent, 'wiki.lint', { showId: show.id });
    expect(lint.strayBrackets[0]!.excerpts[0]).toContain('single brackets');
    await expect(
      call(agent, 'wiki.upsert', {
        showId: show.id,
        kind: 'session',
        sessionId: session.id,
        title: 'Another recap',
        bodyMd: 'x',
      }),
    ).rejects.toMatchObject({ code: 'conflict', message: expect.stringContaining(recap.id) });
    // Updating or renaming the recap itself is fine.
    await call(agent, 'wiki.upsert', {
      showId: show.id,
      pageId: recap.id,
      kind: 'session',
      sessionId: session.id,
      title: 'Ep 1: renamed',
      bodyMd: 'y',
    });
  });
});

describe('small gaps (#430)', () => {
  it('renames by time, filters changes by item with text diffs, skips metadata in summaries and lists case near-misses', async () => {
    const { owner, show, session } = await studio();
    await seed(session.id, [
      [7.76, 9, 'Speaker 1', 'Hello there'],
      [46.96, 50, 'Speaker 1', 'no CD and No CD'],
    ]);
    const agent = asAgent(owner);
    // A time range takes the words whose middle is in it: all of the first turn, none of the second.
    await call(agent, 'transcript.edit', {
      sessionId: session.id,
      edits: [{ speakerLabel: 'Speaker 1', fromSec: 7.7, toSec: 47, speaker: 'Dana' }],
    });
    expect((await turnsOf(session.id)).map((t) => t.speaker)).toEqual(['Dana', 'Speaker 1']);

    const res = await call(agent, 'transcript.edit', {
      sessionId: session.id,
      edits: [{ at: '@47.0', find: 'and', replace: 'or' }],
      compact: false,
    });
    const editId = 'edits' in res && Array.isArray(res.edits) ? res.edits[0]!.id : '';
    const log = await call(agent, 'changes.list', { sessionId: session.id, entityId: editId });
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ text: { before: 'and', after: 'or' } });
    expect(log[0]!.speaker).toBeUndefined();

    const dry = await call(agent, 'transcript.replace', {
      sessionId: session.id,
      rules: [{ find: 'No CD', replace: 'NOCD', caseSensitive: true }],
      dryRun: true,
    });
    expect(dry).toMatchObject({
      changed: 1,
      caseNearMisses: [{ find: 'No CD', count: 1, samples: [{ ref: '@47.0' }] }],
    });

    await call(agent, 'wiki.upsert', {
      showId: show.id,
      kind: 'person',
      title: 'Dana',
      bodyMd: '**Show:** Ours · **Host:** Dana\n\nDana hosts the show.',
    });
    const list = await call(agent, 'wiki.list', { showId: show.id, include: 'summary' });
    expect(list.pages[0]!.summary).toBe('Dana hosts the show.');
  });
});

describe('run 4 follow-ups: near misses and unheard people', () => {
  it('lists only unhandled near misses, and counts a speaking person as heard', async () => {
    const { owner, show, session } = await studio();
    await seed(session.id, [
      [0, 10, 'Tom Segura', 'kill Tony and Kill Tony and KILL TONY'],
      [20, 30, 'Dana', 'Helix sleep read'],
    ]);
    const agent = asAgent(owner);
    const dry = await call(agent, 'transcript.replace', {
      sessionId: session.id,
      rules: [
        { find: 'kill Tony', replace: 'Kill Tony', caseSensitive: true },
        { find: 'KILL TONY', replace: 'Kill Tony', caseSensitive: true },
      ],
      dryRun: true,
    });
    expect(dry).not.toHaveProperty('caseNearMisses');

    for (const [kind, title] of [
      ['person', 'Tom Segura'],
      ['person', 'Quince Person'],
      ['bit', 'Sleep Bit'],
    ] as const)
      await call(agent, 'wiki.upsert', { showId: show.id, kind, title, bodyMd: 'x' });
    await call(agent, 'wiki.upsert', {
      showId: show.id,
      kind: 'session',
      sessionId: session.id,
      title: 'Ep 1',
      bodyMd: [
        '- [[Tom Segura]] opens [00:00:00](@0-10)',
        '- [[Quince Person]] and [[Sleep Bit]] [00:00:20](@20-30)',
      ].join('\n'),
    });
    const lint = await call(agent, 'wiki.lint', { showId: show.id });
    // Tom speaks (heard), the bit is not checked: only the unheard person is listed.
    expect(lint.counts.unheardLinks).toBe(1);
    expect(lint.unheardLinks[0]!.items[0]!.links).toEqual(['Quince Person']);
  });
});

describe('page searches relax within the page (run 4 layout test)', () => {
  it("returns the page's half matches even when another page matches every word", async () => {
    const { owner, show, session } = await studio();
    const agent = asAgent(owner);
    await call(agent, 'wiki.upsert', {
      showId: show.id,
      kind: 'bit',
      title: 'Drug Show',
      bodyMd: `Tom Segura pitches a show with Dr. Drew [a](@${session.id}:10-20).`,
    });
    await call(agent, 'wiki.upsert', {
      showId: show.id,
      kind: 'topic',
      title: 'Other',
      bodyMd: `The drug show idea with Drew, every word [b](@${session.id}:30-40).`,
    });
    const r = await call(agent, 'moments.search', {
      showId: show.id,
      query: 'drew drug show idea',
      pages: ['Drug Show'],
      compact: false,
    });
    expect(r).toMatchObject({ relaxedQuery: true });
    expect(r.moments.map((m) => m.startSec)).toEqual([10]);
  });
});
