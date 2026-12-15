// wiki.move on Workers: a page moves between a space's wiki and its team's, from the object that
// holds it to the destination's (through the outbox). A page id names its object, so the moved
// page gets a new id; [[links]] reach it by name, so they keep resolving.

import { runInDurableObject } from 'cloudflare:test';
import { teamMembers, teams } from '@nrvo/host';
import type { Actor } from '@nrvo/kernel';
import { describe, expect, it } from 'vitest';
import { account, call, codeOf, signUp, spaceObject, teamObject } from './test/helpers.ts';

interface Cast {
  ana: Actor;
  agent: Actor;
  teamId: string;
  a: string;
  b: string;
}

async function cast(): Promise<Cast> {
  const ana = await signUp('ana@study.test');
  const teamId = 'team_move';
  await runInDurableObject(account(), async (obj) => {
    await obj.db.insert(teams).values({ id: teamId, name: 'Move' });
    await obj.db.insert(teamMembers).values({ teamId, userId: ana.user.id, role: 'owner' });
  });
  const { id: a } = await call(ana, 'spaces.create', { teamId, name: 'A' });
  const { id: b } = await call(ana, 'spaces.create', { teamId, name: 'B' });
  const agent: Actor = { ...ana, via: 'mcp', clientName: 'Test Agent' };
  return { ana, agent, teamId, a, b };
}

const save = (c: Cast, where: object, title: string, bodyMd: string, more: object = {}) =>
  call(c.ana, 'wiki.upsert', { ...where, kind: 'concept', title, bodyMd, compact: false, ...more });

const logOf = (c: Cast, spaceId: string) =>
  call(c.ana, 'changes.list', { spaceId, limit: 100 }) as Promise<
    { id: string; entity: string; entityId: string }[]
  >;

