import { normTitle, wikiLinkTargets } from '@autologger/contract';
import type { Actor } from '@nrvo/kernel-pg';
import { newId } from '@nrvo/kernel-pg';
import { backfillWikiLinks, wikiNames } from '@nrvo/knowledge';
import { asc, eq } from 'drizzle-orm';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { db, schema } from '../db/client.ts';
import {
  asAgent,
  call,
  failsWith,
  makeUser,
  resetDb,
  seedTranscript,
  setupDb,
  studio,
} from './harness.ts';

beforeAll(setupDb);
beforeEach(resetDb);

async function pageWithHistory() {
  const fx = await studio();
  const { owner, show } = fx;
  const page = await call(owner, 'wiki.upsert', {
    showId: show.id,
    kind: 'person',
    title: 'Dana',
    bodyMd: 'Host.',
  });
  await call(owner, 'wiki.upsert', {
    showId: show.id,
    kind: 'person',
    title: 'Dana',
    bodyMd: 'Host of the show.',
  });
  await call(owner, 'wiki.upsert', {
    showId: show.id,
    kind: 'bit',
    title: 'Cold open',
    bodyMd: 'With [[Dana]].',
  });
  return { ...fx, page };
}

describe('wiki delete keeps history', () => {
  it('hides a deleted page everywhere and undo brings it back with every revision', async () => {
    const { owner, show, page } = await pageWithHistory();
    await call(owner, 'wiki.delete', { pageId: page.id });

    expect((await call(owner, 'wiki.list', { showId: show.id })).pages.map((p) => p.title)).toEqual(
      ['Cold open'],
    );
    await failsWith(call(owner, 'wiki.get', { pageId: page.id }), 'not_found');
    await failsWith(call(owner, 'wiki.get', { showId: show.id, title: 'Dana' }), 'not_found');
    await failsWith(call(owner, 'wiki.revisions', { pageId: page.id }), 'not_found');
    expect(await call(owner, 'search', { query: 'host', kinds: ['wiki'] })).toEqual([]);

    const [del] = await call(owner, 'changes.list', { showId: show.id });
    expect(del).toMatchObject({ kind: 'delete', entityId: page.id });
    await call(owner, 'changes.revert', { changeId: del!.id });

    const restored = await call(owner, 'wiki.get', { pageId: page.id });
    expect(restored).toMatchObject({ title: 'Dana', bodyMd: 'Host of the show.', revision: 2 });
    expect(restored.backlinks.map((b) => b.title)).toEqual(['Cold open']);
    expect(
      (await call(owner, 'wiki.revisions', { pageId: page.id })).map((r) => r.revision),
    ).toEqual([2, 1]);
  });

  it('frees the title of a deleted page, and refuses to restore over a page that reused it', async () => {
    const { owner, show, page } = await pageWithHistory();
    await call(owner, 'wiki.delete', { pageId: page.id });
    const [del] = await call(owner, 'changes.list', { showId: show.id });

    const reused = await call(owner, 'wiki.upsert', {
      showId: show.id,
      kind: 'person',
      title: 'Dana',
      bodyMd: 'Someone new.',
    });
    expect(reused.id).not.toBe(page.id);
    expect(reused.revision).toBe(1);

    await failsWith(call(owner, 'changes.revert', { changeId: del!.id }), 'conflict');
    // The failed undo changed nothing.
    expect((await call(owner, 'wiki.get', { showId: show.id, title: 'Dana' })).id).toBe(reused.id);
  });

  it('undoing an agent-created page hides it, and redo brings it back with its revision', async () => {
    const { owner, show } = await studio();
    const agent = asAgent(owner, 'Claude Code');
    const page = await call(agent, 'wiki.upsert', {
      showId: show.id,
      kind: 'topic',
      title: 'Recap',
      bodyMd: 'Draft.',
    });
    const [created] = await call(owner, 'changes.list', { showId: show.id, via: 'mcp' });

    const undo = await call(owner, 'changes.revert', { changeId: created!.id });
    await failsWith(call(owner, 'wiki.get', { pageId: page.id }), 'not_found');

    await call(owner, 'changes.revert', { changeId: undo.id });
    expect((await call(owner, 'wiki.get', { pageId: page.id })).bodyMd).toBe('Draft.');
    expect(await call(owner, 'wiki.revisions', { pageId: page.id })).toHaveLength(1);
  });
});

