// Reading the wiki across a team on Workers: [[links]] resolve a space's own pages first, then the
// team wiki's, then a name exactly one other space uses (the team index); wiki.get and wiki.list
// reach pages and backlinks across the team's objects.

import { runInDurableObject } from 'cloudflare:test';
import { teamMembers, teams } from '@nrvo/host';
import type { Actor } from '@nrvo/kernel';
import { describe, expect, it } from 'vitest';
import { account, call, codeOf, signUp } from './test/helpers.ts';

interface Team {
  ana: Actor;
  agent: Actor;
  stranger: Actor;
  teamId: string;
  a: string;
  b: string;
  c: string;
}

async function team(): Promise<Team> {
  const ana = await signUp('ana@study.test');
  const stranger = await signUp('stranger@study.test');
  const teamId = 'team_read';
  await runInDurableObject(account(), async (obj) => {
    await obj.db.insert(teams).values({ id: teamId, name: 'Read' });
    await obj.db.insert(teamMembers).values({ teamId, userId: ana.user.id, role: 'owner' });
  });
  const ids: string[] = [];
  for (const name of ['A', 'B', 'C'])
    ids.push((await call(ana, 'spaces.create', { teamId, name })).id);
  const agent: Actor = { ...ana, via: 'mcp', clientName: 'Test Agent' };
  return { ana, agent, stranger, teamId, a: ids[0]!, b: ids[1]!, c: ids[2]! };
}

const page = (t: Team, where: object, title: string, bodyMd = '', extra: object = {}) =>
  call(t.ana, 'wiki.upsert', {
    ...where,
    kind: 'concept',
    title,
    bodyMd,
    compact: false,
    ...extra,
  });

/** The unresolved links an agent's save of `bodyMd` reports (compact output). */
const unresolved = async (t: Team, where: object, title: string, bodyMd: string) =>
  (await call(t.agent, 'wiki.upsert', { ...where, kind: 'concept', title, bodyMd }, 'mcp'))
    .unresolvedLinks as string[];

describe('links across a team', () => {
  it('a space link resolves own → team → a name one other space uses', async () => {
    const t = await team();
    await page(t, { spaceId: t.a }, 'Kafka');
    await page(t, { teamId: t.teamId }, 'Shared');
    await page(t, { spaceId: t.b }, 'Pulsar');
    expect(
      await unresolved(
        t,
        { spaceId: t.a },
        'Hub page',
        '[[Kafka]] [[Shared]] [[Pulsar]] [[Nowhere]]',
      ),
    ).toEqual(['Nowhere']);
    // The team wiki reaches down to a name one space uses.
    expect(
      await unresolved(t, { teamId: t.teamId }, 'Overview', '[[Pulsar]] [[Shared]] [[Gone]]'),
    ).toEqual(['Gone']);
  });

  it('two spaces with a "Kafka" page: [[Kafka]] from the team wiki and from a third space stays unresolved; each space reaches its own', async () => {
    const t = await team();
    const ka = await page(t, { spaceId: t.a }, 'Kafka');
    await page(t, { spaceId: t.b }, 'Kafka');
    expect(await unresolved(t, { spaceId: t.c }, 'Notes', '[[Kafka]]')).toEqual(['Kafka']);
    expect(await unresolved(t, { teamId: t.teamId }, 'Overview', '[[Kafka]]')).toEqual(['Kafka']);
    expect(await unresolved(t, { spaceId: t.a }, 'Notes', '[[Kafka]]')).toEqual([]);
    const notes = await call(t.ana, 'wiki.get', { spaceId: t.a, title: 'Kafka' });
    expect(notes.id).toBe(ka.id);
  });

  // wiki.lint lists [[Kafka]] as unresolved in both: wikiStudy.test.ts (wiki.lint across a team).
});