describe('wiki.move', () => {
  it('moves a space page to the team wiki: new id, same title, body and aliases; links still resolve', async () => {
    const c = await cast();
    const page = await save(c, { spaceId: c.a }, 'Kafka', 'A log.', { aliases: ['Apache Kafka'] });
    await call(c.ana, 'wiki.patch', { pageId: page.id, append: 'More.' });
    const moved = await call(c.agent, 'wiki.move', { pageId: page.id, teamId: c.teamId }, 'mcp');
    expect(moved.id).not.toBe(page.id);
    expect(moved).toMatchObject({
      title: 'Kafka',
      kind: 'concept',
      revision: 3,
      unresolvedLinks: [],
    });
    expect(await codeOf(call(c.ana, 'wiki.get', { pageId: page.id }))).toBe('not_found');
    const got = await call(c.ana, 'wiki.get', { pageId: moved.id });
    expect(got).toMatchObject({
      teamId: c.teamId,
      showId: null,
      title: 'Kafka',
      aliases: ['Apache Kafka'],
      bodyMd: 'A log.\nMore.',
      revision: 3,
    });
    const revs = await call(c.ana, 'wiki.revisions', { pageId: moved.id });
    expect(revs.map((r: { revision: number }) => r.revision)).toEqual([3, 2, 1]);
    // Space B links it by name, through the team wiki now.
    const notes = await call(
      c.agent,
      'wiki.upsert',
      {
        spaceId: c.b,
        kind: 'concept',
        title: 'Notes',
        bodyMd: '[[Apache Kafka]]',
      },
      'mcp',
    );
    expect(notes.unresolvedLinks).toEqual([]);
    expect(await call(c.ana, 'wiki.get', { spaceId: c.b, title: 'Kafka' })).toMatchObject({
      id: moved.id,
    });
  });

  it('moves a team page into a space (full result unless compact)', async () => {
    const c = await cast();
    const page = await save(c, { teamId: c.teamId }, 'Shared', 'Team body.');
    const moved = await call(c.ana, 'wiki.move', { pageId: page.id, spaceId: c.a });
    expect(moved).toMatchObject({
      showId: c.a,
      teamId: null,
      title: 'Shared',
      bodyMd: 'Team body.',
      revision: 2,
    });
    expect(await call(c.ana, 'wiki.get', { spaceId: c.a, title: 'Shared' })).toMatchObject({
      id: moved.id,
      showId: c.a,
    });
    expect(await codeOf(call(c.ana, 'wiki.get', { pageId: page.id }))).toBe('not_found');
  });

  it('a title taken in the destination is conflict and nothing moves; other refusals', async () => {
    const c = await cast();
    const page = await save(c, { spaceId: c.a }, 'Kafka', 'x');
    await save(c, { teamId: c.teamId }, 'kafka', 'y');
    expect(await codeOf(call(c.ana, 'wiki.move', { pageId: page.id, teamId: c.teamId }))).toBe(
      'conflict',
    );
    expect(await call(c.ana, 'wiki.get', { pageId: page.id })).toMatchObject({ showId: c.a });
    expect(await codeOf(call(c.ana, 'wiki.move', { pageId: page.id, spaceId: c.a }))).toBe(
      'bad_request',
    );
    expect(await codeOf(call(c.ana, 'wiki.move', { pageId: page.id, teamId: 'team_other' }))).toBe(
      'bad_request',
    );
    const hub = await call(c.ana, 'wiki.upsert', {
      spaceId: c.a,
      kind: 'hub',
      title: 'Hub',
      bodyMd: 'x',
    });
    expect(await codeOf(call(c.ana, 'wiki.move', { pageId: hub.id, teamId: c.teamId }))).toBe(
      'bad_request',
    );
    expect(
      await codeOf(call(c.ana, 'wiki.move', { pageId: page.id, spaceId: 'spc_nothing0000000' })),
    ).toBe('not_found');
  });

  it('undo from the source brings the page back and removes the copy', async () => {
    const c = await cast();
    const page = await save(c, { spaceId: c.a }, 'Kafka', 'A log.');
    const moved = await call(c.ana, 'wiki.move', { pageId: page.id, teamId: c.teamId });
    const entry = (await logOf(c, c.a)).find((x) => x.entity === 'wiki_move')!;
    expect(entry.entityId).toBe(page.id);
    await call(c.ana, 'changes.revert', { changeId: entry.id });
    expect(await call(c.ana, 'wiki.get', { pageId: page.id })).toMatchObject({ showId: c.a });
    expect(await codeOf(call(c.ana, 'wiki.get', { pageId: moved.id }))).toBe('not_found');
  });

  it('undo from the source keeps a copy edited since the move (nothing written there is lost)', async () => {
    const c = await cast();
    const page = await save(c, { spaceId: c.a }, 'Kafka', 'A log.');
    const moved = await call(c.ana, 'wiki.move', { pageId: page.id, teamId: c.teamId });
    await call(c.ana, 'wiki.patch', { pageId: moved.id, append: 'Written in the team wiki.' });
    const entry = (await logOf(c, c.a)).find((x) => x.entity === 'wiki_move')!;
    await call(c.ana, 'changes.revert', { changeId: entry.id });
    expect(await call(c.ana, 'wiki.get', { pageId: page.id })).toMatchObject({ showId: c.a });
    expect(await call(c.ana, 'wiki.get', { pageId: moved.id })).toMatchObject({ revision: 3 });
  });

  it('undo from the destination of a team page edited since its move is conflict; nothing changes', async () => {
    const c = await cast();
    const page = await save(c, { teamId: c.teamId }, 'Shared', 'Team body.');
    const moved = await call(c.ana, 'wiki.move', { pageId: page.id, spaceId: c.a });
    await call(c.ana, 'wiki.patch', { pageId: moved.id, append: 'Written in space A.' });
    const entry = (await logOf(c, c.a)).find((x) => x.entity === 'wiki_move_in')!;
    const err = await call(c.ana, 'changes.revert', { changeId: entry.id }).catch((e) => e);
    expect(err.code).toBe('conflict');
    expect(await call(c.ana, 'wiki.get', { pageId: moved.id })).toMatchObject({ revision: 3 });
    expect(await codeOf(call(c.ana, 'wiki.get', { pageId: page.id }))).toBe('not_found');
  });

  it('a page with document citations moves to the team wiki, where they lint as team_page (as on Postgres)', async () => {
    const c = await cast();
    const page = await save(c, { spaceId: c.a }, 'Quoted', '[q](@doc:doc_space.x.y#"some words")');
    const moved = await call(c.ana, 'wiki.move', { pageId: page.id, teamId: c.teamId });
    const lint = await call(c.ana, 'wiki.lint', { teamId: c.teamId });
    expect(lint.study.docCitations).toEqual([
      expect.objectContaining({
        pageId: moved.id,
        items: [expect.objectContaining({ status: 'team_page' })],
      }),
    ]);
  });

  it('the same moveIn delivered twice makes one page', async () => {
    const c = await cast();
    const page = await save(c, { spaceId: c.a }, 'Kafka', 'A log.');
    // Capture the message the source sends, then deliver it again by hand.
    const moved = await call(c.ana, 'wiki.move', { pageId: page.id, teamId: c.teamId });
    const again = {
      newId: moved.id,
      page: { ...page, deletedAt: null },
      revisions: [],
      fromLabel: 'the space “A”',
      moverId: c.ana.user.id,
    };
    const out = await teamObject(c.teamId).wikiSystem(c.teamId, 'wiki.moveIn', {
      ...again,
      teamId: c.teamId,
    });
    expect(out).toMatchObject({ ok: true, data: { created: false } });
    const list = await call(c.ana, 'wiki.list', { teamId: c.teamId });
    expect(list.pages.map((p: { id: string }) => p.id)).toEqual([moved.id]);
    void spaceObject;
  });

  it('a move from the team wiki into a space is undone from that space: the team page comes back', async () => {
    const c = await cast();
    const page = await save(c, { teamId: c.teamId }, 'Shared', 'Team body.');
    const moved = await call(c.ana, 'wiki.move', { pageId: page.id, spaceId: c.a });
    const entry = (await logOf(c, c.a)).find((x) => x.entity === 'wiki_move_in')!;
    await call(c.ana, 'changes.revert', { changeId: entry.id });
    expect(await codeOf(call(c.ana, 'wiki.get', { pageId: moved.id }))).toBe('not_found');
    expect(await call(c.ana, 'wiki.get', { pageId: page.id })).toMatchObject({
      teamId: c.teamId,
      title: 'Shared',
      bodyMd: 'Team body.',
    });
  });

  it('a moved page’s older entries in the source cannot be undone (no resurrected duplicate)', async () => {
    const c = await cast();
    const page = await save(c, { spaceId: c.a }, 'Kafka', 'A log.');
    await call(c.ana, 'wiki.move', { pageId: page.id, teamId: c.teamId });
    const created = (await logOf(c, c.a)).find(
      (x) => x.entity === 'wiki_page' && x.entityId === page.id,
    )!;
    expect(await codeOf(call(c.ana, 'changes.revert', { changeId: created.id }))).toBe('conflict');
  });

  it('moves a long non-Latin page with its history (the message stays under the 2 MB value limit)', async () => {
    const c = await cast();
    const body = (n: number) => `${'知識の庫'.repeat(22_000)} ${n}`;
    const page = await save(c, { spaceId: c.a }, 'Long', body(0));
    for (let n = 1; n < 10; n++)
      await call(c.ana, 'wiki.upsert', {
        pageId: page.id,
        spaceId: c.a,
        kind: 'concept',
        title: 'Long',
        bodyMd: body(n),
      });
    const moved = await call(c.ana, 'wiki.move', {
      pageId: page.id,
      teamId: c.teamId,
      compact: true,
    });
    expect(moved.revision).toBe(11);
    const revs = await call(c.ana, 'wiki.revisions', { pageId: moved.id });
    expect(revs[0].revision).toBe(11);
    expect(revs.length).toBeGreaterThan(1);
  }, 60_000);
});