describe('wiki lint and bulk read', () => {
  it('lints links the way the wiki renders them', async () => {
    const { owner, team, show, session } = await pageWithHistory();
    await call(owner, 'wiki.upsert', {
      showId: show.id,
      kind: 'person',
      title: 'Mark Manson',
      aliases: ['Mark'],
      bodyMd: 'Guest.',
    });
    await call(owner, 'wiki.upsert', {
      showId: show.id,
      kind: 'topic',
      title: 'Guide',
      bodyMd: [
        '# Guide',
        '',
        'Hosted by [[ dana ]], with [[MARK]] and [[Missing]] twice: [[missing|again]].',
        '',
        '| Ep | Guest |',
        '| -- | ----- |',
        '| 1 | [[Mark   Manson\\|Mark]] |',
        '| 2 | [[Table Gap\\|someone]] |',
        '',
        'Literal `[[Not A Link]]` and:',
        '```',
        '[[Fenced]]',
        '```',
      ].join('\n'),
    });
    await call(owner, 'wiki.upsert', {
      showId: show.id,
      kind: 'session',
      title: 'Ep 1 recap',
      bodyMd: 'With [[Guide]].',
      sessionId: session.id,
    });

    // A read-only member can lint.
    const viewer = await makeUser('viewer@example.com');
    await call(owner, 'teams.invite', { teamId: team.id, email: 'viewer@example.com' });
    await call(owner, 'teams.setGrant', {
      teamId: team.id,
      userId: viewer.user.id,
      showId: show.id,
      access: 'read',
    });
    const lint = await call(viewer, 'wiki.lint', { showId: show.id });
    expect(lint.unresolved).toEqual([
      expect.objectContaining({ title: 'Guide', targets: ['Missing', 'Table Gap'] }),
    ]);
    // Nothing links to Cold open; session recaps are never orphans.
    expect(lint.orphans.map((o) => o.title)).toEqual(['Cold open']);
    expect(lint.counts).toEqual({
      goneSessions: 0,
      strayBrackets: 0,
      proseSeconds: 0,
      wideCitations: 0,
      toolWords: 0,
      tagWarnings: 0,
      unheardLinks: 0,
      untaggableNames: 0,
      nameClashes: 0,
      pages: 5,
      links: 7,
      unresolvedLinks: 2,
      orphans: 1,
      citations: 0,
      badCitations: 0,
      layout: 16,
    });

    const stranger = await makeUser('stranger@example.com');
    await failsWith(call(stranger, 'wiki.lint', { showId: show.id }), 'not_found');
  });

  it('finds backlinks and titles the way links resolve', async () => {
    const { owner, team, show } = await pageWithHistory();
    const mark = await call(owner, 'wiki.upsert', {
      showId: show.id,
      kind: 'person',
      title: 'Mark Manson',
      aliases: ['Marky  Mark'],
      bodyMd: 'Guest.',
    });
    const link = (title: string, bodyMd: string) =>
      call(owner, 'wiki.upsert', { showId: show.id, kind: 'topic', title, bodyMd });
    await link('Code only', 'Literal `[[Mark Manson]]` and\n```\n[[Mark Manson]]\n```');
    await link('Table', '| Ep | Guest |\n| -- | -- |\n| 1 | [[Mark   manson\\|Mark]] |');
    await link('Alias', 'Hi [[ marky mark ]].');
    await link('Mentions', 'Mark Manson, no [[link]].');

    const viewer = await makeUser('viewer@example.com');
    await call(owner, 'teams.invite', { teamId: team.id, email: 'viewer@example.com' });
    await call(owner, 'teams.setGrant', {
      teamId: team.id,
      userId: viewer.user.id,
      showId: show.id,
      access: 'read',
    });
    // An alias with double spaces resolves by normTitle, like a [[link]].
    const page = await call(viewer, 'wiki.get', { showId: show.id, title: 'MARKY mark' });
    expect(page.id).toBe(mark.id);
    expect(page.backlinks.map((b) => b.title)).toEqual(['Alias', 'Table']);
    expect(page.backlinkCount).toBe(2);

    const stranger = await makeUser('stranger@example.com');
    await failsWith(call(stranger, 'wiki.get', { pageId: mark.id }), 'not_found');
  });

  it('lists pages in pages with summaries or bodies', async () => {
    const { owner, team, show } = await pageWithHistory();
    await call(owner, 'wiki.upsert', {
      showId: show.id,
      kind: 'topic',
      title: 'Guide',
      bodyMd: '# Guide\n\nFirst  paragraph\nwraps.\n\nSecond.',
    });

    const first = await call(owner, 'wiki.list', { showId: show.id, include: 'summary', limit: 2 });
    expect(first.total).toBe(3);
    expect(first.nextOffset).toBe(2);
    expect(first.pages).toHaveLength(2);
    expect(first.pages[0]).not.toHaveProperty('bodyMd');
    const [guide] = (
      await call(owner, 'wiki.list', { showId: show.id, kind: 'topic', include: 'summary' })
    ).pages;
    expect(guide).toMatchObject({ title: 'Guide', summary: 'First  paragraph wraps.' });
    const rest = await call(owner, 'wiki.list', { showId: show.id, limit: 2, offset: 2 });
    expect(rest).toMatchObject({ total: 3, nextOffset: null });
    expect(rest.pages[0]).not.toHaveProperty('bodyMd');

    const viewer = await makeUser('viewer@example.com');
    await call(owner, 'teams.invite', { teamId: team.id, email: 'viewer@example.com' });
    await call(owner, 'teams.setGrant', {
      teamId: team.id,
      userId: viewer.user.id,
      showId: show.id,
      access: 'read',
    });
    const bodies = await call(viewer, 'wiki.list', {
      showId: show.id,
      kind: 'person',
      include: 'body',
    });
    expect(bodies.pages).toEqual([
      expect.objectContaining({ title: 'Dana', bodyMd: 'Host of the show.' }),
    ]);

    const stranger = await makeUser('stranger@example.com');
    await failsWith(call(stranger, 'wiki.list', { showId: show.id, include: 'body' }), 'not_found');
  });

  it('pages through every backlink with wiki.list linksTo', async () => {
    const { owner, team, show, page: dana } = await pageWithHistory();
    // 55 topics link to Dana (as written differently), 5 only mention her; plus the Cold open bit.
    for (let i = 0; i < 60; i++)
      await call(owner, 'wiki.upsert', {
        showId: show.id,
        kind: 'topic',
        title: `Topic ${String(i).padStart(2, '0')}`,
        bodyMd: i % 12 === 11 ? 'Dana, no link.' : 'With [[ dana ]].',
      });

    const got = await call(owner, 'wiki.get', { pageId: dana.id });
    expect(got).toMatchObject({ backlinkCount: 56 });
    expect(got.backlinks).toHaveLength(50);
    const first = await call(owner, 'wiki.list', { showId: show.id, linksTo: dana.id, limit: 50 });
    expect(first).toMatchObject({ total: 56, nextOffset: 50 });
    expect(first.pages[0]).toMatchObject({ title: 'Cold open', kind: 'bit' });
    const rest = await call(owner, 'wiki.list', {
      showId: show.id,
      linksTo: dana.id,
      limit: 50,
      offset: 50,
    });
    expect(rest).toMatchObject({ total: 56, nextOffset: null });
    expect(rest.pages.map((p) => p.title)).toEqual([
      'Topic 53',
      'Topic 54',
      'Topic 55',
      'Topic 56',
      'Topic 57',
      'Topic 58',
    ]);
    const bits = await call(owner, 'wiki.list', { showId: show.id, linksTo: dana.id, kind: 'bit' });
    expect(bits.total).toBe(1);

    const other = await call(owner, 'shows.create', { teamId: team.id, name: 'Other' });
    await failsWith(
      call(owner, 'wiki.list', { showId: other.id, linksTo: dana.id }),
      'bad_request',
    );
    const stranger = await makeUser('stranger@example.com');
    await failsWith(
      call(stranger, 'wiki.list', { showId: show.id, linksTo: dana.id }),
      'not_found',
    );
  });
});