describe('wiki.get', () => {
  it('by pageId, by space and title (aliases too), by team and title; a stranger gets not_found', async () => {
    const t = await team();
    const p = await page(t, { spaceId: t.a }, 'Kafka', 'A log.', { aliases: ['Apache Kafka'] });
    expect(await call(t.ana, 'wiki.get', { pageId: p.id })).toMatchObject({
      id: p.id,
      bodyMd: 'A log.',
    });
    expect(await call(t.ana, 'wiki.get', { spaceId: t.a, title: ' apache  kafka ' })).toMatchObject(
      {
        id: p.id,
      },
    );
    const shared = await page(t, { teamId: t.teamId }, 'Shared', 'team body');
    expect(await call(t.ana, 'wiki.get', { teamId: t.teamId, title: 'shared' })).toMatchObject({
      id: shared.id,
      teamId: t.teamId,
    });
    expect(await codeOf(call(t.stranger, 'wiki.get', { pageId: p.id }))).toBe('not_found');
    expect(await codeOf(call(t.ana, 'wiki.get', { spaceId: t.a, title: 'Nowhere' }))).toBe(
      'not_found',
    );
  });

  it('by space and title falls back to the team page (teamId set), then to a name one other space uses', async () => {
    const t = await team();
    const shared = await page(t, { teamId: t.teamId }, 'Shared', 'team body');
    const got = await call(t.ana, 'wiki.get', { spaceId: t.a, title: 'Shared' });
    expect(got).toMatchObject({
      id: shared.id,
      teamId: t.teamId,
      showId: null,
      bodyMd: 'team body',
    });
    const other = await page(t, { spaceId: t.b }, 'Pulsar', 'b body');
    expect(await call(t.ana, 'wiki.get', { spaceId: t.a, title: 'Pulsar' })).toMatchObject({
      id: other.id,
      showId: t.b,
    });
  });

  it('backlinks of a space page include team pages and other spaces linking it by a unique name', async () => {
    const t = await team();
    const target = await page(t, { spaceId: t.a }, 'Kafka');
    const own = await page(t, { spaceId: t.a }, 'Own', '[[Kafka]]');
    const fromTeam = await page(t, { teamId: t.teamId }, 'Overview', 'See [[Kafka]].');
    const fromB = await page(t, { spaceId: t.b }, 'Other', '[[kafka]]');
    const got = await call(t.ana, 'wiki.get', { pageId: target.id });
    expect(got.backlinkCount).toBe(3);
    expect(got.backlinks.map((b: { id: string }) => b.id).sort()).toEqual(
      [own.id, fromTeam.id, fromB.id].sort(),
    );
    expect(await call(t.ana, 'wiki.get', { pageId: target.id, backlinks: false })).toMatchObject({
      backlinks: [],
      backlinkCount: 3,
    });
  });

  it('backlinks of a team page come from spaces without their own page of that name', async () => {
    const t = await team();
    // Space B has its own "Shared" (made before the team page: a space page may not take a team
    // page's title): its links reach that page, not the team's.
    await page(t, { spaceId: t.b }, 'Shared');
    await page(t, { spaceId: t.b }, 'B notes', '[[Shared]]');
    const shared = await page(t, { teamId: t.teamId }, 'Shared');
    const fromTeam = await page(t, { teamId: t.teamId }, 'Overview', '[[Shared]]');
    const fromA = await page(t, { spaceId: t.a }, 'A notes', '[[Shared]]');
    const got = await call(t.ana, 'wiki.get', { pageId: shared.id });
    expect(got.backlinks.map((b: { id: string }) => b.id).sort()).toEqual(
      [fromTeam.id, fromA.id].sort(),
    );
    expect(got.backlinkCount).toBe(2);
  });

  it('section and claims excerpts, as on Postgres', async () => {
    const t = await team();
    const p = await call(t.ana, 'wiki.upsert', {
      spaceId: t.a,
      kind: 'practice',
      title: 'Retries',
      bodyMd:
        '## Summary\n\nRetry with backoff.\n\n## Claims\n\n- Backoff helps. {#claim-1}\n- Jitter helps. {#claim-2}\n',
      compact: false,
    });
    const s = await call(t.ana, 'wiki.get', { pageId: p.id, section: 'Summary' });
    expect(s.bodyMd).toContain('Retry with backoff.');
    expect(s.bodyMd).not.toContain('Jitter');
    expect(s.partial).toMatchObject({ section: 'Summary' });
    const c = await call(t.ana, 'wiki.get', { pageId: p.id, claims: ['claim-2'] });
    expect(c.bodyMd).toContain('Jitter helps.');
    expect(c.bodyMd).not.toContain('Backoff helps.');
    expect(await codeOf(call(t.ana, 'wiki.get', { pageId: p.id, section: 'Nope' }))).toBe(
      'bad_request',
    );
  });

  it('sourceChanges: a withdrawn cited document shows as document_withdrawn', async () => {
    const t = await team();
    const { document } = await call(t.ana, 'documents.propose', {
      spaceId: t.a,
      url: 'https://docs.example.org/guide',
    });
    await call(t.ana, 'documents.approve', { documentId: document.id });
    const p = await page(
      t,
      { spaceId: t.a },
      'Guide notes',
      `[q](@doc:${document.id}#"some words")`,
    );
    expect((await call(t.ana, 'wiki.get', { pageId: p.id })).sourceChanges).toBeUndefined();
    await call(t.ana, 'documents.withdraw', { documentId: document.id, note: 'outdated' });
    const got = await call(t.ana, 'wiki.get', { pageId: p.id });
    expect(got.sourceChanges).toEqual([
      expect.objectContaining({
        kind: 'document_withdrawn',
        documentId: document.id,
        citations: 1,
      }),
    ]);
  });
});