describe('wiki link index', () => {
  const backlinks = async (actor: Actor, pageId: string) =>
    (await call(actor, 'wiki.get', { pageId })).backlinks.map((b) => b.title);
  const undoLatest = async (actor: Actor, showId: string) => {
    const [latest] = await call(actor, 'changes.list', { showId });
    await call(actor, 'changes.revert', { changeId: latest!.id });
  };

  it('follows upsert, patch, restore, delete, undo and renames', async () => {
    const { owner, show, page: dana } = await pageWithHistory();
    const cold = await call(owner, 'wiki.get', { showId: show.id, title: 'Cold open' });
    expect(await backlinks(owner, dana.id)).toEqual(['Cold open']);

    await call(owner, 'wiki.patch', {
      pageId: cold.id,
      edits: [{ find: '[[Dana]]', replace: '[[Sam]]' }],
    });
    expect(await backlinks(owner, dana.id)).toEqual([]);
    expect((await call(owner, 'wiki.lint', { showId: show.id })).unresolved).toEqual([
      expect.objectContaining({ title: 'Cold open', targets: ['Sam'] }),
    ]);
    await undoLatest(owner, show.id);
    expect(await backlinks(owner, dana.id)).toEqual(['Cold open']);

    await call(owner, 'wiki.upsert', {
      showId: show.id,
      kind: 'bit',
      title: 'Cold open',
      bodyMd: 'Nobody.',
    });
    expect(await backlinks(owner, dana.id)).toEqual([]);
    await call(owner, 'wiki.restore', { pageId: cold.id, revision: 1 });
    expect(await backlinks(owner, dana.id)).toEqual(['Cold open']);

    await call(owner, 'wiki.delete', { pageId: cold.id });
    expect((await call(owner, 'wiki.get', { pageId: dana.id })).backlinkCount).toBe(0);
    expect((await call(owner, 'wiki.lint', { showId: show.id })).orphans).toEqual([
      expect.objectContaining({ title: 'Dana' }),
    ]);
    await undoLatest(owner, show.id);
    expect(await backlinks(owner, dana.id)).toEqual(['Cold open']);

    // Links resolve at read time: a rename keeps them only through an alias.
    const rename = (aliases: string[]) =>
      call(owner, 'wiki.upsert', {
        showId: show.id,
        pageId: dana.id,
        kind: 'person',
        title: 'Dana Smith',
        aliases,
        bodyMd: 'Host of the show.',
      });
    await rename(['dana']);
    expect(await backlinks(owner, dana.id)).toEqual(['Cold open']);
    await rename([]);
    expect(await backlinks(owner, dana.id)).toEqual([]);
    expect((await call(owner, 'wiki.lint', { showId: show.id })).unresolved).toEqual([
      expect.objectContaining({ title: 'Cold open', targets: ['Dana'] }),
    ]);
    await undoLatest(owner, show.id);
    expect(await backlinks(owner, dana.id)).toEqual(['Cold open']);

    // Undo and redo of an agent-created page drop and bring back its links.
    await call(asAgent(owner), 'wiki.upsert', {
      showId: show.id,
      kind: 'topic',
      title: 'Recap',
      bodyMd: 'See [[Dana]].',
    });
    expect(await backlinks(owner, dana.id)).toEqual(['Cold open', 'Recap']);
    const [created] = await call(owner, 'changes.list', { showId: show.id, via: 'mcp' });
    const undo = await call(owner, 'changes.revert', { changeId: created!.id });
    expect(await backlinks(owner, dana.id)).toEqual(['Cold open']);
    await call(owner, 'changes.revert', { changeId: undo.id });
    expect(await backlinks(owner, dana.id)).toEqual(['Cold open', 'Recap']);

    const stranger = await makeUser('stranger@example.com');
    await failsWith(
      call(stranger, 'wiki.patch', { pageId: cold.id, append: '[[Sam]]' }),
      'not_found',
    );
  });

  it('backfills existing pages exactly as the old body scan resolved links', async () => {
    const { owner, show } = await studio();
    const page = (
      kind: 'person' | 'topic' | 'bit',
      title: string,
      bodyMd: string,
      aliases?: string[],
    ) => call(owner, 'wiki.upsert', { showId: show.id, kind, title, bodyMd, aliases });
    await page('person', 'Mark Manson', 'Guest. Self link [[Mark Manson]].', ['Marky  Mark']);
    await page('person', 'Dana', 'Host, often with [[MARK manson]].', ['Mark']);
    await page(
      'topic',
      'Guide',
      [
        'Hosted by [[ dana ]], with [[MARK]], [[Missing]] and [[missing|again]].',
        '| Ep | Guest |',
        '| -- | ----- |',
        '| 1 | [[Mark   Manson\\|Mark]] |',
        '| 2 | [[Table Gap\\|someone]] |',
        'Literal `[[Not A Link]]`, ``[[Also `not` one]]`` and:',
        '```js',
        '[[Fenced]]',
        '```',
        '~~~~',
        '[[Tilde fenced]]',
        '~~~~',
        'After [[ marky mark ]].',
      ].join('\n'),
    );
    await page('bit', 'Cold open', 'No links, just Dana.');
    await page('topic', 'Unclosed', 'Before [[Dana]].\n```\n[[Guide]] never closed');
    // Unicode: JS whitespace (NBSP, U+FEFF) and case folding beyond ASCII.
    await page('person', 'José Andrés', 'Chef.', ['Ünïcode']);
    await page(
      'topic',
      'Food',
      'With [[JOSÉ\u00a0andrés]], [[\ufeffünÏcode]] and [[ÉTÉ\u00a0\u00a0Menu]].',
    );

    const rows = async () =>
      (
        await db
          .select()
          .from(schema.wikiLinks)
          .orderBy(asc(schema.wikiLinks.fromPageId), asc(schema.wikiLinks.ord))
      ).map(({ fromPageId, target, targetNorm }) => ({ fromPageId, target, targetNorm }));
    const indexed = await rows();
    const read = async () => {
      const { pages } = await call(owner, 'wiki.list', { showId: show.id });
      const out: Record<string, unknown> = {
        lint: await call(owner, 'wiki.lint', { showId: show.id }),
      };
      for (const p of pages) {
        const got = await call(owner, 'wiki.get', { pageId: p.id });
        const linksTo = await call(owner, 'wiki.list', { showId: show.id, linksTo: p.id });
        out[p.title] = [got.backlinks.map((b) => b.title), got.backlinkCount, linksTo.total];
      }
      return out;
    };
    const before = await read();

    // The old way: parse every live body and resolve each target through titles and aliases.
    const all = await db
      .select()
      .from(schema.wikiPages)
      .where(eq(schema.wikiPages.showId, show.id));
    const byName = await db.transaction((tx) =>
      wikiNames(tx, { showId: show.id, teamId: show.teamId }),
    );
    for (const p of all) {
      const linking = all
        .filter((o) => o.id !== p.id)
        .filter((o) => wikiLinkTargets(o.bodyMd).some((t) => byName.get(normTitle(t)) === p.id))
        .map((o) => o.title)
        .sort();
      expect(before[p.title]).toEqual([linking, linking.length, linking.length]);
    }
    expect(before['Mark Manson']).toEqual([['Dana', 'Guide'], 2, 2]);
    expect(before['José Andrés']).toEqual([['Food'], 1, 1]);
    expect((before.lint as { unresolved: unknown }).unresolved).toEqual([
      expect.objectContaining({ title: 'Food', targets: ['ÉTÉ\u00a0\u00a0Menu'] }),
      expect.objectContaining({ title: 'Guide', targets: ['Missing', 'Table Gap'] }),
    ]);

    // Pages saved before the index have no link rows: the startup backfill (in batches) rebuilds
    // exactly what the ops wrote, and a rerun is a no-op.
    await db.delete(schema.wikiLinks);
    expect(await backfillWikiLinks(db, 2)).toBe(5);
    expect(await backfillWikiLinks(db, 2)).toBe(0);
    expect(await rows()).toEqual(indexed);
    expect(await read()).toEqual(before);
  });
});

describe('question pages and citations', () => {
  it('stores a cited answer and lints citations against the show sessions', async () => {
    const { owner, team, show, session } = await studio();
    await db.insert(schema.audioSegments).values({
      id: 'aud_cite',
      sessionId: session.id,
      ordinal: 0,
      startSec: 0,
      durationSec: 600,
      mimeType: 'audio/mpeg',
      origin: 'file',
      objectKey: 'test/aud_cite',
      status: 'ready',
    });
    const silent = await call(owner, 'sessions.create', { showId: show.id });
    // A session of another team (another show of this team may be cited).
    const otherTeam = await call(owner, 'teams.create', { name: 'Elsewhere' });
    const other = await call(owner, 'shows.create', { teamId: otherTeam.id, name: 'Other' });
    const elsewhere = await call(owner, 'sessions.create', { showId: other.id });
    const cite = (id: string, q: string) => `[x](/sessions/${id}?${q})`;
    const agent = asAgent(owner);
    const page = await call(agent, 'wiki.upsert', {
      showId: show.id,
      kind: 'question',
      title: 'When did Dana mention the dog?',
      bodyMd: [
        `Twice: ${cite(session.id, 't=10&to=20')} and ${cite(silent.id, 't=5000')}.`,
        `Wrong: ${cite(session.id, 't=550&to=700')} ${cite(session.id, 't=30&to=30')}`,
        `${cite(elsewhere.id, 't=1&to=2')} ${cite('ses_gone', 't=1')}`,
        `\`${cite('ses_code', 't=1')}\``,
      ].join('\n'),
      compact: true,
    });
    expect(page.kind).toBe('question');

    const lint = await call(owner, 'wiki.lint', { showId: show.id });
    // The save reports the same bad citations wiki.lint finds, for that page only.
    expect(page).toMatchObject({
      citationCount: 6,
      badCitations: lint.badCitations[0]!.citations,
    });
    expect(lint.badCitations).toEqual([
      {
        pageId: page.id,
        title: 'When did Dana mention the dog?',
        kind: 'question',
        citations: [
          { sessionId: session.id, startSec: 550, endSec: 700, label: 'x', problem: 'past_end' },
          { sessionId: session.id, startSec: 30, endSec: 30, label: 'x', problem: 'bad_range' },
          {
            sessionId: elsewhere.id,
            startSec: 1,
            endSec: 2,
            label: 'x',
            problem: 'unknown_session',
          },
          { sessionId: 'ses_gone', startSec: 1, label: 'x', problem: 'unknown_session' },
        ],
      },
    ]);
    // Question pages are reached from the Questions list, never orphans.
    expect(lint.orphans).toEqual([]);
    expect(lint.counts).toMatchObject({ pages: 1, citations: 6, badCitations: 4 });
    const listed = await call(owner, 'wiki.list', { showId: show.id, kind: 'question' });
    expect(listed.pages.map((p) => p.title)).toEqual(['When did Dana mention the dog?']);

    const stranger = await makeUser('stranger@example.com');
    await failsWith(
      call(stranger, 'wiki.upsert', { showId: show.id, kind: 'question', title: 'Q', bodyMd: '' }),
      'not_found',
    );

    const [created] = await call(owner, 'changes.list', { showId: show.id, via: 'mcp' });
    await call(owner, 'changes.revert', { changeId: created!.id });
    expect((await call(owner, 'wiki.lint', { showId: show.id })).counts.citations).toBe(0);
  });

  it('clamps a citation end slightly past the audio on save and keeps larger overshoots', async () => {
    const { owner, show, session } = await studio();
    await db.insert(schema.audioSegments).values({
      id: 'aud_clamp',
      sessionId: session.id,
      ordinal: 0,
      startSec: 0,
      durationSec: 6184.832,
      mimeType: 'audio/mpeg',
      origin: 'file',
      objectKey: 'test/aud_clamp',
      status: 'ready',
    });
    const cite = (q: string) => `[x](/sessions/${session.id}?${q})`;
    const agent = asAgent(owner);
    const page = await call(agent, 'wiki.upsert', {
      showId: show.id,
      kind: 'session',
      sessionId: session.id,
      title: 'Ep 3 recap',
      bodyMd: `${cite('t=6100&to=6185')} ${cite('t=6100&to=6200')} ${cite('t=6100&to=6184.5')}`,
      compact: false,
    });
    const saved = `${cite('t=6100&to=6184.8')} ${cite('t=6100&to=6200')} ${cite('t=6100&to=6184.5')}`;
    expect(page.bodyMd).toBe(saved);
    const clampedTo = { sessionId: session.id, endSec: 6184.8, label: 'x' };
    expect(page.clampedCitations).toEqual([{ ...clampedTo, startSec: 6100, sentEndSec: 6185 }]);
    const lint = await call(owner, 'wiki.lint', { showId: show.id });
    expect(lint.badCitations[0]!.citations).toEqual([
      { sessionId: session.id, startSec: 6100, endSec: 6200, label: 'x', problem: 'past_end' },
    ]);

    // A `t` past the end without `to` is not clamped (only reported); short forms are clamped too.
    const short = await call(agent, 'wiki.patch', {
      pageId: page.id,
      append: `[x](/sessions/${session.id}?t=6188) [x](@6000-6186.4)`,
    });
    expect(short.clampedCitations).toEqual([{ ...clampedTo, startSec: 6000, sentEndSec: 6186.4 }]);
    expect(short.badCitations.map((c) => [c.startSec, c.problem])).toEqual([
      [6100, 'past_end'],
      [6188, 'past_end'],
    ]);
    const compact = await call(agent, 'wiki.upsert', {
      showId: show.id,
      kind: 'session',
      sessionId: session.id,
      title: 'Ep 3 recap',
      bodyMd: saved,
      compact: true,
    });
    expect(compact.clampedCitations).toEqual([]);

    await call(agent, 'wiki.patch', { pageId: page.id, append: cite('t=10&to=6189') });
    const patched = await call(owner, 'wiki.get', { pageId: page.id });
    expect(patched.bodyMd).toBe(`${saved}\n${cite('t=10&to=6184.8')}`);
    const [latest] = await call(owner, 'changes.list', { showId: show.id, via: 'mcp' });
    await call(owner, 'changes.revert', { changeId: latest!.id });
    expect((await call(owner, 'wiki.get', { pageId: page.id })).bodyMd).toBe(saved);
    await failsWith(
      call(await makeUser('stranger@example.com'), 'wiki.patch', { pageId: page.id, append: 'x' }),
      'not_found',
    );
  });

  it('counts citations and rewrites timecode labels that do not match the range on save', async () => {
    const { owner, show, session } = await studio();
    const cite = (label: string, q: string) => `[${label}](/sessions/${session.id}?${q})`;
    const page = await call(owner, 'wiki.upsert', {
      showId: show.id,
      kind: 'session',
      sessionId: session.id,
      title: 'Ep 13 recap',
      bodyMd: [
        cite('01:01:01', 't=3661.5&to=3700'),
        cite('1:01:01–1:01:40 the dog', 't=3661&to=3700.9'),
        cite('61:01', 't=3661'),
        cite('Tom on pricing at 00:01:01', 't=3661'),
        cite('00:01:01', 't=3661.5&to=3700'),
        cite('\\[01:01:01–01:02:00\\]', 't=3661&to=3700'),
      ].join('\n'),
    });
    expect(page).toMatchObject({ citationCount: 6, badCitations: [], backlinkCount: 0 });
    expect(page.relabeledCitations).toEqual([
      {
        sessionId: session.id,
        startSec: 3661.5,
        endSec: 3700,
        label: '01:01:01',
        sentLabel: '00:01:01',
      },
      {
        sessionId: session.id,
        startSec: 3661,
        endSec: 3700,
        label: '[01:01:01–01:01:40]',
        sentLabel: '[01:01:01–01:02:00]',
      },
    ]);
    expect(page.bodyMd).toContain(cite('\\[01:01:01–01:01:40\\]', 't=3661&to=3700'));
    expect((await call(owner, 'wiki.lint', { showId: show.id })).badCitations).toEqual([]);

    // A patch that moves a range relabels it too; nothing to fix by hand.
    const fixed = await call(asAgent(owner), 'wiki.patch', {
      pageId: page.id,
      edits: [{ find: 't=3661.5&to=3700', replace: 't=3600&to=3640', all: true }],
    });
    expect(fixed).toMatchObject({ revision: 2, citationCount: 6, badCitations: [] });
    // The same citation twice is listed once.
    expect(fixed.relabeledCitations.map((c) => c.label)).toEqual(['01:00:00']);
    await failsWith(
      call(await makeUser('stranger@example.com'), 'wiki.patch', { pageId: page.id, append: 'x' }),
      'not_found',
    );
  });

  it('lists the pages citing a session, kept in step with every write, undo and the backfill', async () => {
    const { owner, team, show, session } = await studio();
    const other = await call(owner, 'sessions.create', { showId: show.id });
    const cite = (id: string, q: string) => `[x](/sessions/${id}?${q})`;
    const citing = async () =>
      (await call(owner, 'wiki.list', { showId: show.id, citesSession: session.id })).pages.map(
        (p) => [p.title, p.citations],
      );
    const q = await call(owner, 'wiki.upsert', {
      showId: show.id,
      kind: 'question',
      title: 'Q',
      bodyMd: `${cite(session.id, 't=10&to=20')} ${cite(other.id, 't=1')} ${cite(session.id, 't=30')}`,
    });
    const recap = await call(owner, 'wiki.upsert', {
      showId: show.id,
      kind: 'session',
      title: 'Recap',
      sessionId: other.id,
      bodyMd: `Only ${cite(other.id, 't=5')}`,
    });
    expect(await citing()).toEqual([
      [
        'Q',
        [
          { startSec: 10, endSec: 20, label: 'x' },
          { startSec: 30, label: 'x' },
        ],
      ],
    ]);

    // patch adds a citing page; delete hides one; undo brings it back.
    await call(owner, 'wiki.patch', { pageId: recap.id, append: cite(session.id, 't=42&to=50') });
    expect((await citing()).map(([t]) => t)).toEqual(['Q', 'Recap']);
    await call(owner, 'wiki.patch', {
      pageId: q.id,
      edits: [{ find: `${cite(session.id, 't=30')}`, replace: 'gone' }],
    });
    expect((await citing()).find(([t]) => t === 'Q')?.[1]).toEqual([
      { startSec: 10, endSec: 20, label: 'x' },
    ]);
    await call(owner, 'wiki.delete', { pageId: q.id });
    expect((await citing()).map(([t]) => t)).toEqual(['Recap']);
    const [del, patch] = await call(owner, 'changes.list', { showId: show.id });
    await call(owner, 'changes.revert', { changeId: del!.id });
    // Undoing the patch of Q restores its second citation.
    await call(owner, 'changes.revert', { changeId: patch!.id });
    const before = await citing();
    expect(before).toEqual([
      [
        'Q',
        [
          { startSec: 10, endSec: 20, label: 'x' },
          { startSec: 30, label: 'x' },
        ],
      ],
      ['Recap', [{ startSec: 42, endSec: 50, label: 'x' }]],
    ]);

    // countOnly: per-page counts and the total over every matching page, without the ranges.
    const counted = await call(owner, 'wiki.list', {
      showId: show.id,
      citesSession: session.id,
      countOnly: true,
      limit: 1,
    });
    expect(counted.pages.map((p) => [p.title, p.citationCount, p.citations])).toEqual([
      ['Q', 2, undefined],
    ]);
    expect([counted.total, counted.citationTotal]).toEqual([2, 3]);
    await failsWith(call(owner, 'wiki.list', { showId: show.id, countOnly: true }), 'bad_request');

    // Pages saved before the index: the backfill rebuilds it, and a rerun is a no-op.
    await db.delete(schema.wikiCitations);
    expect(await citing()).toEqual([]);
    expect(await backfillWikiLinks(db)).toBe(2);
    expect(await backfillWikiLinks(db)).toBe(0);
    expect(await citing()).toEqual(before);
    expect((await call(owner, 'wiki.lint', { showId: show.id })).counts.citations).toBe(5);

    // Another show's session of the team may be cited (none here); a stranger cannot read the show.
    const elsewhere = await call(owner, 'sessions.create', {
      showId: (await call(owner, 'shows.create', { teamId: team.id, name: 'Other' })).id,
    });
    expect(
      (await call(owner, 'wiki.list', { showId: show.id, citesSession: elsewhere.id })).total,
    ).toBe(0);
    const stranger = await makeUser('stranger@example.com');
    await failsWith(
      call(stranger, 'wiki.list', { showId: show.id, citesSession: session.id }),
      'not_found',
    );
  });

  it('indexes and lints short citations against the page session', async () => {
    const { owner, show, session } = await studio();
    await db.insert(schema.audioSegments).values({
      id: 'aud_short',
      sessionId: session.id,
      ordinal: 0,
      startSec: 0,
      durationSec: 600,
      mimeType: 'audio/mpeg',
      origin: 'file',
      objectKey: 'test/aud_short',
      status: 'ready',
    });
    const other = await call(owner, 'sessions.create', { showId: show.id });
    const citing = async (id: string) =>
      (await call(owner, 'wiki.list', { showId: show.id, citesSession: id })).pages.map((p) => [
        p.title,
        p.citations,
      ]);
    const recap = await call(owner, 'wiki.upsert', {
      showId: show.id,
      kind: 'session',
      title: 'Recap',
      sessionId: session.id,
      bodyMd: `Opens [a](@10-20), then [@550-700] and [b](@${other.id}:5) [c](@ses_gone:1-2).`,
    });
    expect(await citing(session.id)).toEqual([
      [
        'Recap',
        [
          { startSec: 10, endSec: 20, label: 'a' },
          { startSec: 550, endSec: 700, label: '' },
        ],
      ],
    ]);
    expect(await citing(other.id)).toEqual([['Recap', [{ startSec: 5, label: 'b' }]]]);
    const lint = await call(owner, 'wiki.lint', { showId: show.id });
    expect(lint.badCitations[0]?.citations.map((c) => [c.sessionId, c.problem])).toEqual([
      [session.id, 'past_end'],
      ['ses_gone', 'unknown_session'],
    ]);

    // A page without a session takes only short forms that name one.
    const q = await call(owner, 'wiki.upsert', {
      showId: show.id,
      kind: 'question',
      title: 'Q',
      bodyMd: `[x](@${session.id}:30)`,
    });
    await failsWith(
      call(owner, 'wiki.patch', { pageId: q.id, append: 'and [y](@40-50)' }),
      'bad_request',
    );
    await failsWith(
      call(owner, 'wiki.upsert', { showId: show.id, kind: 'bit', title: 'B', bodyMd: '[@1-2]' }),
      'bad_request',
    );
    expect((await citing(session.id)).map(([t]) => t)).toEqual(['Q', 'Recap']);

    // Undoing a patch re-resolves the restored body against the page session.
    await call(owner, 'wiki.patch', {
      pageId: recap.id,
      edits: [{ find: '[a](@10-20)', replace: 'x' }],
    });
    const [patch] = await call(owner, 'changes.list', { showId: show.id });
    await call(owner, 'changes.revert', { changeId: patch!.id });
    expect((await citing(session.id)).find(([t]) => t === 'Recap')?.[1]).toHaveLength(2);
  });
});