describe('wiki.list', () => {
  it('pages of a wiki by kind then title, paged, with summaries or bodies', async () => {
    const t = await team();
    await page(t, { spaceId: t.a }, 'Beta', 'B first.\n\nmore');
    await page(t, { spaceId: t.a }, 'Alpha', '# Head\n\nA first.');
    await call(t.ana, 'wiki.upsert', {
      spaceId: t.a,
      kind: 'question',
      title: 'Why?',
      bodyMd: 'x',
    });
    const all = await call(t.ana, 'wiki.list', { spaceId: t.a });
    expect(all.pages.map((p: { title: string }) => p.title)).toEqual(['Alpha', 'Beta', 'Why?']);
    expect(all).toMatchObject({ total: 3, nextOffset: null });
    const one = await call(t.ana, 'wiki.list', {
      spaceId: t.a,
      limit: 1,
      offset: 1,
      include: 'summary',
    });
    expect(one).toMatchObject({
      total: 3,
      nextOffset: 2,
      pages: [{ title: 'Beta', summary: 'B first.' }],
    });
    const q = await call(t.ana, 'wiki.list', { spaceId: t.a, kind: 'question', include: 'body' });
    expect(q.pages).toEqual([expect.objectContaining({ title: 'Why?', bodyMd: 'x' })]);
    expect(await codeOf(call(t.stranger, 'wiki.list', { spaceId: t.a }))).toBe('not_found');
  });

  it('find keeps pages with a matching line and adds their lines', async () => {
    const t = await team();
    await page(t, { spaceId: t.a }, 'Kafka', 'one\nKafka keeps a [[Log]] of records\nthree');
    await page(t, { spaceId: t.a }, 'Other', 'nothing here');
    const out = await call(t.ana, 'wiki.list', { spaceId: t.a, find: 'a log of' });
    expect(out.pages).toEqual([
      expect.objectContaining({
        title: 'Kafka',
        lines: [{ line: 2, markdown: 'Kafka keeps a [[Log]] of records' }],
      }),
    ]);
  });

  it('linksTo lists the pages of this wiki linking a page, a team page included; another space’s page is bad_request', async () => {
    const t = await team();
    const shared = await page(t, { teamId: t.teamId }, 'Shared');
    const fromA = await page(t, { spaceId: t.a }, 'A notes', '[[Shared]]');
    await page(t, { spaceId: t.a }, 'Unrelated', 'x');
    const kafka = await page(t, { spaceId: t.a }, 'Kafka');
    const own = await page(t, { spaceId: t.a }, 'Uses Kafka', '[[Kafka]]');
    expect(
      (await call(t.ana, 'wiki.list', { spaceId: t.a, linksTo: shared.id })).pages.map(
        (p: { id: string }) => p.id,
      ),
    ).toEqual([fromA.id]);
    expect(
      (await call(t.ana, 'wiki.list', { spaceId: t.a, linksTo: kafka.id })).pages.map(
        (p: { id: string }) => p.id,
      ),
    ).toEqual([own.id]);
    const b = await page(t, { spaceId: t.b }, 'In B');
    expect(await codeOf(call(t.ana, 'wiki.list', { spaceId: t.a, linksTo: b.id }))).toBe(
      'bad_request',
    );
  });

  it('citesSession names a recording, which Study on Workers does not have yet: not_found', async () => {
    const t = await team();
    expect(
      await codeOf(call(t.ana, 'wiki.list', { spaceId: t.a, citesSession: 'rec_nothing' })),
    ).toBe('not_found');
  });
});