describe('source changes since a page was saved', () => {
  it('reports nothing about a cited session the reader cannot read', async () => {
    const fx = await studio();
    const other = await call(fx.owner, 'shows.create', { teamId: fx.team.id, name: 'Other' });
    const hidden = await call(fx.owner, 'sessions.create', { showId: other.id, title: 'H_01' });
    await seedTranscript(hidden.id, [{ startSec: 10, endSec: 20, text: 'a secret' }]);
    const page = await call(fx.owner, 'wiki.upsert', {
      showId: fx.show.id,
      kind: 'topic',
      title: 'Crossover',
      bodyMd: `Said [there](@${hidden.id}:10-20).`,
    });
    await call(fx.owner, 'transcript.edit', {
      sessionId: hidden.id,
      edits: [{ at: 10, text: 'A secret.' }],
    });
    expect((await call(fx.owner, 'wiki.get', { pageId: page.id })).sourceChanges).toHaveLength(1);
    const viewer = await makeUser(`viewer-${newId('x')}@example.com`);
    await call(fx.owner, 'teams.invite', { teamId: fx.team.id, email: viewer.user.email });
    await call(fx.owner, 'teams.setGrant', {
      teamId: fx.team.id,
      userId: viewer.user.id,
      showId: fx.show.id,
      access: 'read',
    });
    expect((await call(viewer, 'wiki.get', { pageId: page.id })).sourceChanges).toBeUndefined();
    expect(
      (await call(viewer, 'wiki.list', { showId: fx.show.id, sourcesChanged: true })).pages,
    ).toEqual([]);
  });

  it('flags pages whose cited ranges were edited or re-transcribed, until saved again', async () => {
    const fx = await studio();
    await seedTranscript(fx.session.id, [
      { startSec: 10, endSec: 20, text: 'the airport story' },
      { startSec: 100, endSec: 110, text: 'something else' },
    ]);
    const page = await call(fx.owner, 'wiki.upsert', {
      showId: fx.show.id,
      kind: 'topic',
      title: 'Airports',
      bodyMd: `The [story](@${fx.session.id}:10-20) and [more](@${fx.session.id}:100-110).`,
    });
    expect((await call(fx.owner, 'wiki.get', { pageId: page.id })).sourceChanges).toBeUndefined();
    await call(fx.owner, 'transcript.edit', {
      sessionId: fx.session.id,
      edits: [{ at: 10, text: 'The airport story.' }],
    });
    const got = await call(fx.owner, 'wiki.get', { pageId: page.id });
    expect(got.sourceChanges).toEqual([
      expect.objectContaining({ kind: 'transcript_edited', sourceId: fx.session.id, citations: 1 }),
    ]);
    // The edited ranges are within the cited one (10–20 s), not the other (100–110 s).
    for (const r of got.sourceChanges?.[0]?.ranges ?? []) {
      expect(r.startSec).toBeGreaterThanOrEqual(10);
      expect(r.endSec).toBeLessThanOrEqual(20);
    }
    await call(fx.owner, 'wiki.upsert', {
      showId: fx.show.id,
      kind: 'topic',
      title: 'Other',
      bodyMd: 'No citations.',
    });
    const list = await call(fx.owner, 'wiki.list', { showId: fx.show.id, sourcesChanged: true });
    expect(list.pages.map((p) => [p.title, p.sourceChanges?.length])).toEqual([['Airports', 1]]);
    // Saved again after the edit: checked.
    await call(fx.owner, 'wiki.patch', { pageId: page.id, append: 'Checked.' });
    expect((await call(fx.owner, 'wiki.get', { pageId: page.id })).sourceChanges).toBeUndefined();
    // A transcript newer than the page (re-transcribed) touches every citation.
    await db
      .update(schema.wikiPages)
      .set({ updatedAt: new Date('2020-01-01T00:00:00Z') })
      .where(eq(schema.wikiPages.id, page.id));
    const again = await call(fx.owner, 'wiki.get', { pageId: page.id });
    expect(again.sourceChanges).toEqual([
      expect.objectContaining({ kind: 'retranscribed', sourceId: fx.session.id, citations: 2 }),
    ]);
  });

  it('flags a switch back to an older run made before the page was saved', async () => {
    const fx = await studio();
    await seedTranscript(fx.session.id, [{ startSec: 10, endSec: 20, text: 'first take' }]);
    await seedTranscript(fx.session.id, [{ startSec: 30, endSec: 40, text: 'second take' }]);
    const page = await call(fx.owner, 'wiki.upsert', {
      showId: fx.show.id,
      kind: 'topic',
      title: 'Takes',
      bodyMd: `The [take](@${fx.session.id}:10-20).`,
    });
    expect((await call(fx.owner, 'wiki.get', { pageId: page.id })).sourceChanges).toBeUndefined();
    const runs = await call(fx.owner, 'transcript.runs', { sessionId: fx.session.id });
    const older = runs.find((r) => !r.active)!;
    await call(fx.owner, 'transcript.setActiveRun', { runId: older.id });
    const flagged = [
      expect.objectContaining({ kind: 'retranscribed', sourceId: fx.session.id, citations: 1 }),
    ];
    expect((await call(fx.owner, 'wiki.get', { pageId: page.id })).sourceChanges).toEqual(flagged);

    // Saved again, then the switch is undone: flagged again.
    await call(fx.owner, 'wiki.patch', { pageId: page.id, append: 'Checked.' });
    expect((await call(fx.owner, 'wiki.get', { pageId: page.id })).sourceChanges).toBeUndefined();
    const [sw] = await call(fx.owner, 'changes.list', {
      sessionId: fx.session.id,
      entity: 'stt_run',
    });
    await call(fx.owner, 'changes.revert', { changeId: sw!.id });
    expect((await call(fx.owner, 'wiki.get', { pageId: page.id })).sourceChanges).toEqual(flagged);

    // A run never switched since switched_at was added counts by when it was made.
    await db.update(schema.sttRuns).set({ switchedAt: null });
    expect((await call(fx.owner, 'wiki.get', { pageId: page.id })).sourceChanges).toBeUndefined();
    await db
      .update(schema.wikiPages)
      .set({ updatedAt: new Date('2020-01-01T00:00:00Z') })
      .where(eq(schema.wikiPages.id, page.id));
    expect((await call(fx.owner, 'wiki.get', { pageId: page.id })).sourceChanges).toEqual(flagged);
  });
});

describe('entity identity', () => {
  it('refuses an alias another page carries, and lints older name clashes', async () => {
    const fx = await studio();
    const dana = await call(fx.owner, 'wiki.upsert', {
      showId: fx.show.id,
      kind: 'person',
      title: 'Dana Lee',
      bodyMd: 'Host.',
      aliases: ['Dana'],
    });
    const err = await call(asAgent(fx.owner), 'wiki.upsert', {
      showId: fx.show.id,
      kind: 'person',
      title: 'Dana Smith',
      bodyMd: 'Guest.',
      aliases: ['dana'],
    }).catch((e: Error) => e);
    expect(err).toMatchObject({ code: 'conflict' });
    expect((err as Error).message).toContain(dana.id);
    const bit = await call(fx.owner, 'wiki.upsert', {
      showId: fx.show.id,
      kind: 'bit',
      title: 'Dana Smith',
      bodyMd: 'A bit.',
    });
    await failsWith(
      call(fx.owner, 'wiki.patch', { pageId: bit.id, aliases: ['DANA LEE'] }),
      'conflict',
    );
    // Keeping an alias it already had is fine; older clashes surface in lint.
    await db
      .update(schema.wikiPages)
      .set({ aliases: ['Dana'] })
      .where(eq(schema.wikiPages.id, bit.id));
    await call(fx.owner, 'wiki.patch', { pageId: bit.id, aliases: ['Dana', 'The Dana bit'] });
    const lint = await call(fx.owner, 'wiki.lint', { showId: fx.show.id });
    expect(lint.nameClashes).toEqual([
      {
        name: 'dana',
        resolvesTo: expect.any(String),
        pages: expect.arrayContaining([
          { pageId: dana.id, title: 'Dana Lee', kind: 'person', as: 'alias' },
          { pageId: bit.id, title: 'Dana Smith', kind: 'bit', as: 'alias' },
        ]),
      },
    ]);
    expect(lint.counts.nameClashes).toBe(1);
  });

  it('merges a duplicate: its names become aliases, links reach the kept page, both steps undo', async () => {
    const fx = await studio();
    const keep = await call(fx.owner, 'wiki.upsert', {
      showId: fx.show.id,
      kind: 'person',
      title: 'Dana Lee',
      bodyMd: 'Host.',
    });
    const dup = await call(fx.owner, 'wiki.upsert', {
      showId: fx.show.id,
      kind: 'person',
      title: 'D. Lee',
      bodyMd: 'Also the host.',
      aliases: ['DL'],
    });
    await call(fx.owner, 'wiki.upsert', {
      showId: fx.show.id,
      kind: 'topic',
      title: 'Podcasting',
      bodyMd: 'With [[D. Lee]] and [[Dana Lee]].',
    });
    const r = await call(asAgent(fx.owner), 'wiki.merge', {
      pageId: keep.id,
      mergePageId: dup.id,
      bodyMd: 'Host; also credited as D. Lee.',
      baseRevision: 1,
    });
    expect(r).toMatchObject({
      id: keep.id,
      revision: 2,
      merged: { pageId: dup.id, title: 'D. Lee' },
      aliasesAdded: ['D. Lee', 'DL'],
    });
    const now = await call(fx.owner, 'wiki.get', { showId: fx.show.id, title: 'd. lee' });
    expect(now).toMatchObject({ id: keep.id, aliases: ['D. Lee', 'DL'], backlinkCount: 1 });
    await failsWith(call(fx.owner, 'wiki.get', { pageId: dup.id }), 'not_found');
    const lint = await call(fx.owner, 'wiki.lint', { showId: fx.show.id });
    expect(lint.unresolved).toEqual([]);
    await failsWith(
      call(fx.owner, 'wiki.merge', { pageId: keep.id, mergePageId: keep.id, bodyMd: 'x' }),
      'bad_request',
    );
    // Undo: the edit, then the deletion.
    const changes = await call(fx.owner, 'changes.list', { showId: fx.show.id });
    for (const c of changes.slice(0, 2)) await call(fx.owner, 'changes.revert', { changeId: c.id });
    expect(await call(fx.owner, 'wiki.get', { pageId: dup.id })).toMatchObject({ title: 'D. Lee' });
    expect(await call(fx.owner, 'wiki.get', { pageId: keep.id })).toMatchObject({
      aliases: [],
      bodyMd: 'Host.',
    });
    // Refused: a stale base revision, a hub merged away, another wiki, a name a third page has,
    // and anyone who can't write.
    const other = await call(fx.owner, 'wiki.upsert', {
      showId: fx.show.id,
      kind: 'person',
      title: 'Sam Roe',
      bodyMd: 'Guest.',
      aliases: ['Sammy'],
    });
    await failsWith(
      call(fx.owner, 'wiki.merge', {
        pageId: keep.id,
        mergePageId: other.id,
        bodyMd: 'x',
        baseRevision: 99,
      }),
      'conflict',
    );
    const hub = await call(fx.owner, 'wiki.upsert', {
      showId: fx.show.id,
      kind: 'hub',
      title: 'The Show',
      bodyMd: 'Hub.',
    });
    await failsWith(
      call(fx.owner, 'wiki.merge', { pageId: keep.id, mergePageId: hub.id, bodyMd: 'x' }),
      'bad_request',
    );
    const team = await call(fx.owner, 'wiki.upsert', {
      teamId: fx.team.id,
      kind: 'person',
      title: 'Team person',
      bodyMd: 'x',
    });
    await failsWith(
      call(fx.owner, 'wiki.merge', { pageId: keep.id, mergePageId: team.id, bodyMd: 'x' }),
      'bad_request',
    );
    const third = await call(fx.owner, 'wiki.upsert', {
      showId: fx.show.id,
      kind: 'topic',
      title: 'Third',
      bodyMd: 'x',
    });
    await db
      .update(schema.wikiPages)
      .set({ aliases: ['Sammy'] })
      .where(eq(schema.wikiPages.id, third.id));
    await failsWith(
      call(fx.owner, 'wiki.merge', { pageId: keep.id, mergePageId: other.id, bodyMd: 'x' }),
      'conflict',
    );
    expect(await call(fx.owner, 'wiki.get', { pageId: other.id })).toMatchObject({
      title: 'Sam Roe',
    });
    const outsider = await makeUser(`out-${newId('x')}@example.com`);
    await failsWith(
      call(outsider, 'wiki.merge', { pageId: keep.id, mergePageId: other.id, bodyMd: 'x' }),
      'not_found',
    );
  });
});

describe('wiki.list updatedSince', () => {
  it('keeps the pages changed at or after a time', async () => {
    const fx = await studio();
    const old = await call(fx.owner, 'wiki.upsert', {
      showId: fx.show.id,
      kind: 'topic',
      title: 'Old topic',
      bodyMd: 'x',
    });
    await call(fx.owner, 'wiki.upsert', {
      showId: fx.show.id,
      kind: 'topic',
      title: 'New topic',
      bodyMd: 'y',
    });
    await db
      .update(schema.wikiPages)
      .set({ updatedAt: new Date('2026-01-01T00:00:00Z') })
      .where(eq(schema.wikiPages.id, old.id));
    const list = await call(fx.owner, 'wiki.list', {
      showId: fx.show.id,
      updatedSince: '2026-06-01',
    });
    expect(list.pages.map((p) => p.title)).toEqual(['New topic']);
    expect(
      (
        await call(fx.owner, 'wiki.list', {
          showId: fx.show.id,
          updatedSince: '2025-12-31T23:00:00Z',
        })
      ).total,
    ).toBe(2);
  });
});

describe('wiki.get parts of a page', () => {
  it('returns one section with its subsections, and leaves out the backlinks list on request', async () => {
    const fx = await studio();
    const hub = await call(fx.owner, 'wiki.upsert', {
      showId: fx.show.id,
      kind: 'hub',
      title: 'The Show',
      bodyMd:
        '## Summary\nA show.\n\n## Bits\n### Running gags\n- [[Dana Lee]] sings.\n\n## Episode guide\n- One.',
    });
    await call(fx.owner, 'wiki.upsert', {
      showId: fx.show.id,
      kind: 'person',
      title: 'Dana Lee',
      bodyMd: 'Host of [[The Show]].',
    });
    const bits = await call(fx.owner, 'wiki.get', { pageId: hub.id, section: 'BITS' });
    expect(bits.bodyMd).toBe('## Bits\n### Running gags\n- [[Dana Lee]] sings.');
    expect(bits.partial).toEqual({ section: 'Bits', bodyChars: hub.bodyMd.length });
    const gags = await call(fx.owner, 'wiki.get', {
      showId: fx.show.id,
      title: 'The Show',
      section: 'Bits > Running gags',
      backlinks: false,
    });
    expect(gags).toMatchObject({
      bodyMd: '### Running gags\n- [[Dana Lee]] sings.',
      backlinks: [],
      backlinkCount: 1,
    });
    await failsWith(
      call(fx.owner, 'wiki.get', { pageId: hub.id, section: 'Sponsors' }),
      'bad_request',
    );
  });
});

describe('strict wiki writes', () => {
  it('create: true refuses an existing title or alias and saves nothing; new titles save', async () => {
    const fx = await studio();
    const page = await call(fx.owner, 'wiki.upsert', {
      showId: fx.show.id,
      kind: 'person',
      title: 'Dana Lee',
      bodyMd: 'Host.',
      aliases: ['Dana'],
    });
    for (const title of ['Dana Lee', 'dana']) {
      const err = await call(asAgent(fx.owner), 'wiki.upsert', {
        showId: fx.show.id,
        kind: 'person',
        title,
        bodyMd: 'Replaced.',
        create: true,
      }).catch((e: Error) => e);
      expect(err).toMatchObject({ code: 'conflict' });
      expect((err as Error).message).toContain(page.id);
    }
    expect(await call(fx.owner, 'wiki.get', { pageId: page.id })).toMatchObject({
      revision: 1,
      bodyMd: 'Host.',
    });
    expect(
      await call(asAgent(fx.owner), 'wiki.upsert', {
        showId: fx.show.id,
        kind: 'person',
        title: 'Sam Roe',
        bodyMd: 'Guest.',
        create: true,
      }),
    ).toMatchObject({ title: 'Sam Roe', revision: 1 });
  });

  it('strictCitations refuses bad and double-bracketed citations, saving nothing', async () => {
    const fx = await studio();
    const page = await call(fx.owner, 'wiki.upsert', {
      showId: fx.show.id,
      kind: 'topic',
      title: 'Strict topic',
      bodyMd: 'Start.',
    });
    for (const [append, problem] of [
      ['Said so [here](@ses_gone:1-5).', 'unknown_session'],
      ['Said so [[00:00:01]](@ses_gone:1-5).', 'double brackets'],
    ] as const) {
      const err = await call(asAgent(fx.owner), 'wiki.patch', {
        pageId: page.id,
        append,
        strictCitations: true,
      }).catch((e: Error) => e);
      expect(err).toMatchObject({ code: 'bad_request' });
      expect((err as Error).message).toContain(problem);
    }
    await failsWith(
      call(asAgent(fx.owner), 'wiki.upsert', {
        showId: fx.show.id,
        kind: 'topic',
        title: 'Strict new',
        bodyMd: 'Said so [here](@ses_gone:1-5).',
        strictCitations: true,
      }),
      'bad_request',
    );
    expect(await call(fx.owner, 'wiki.get', { pageId: page.id })).toMatchObject({
      revision: 1,
      bodyMd: 'Start.',
    });
    // Without the flag the page saves and the problem is only reported.
    const saved = await call(asAgent(fx.owner), 'wiki.patch', {
      pageId: page.id,
      append: 'Said so [here](@ses_gone:1-5).',
    });
    expect(saved.badCitations).toEqual([expect.objectContaining({ problem: 'unknown_session' })]);
  });
});

describe('wiki edits based on a stale revision', () => {
  async function pageAt2() {
    const fx = await studio();
    const page = await call(fx.owner, 'wiki.upsert', {
      showId: fx.show.id,
      kind: 'topic',
      title: 'Edit race',
      bodyMd: 'Line one.',
    });
    // An agent appends while the human's editor still holds r1.
    await call(asAgent(fx.owner, 'Claude Code'), 'wiki.patch', {
      pageId: page.id,
      append: 'Agent paragraph.',
    });
    return { ...fx, page };
  }
  const humanSave = (fx: Awaited<ReturnType<typeof pageAt2>>, baseRevision?: number) => ({
    showId: fx.show.id,
    pageId: fx.page.id,
    kind: 'topic' as const,
    title: 'Edit race',
    bodyMd: 'Line one. Human line.',
    ...(baseRevision === undefined ? {} : { baseRevision }),
  });

  it('refuses a stale baseRevision with conflict naming the current revision, saving nothing', async () => {
    const fx = await pageAt2();
    const err = await call(fx.owner, 'wiki.upsert', humanSave(fx, 1)).catch((e: Error) => e);
    expect(err).toMatchObject({ code: 'conflict' });
    expect((err as Error).message).toMatch(/now revision 2, last changed by Claude Code/);
    await failsWith(
      call(asAgent(fx.owner), 'wiki.patch', { pageId: fx.page.id, append: 'x', baseRevision: 1 }),
      'conflict',
    );
    const now = await call(fx.owner, 'wiki.get', { pageId: fx.page.id });
    expect(now).toMatchObject({ revision: 2, bodyMd: 'Line one.\nAgent paragraph.' });
    expect(await call(fx.owner, 'wiki.revisions', { pageId: fx.page.id })).toHaveLength(2);

    // Undoing the agent's edit puts the page back at r1, so an edit based on r1 saves again.
    const [agentEdit] = await call(fx.owner, 'changes.list', { showId: fx.show.id });
    await call(fx.owner, 'changes.revert', { changeId: agentEdit!.id });
    expect(await call(fx.owner, 'wiki.upsert', humanSave(fx, 1))).toMatchObject({
      revision: 3,
      bodyMd: 'Line one. Human line.',
    });
  });

  it('saves when baseRevision matches, and without it as before (last write wins)', async () => {
    const fx = await pageAt2();
    const saved = await call(fx.owner, 'wiki.upsert', humanSave(fx, 2));
    expect(saved).toMatchObject({ revision: 3, bodyMd: 'Line one. Human line.' });
    const patched = await call(fx.owner, 'wiki.patch', {
      pageId: fx.page.id,
      append: 'More.',
      baseRevision: 3,
    });
    expect(patched.revision).toBe(4);
    const blind = await call(fx.owner, 'wiki.upsert', { ...humanSave(fx), bodyMd: 'Overwritten.' });
    expect(blind).toMatchObject({ revision: 5, bodyMd: 'Overwritten.' });
  });

  it('checks access first: an outsider gets not_found, not the conflict', async () => {
    const fx = await pageAt2();
    const outsider = await makeUser(`out-${newId('x')}@example.com`);
    await failsWith(call(outsider, 'wiki.upsert', humanSave(fx, 1)), 'not_found');
  });
});
