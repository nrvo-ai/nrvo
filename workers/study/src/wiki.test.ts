// The knowledge module's wiki on Workers, hosted by Study's space and team objects: writes,
// revisions, undo. Ported from the write cases of packages/knowledge/src/study.ops.test.ts and
// AutoLogger's wiki tests. Reads across the team are in teamIndex.test.ts and wikiRead.test.ts.

import { runInDurableObject } from 'cloudflare:test';
import { teamMembers, teams } from '@nrvo/host';
import type { Actor } from '@nrvo/kernel';
import { wikiLinks, wikiPages } from '@nrvo/knowledge/workers/schema';
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { account, call, codeOf, inSpace, signUp } from './test/helpers.ts';

interface Cast {
  ana: Actor;
  agent: Actor;
  stranger: Actor;
  teamId: string;
  spaceId: string;
}

async function cast(): Promise<Cast> {
  const ana = await signUp('ana@study.test');
  const stranger = await signUp('stranger@study.test');
  const teamId = 'team_wiki';
  await runInDurableObject(account(), async (obj) => {
    await obj.db.insert(teams).values({ id: teamId, name: 'Wiki' });
    await obj.db.insert(teamMembers).values({ teamId, userId: ana.user.id, role: 'owner' });
  });
  const space = await call(ana, 'spaces.create', { teamId, name: 'Wiki space' });
  const agent: Actor = { ...ana, via: 'mcp', clientName: 'Test Agent' };
  return { ana, agent, stranger, teamId, spaceId: space.id };
}

const upsert = (actor: Actor, input: object) =>
  call(actor, 'wiki.upsert', { compact: false, ...input }, actor.via === 'mcp' ? 'mcp' : 'web');

/** The space's change log entries for a page, newest first (through changes.list). */
async function changesOf(c: Cast, pageId: string) {
  const all = await call(c.ana, 'changes.list', { spaceId: c.spaceId, limit: 100 });
  return all.filter((x: { entityId: string }) => x.entityId === pageId);
}

const undo = (c: Cast, changeId: string) => call(c.ana, 'changes.revert', { changeId });

describe('wiki writes', () => {
  it('upsert creates, updates by title, keeps revisions; baseRevision conflicts', async () => {
    const c = await cast();
    const first = await upsert(c.agent, {
      spaceId: c.spaceId,
      kind: 'concept',
      title: 'Kafka',
      bodyMd: 'A log. See [[Topics]].',
    });
    expect(first).toMatchObject({ title: 'Kafka', revision: 1, showId: c.spaceId });
    expect(first.id).toMatch(new RegExp(`^wiki_space\\.${c.spaceId}\\.`));
    // By title (or alias), no pageId: updates that page and keeps its title.
    const second = await upsert(c.agent, {
      spaceId: c.spaceId,
      kind: 'concept',
      title: 'kafka',
      bodyMd: 'A distributed log.',
    });
    expect(second).toMatchObject({ id: first.id, title: 'Kafka', revision: 2 });
    const revs = await call(c.ana, 'wiki.revisions', { pageId: first.id });
    expect(revs.map((r: { revision: number }) => r.revision)).toEqual([2, 1]);
    expect(revs[0]).toMatchObject({ via: 'mcp', author: { id: c.ana.user.id, name: 'ana' } });
    expect(
      await codeOf(
        upsert(c.agent, {
          spaceId: c.spaceId,
          pageId: first.id,
          kind: 'concept',
          title: 'Kafka',
          bodyMd: 'stale',
          baseRevision: 1,
        }),
      ),
    ).toBe('conflict');
    expect(await codeOf(call(c.stranger, 'wiki.revisions', { pageId: first.id }))).toBe(
      'not_found',
    );
    expect(
      await codeOf(
        upsert(c.stranger, { spaceId: c.spaceId, kind: 'concept', title: 'X', bodyMd: '' }),
      ),
    ).toBe('not_found');
  });

  it('compact output (the agent default) lists unresolved links', async () => {
    const c = await cast();
    await upsert(c.agent, { spaceId: c.spaceId, kind: 'concept', title: 'Topics', bodyMd: '' });
    const out = await call(
      c.agent,
      'wiki.upsert',
      { spaceId: c.spaceId, kind: 'concept', title: 'Kafka', bodyMd: '[[Topics]] and [[Nowhere]]' },
      'mcp',
    );
    expect(out).toMatchObject({ title: 'Kafka', revision: 1, unresolvedLinks: ['Nowhere'] });
    expect(out.bodyMd).toBeUndefined();
  });

  it('create: true refuses an existing title or alias with conflict', async () => {
    const c = await cast();
    await upsert(c.agent, {
      spaceId: c.spaceId,
      kind: 'concept',
      title: 'Kafka',
      aliases: ['Apache Kafka'],
      bodyMd: 'x',
    });
    for (const title of ['Kafka', 'apache kafka'])
      expect(
        await codeOf(
          upsert(c.agent, {
            spaceId: c.spaceId,
            kind: 'concept',
            title,
            bodyMd: 'y',
            create: true,
          }),
        ),
      ).toBe('conflict');
  });

  it('an alias another page already has is refused with conflict', async () => {
    const c = await cast();
    await upsert(c.agent, { spaceId: c.spaceId, kind: 'concept', title: 'Kafka', bodyMd: '' });
    expect(
      await codeOf(
        upsert(c.agent, {
          spaceId: c.spaceId,
          kind: 'concept',
          title: 'Pulsar',
          aliases: ['Kafka'],
          bodyMd: '',
        }),
      ),
    ).toBe('conflict');
  });

  it('patch: find/replace and append; a find matching twice is bad_request', async () => {
    const c = await cast();
    const p = await upsert(c.agent, {
      spaceId: c.spaceId,
      kind: 'concept',
      title: 'Kafka',
      bodyMd: 'one two two',
    });
    const out = await call(
      c.agent,
      'wiki.patch',
      { pageId: p.id, edits: [{ find: 'one', replace: 'ONE' }], append: 'three' },
      'mcp',
    );
    expect(out).toMatchObject({ id: p.id, revision: 2 });
    const [row] = await inSpace(c.spaceId, (db) =>
      db.select().from(wikiPages).where(eq(wikiPages.id, p.id)),
    );
    expect(row!.bodyMd).toBe('ONE two two\nthree');
    expect(
      await codeOf(
        call(
          c.agent,
          'wiki.patch',
          { pageId: p.id, edits: [{ find: 'two', replace: '2' }] },
          'mcp',
        ),
      ),
    ).toBe('bad_request');
    const all = await call(
      c.agent,
      'wiki.patch',
      { pageId: p.id, edits: [{ find: 'two', replace: '2', all: true }], compact: false },
      'mcp',
    );
    expect(all).toMatchObject({ revision: 3 });
  });

  it('delete then changes.revert brings the page back with its links', async () => {
    const c = await cast();
    const p = await upsert(c.ana, {
      spaceId: c.spaceId,
      kind: 'concept',
      title: 'Kafka',
      bodyMd: 'See [[Topics]].',
    });
    expect(await call(c.ana, 'wiki.delete', { pageId: p.id })).toEqual({ deleted: true });
    expect(await codeOf(call(c.ana, 'wiki.revisions', { pageId: p.id }))).toBe('not_found');
    const [del] = await changesOf(c, p.id);
    expect(del).toMatchObject({ entity: 'wiki_page', op: 'wiki.delete' });
    await undo(c, del.id);
    expect(await call(c.ana, 'wiki.revisions', { pageId: p.id })).toHaveLength(1);
    const links = await inSpace(c.spaceId, (db) =>
      db.select().from(wikiLinks).where(eq(wikiLinks.fromPageId, p.id)),
    );
    expect(links.map((l) => l.targetNorm)).toEqual(['topics']);
  });

  it('undoing an edit puts the old body and its links back', async () => {
    const c = await cast();
    const p = await upsert(c.ana, {
      spaceId: c.spaceId,
      kind: 'concept',
      title: 'Kafka',
      bodyMd: '[[Old]]',
    });
    await upsert(c.ana, {
      spaceId: c.spaceId,
      pageId: p.id,
      kind: 'concept',
      title: 'Kafka',
      bodyMd: '[[New]]',
    });
    const [edit] = await changesOf(c, p.id);
    await undo(c, edit.id);
    const links = await inSpace(c.spaceId, (db) =>
      db.select().from(wikiLinks).where(eq(wikiLinks.fromPageId, p.id)),
    );
    expect(links.map((l) => l.targetNorm)).toEqual(['old']);
  });

  it('restore (web only) writes a new revision from an old one', async () => {
    const c = await cast();
    const p = await upsert(c.ana, {
      spaceId: c.spaceId,
      kind: 'concept',
      title: 'Kafka',
      bodyMd: 'v1',
    });
    await upsert(c.ana, {
      spaceId: c.spaceId,
      pageId: p.id,
      kind: 'concept',
      title: 'Kafka',
      bodyMd: 'v2',
    });
    expect(
      await codeOf(call(c.agent, 'wiki.restore', { pageId: p.id, revision: 1 }, 'mcp')),
    ).not.toBe('ok');
    const out = await call(c.ana, 'wiki.restore', { pageId: p.id, revision: 1 });
    expect(out).toMatchObject({ revision: 3, bodyMd: 'v1' });
  });

  it('merge: the merged page is deleted, its names become aliases; undo both entries restores both', async () => {
    const c = await cast();
    const keep = await upsert(c.ana, {
      spaceId: c.spaceId,
      kind: 'concept',
      title: 'Kafka',
      bodyMd: 'a',
    });
    const gone = await upsert(c.ana, {
      spaceId: c.spaceId,
      kind: 'concept',
      title: 'Apache Kafka',
      aliases: ['AK'],
      bodyMd: 'b',
    });
    const out = await call(c.ana, 'wiki.merge', {
      pageId: keep.id,
      mergePageId: gone.id,
      bodyMd: 'a and b',
    });
    expect(out).toMatchObject({
      id: keep.id,
      aliases: ['Apache Kafka', 'AK'],
      merged: { pageId: gone.id, title: 'Apache Kafka' },
      aliasesAdded: ['Apache Kafka', 'AK'],
    });
    expect(await codeOf(call(c.ana, 'wiki.revisions', { pageId: gone.id }))).toBe('not_found');
    const [keepEdit] = await changesOf(c, keep.id);
    await undo(c, keepEdit.id);
    const [goneDel] = await changesOf(c, gone.id);
    await undo(c, goneDel.id);
    const rows = await inSpace(c.spaceId, (db) => db.select().from(wikiPages));
    const byId = new Map(rows.map((r) => [r.id, r]));
    expect(byId.get(keep.id)).toMatchObject({ aliases: [], bodyMd: 'a', deletedAt: null });
    expect(byId.get(gone.id)).toMatchObject({ title: 'Apache Kafka', deletedAt: null });
  });

  it('createUpload answers unavailable; a stranger gets not_found', async () => {
    const c = await cast();
    expect(await codeOf(call(c.agent, 'wiki.createUpload', { spaceId: c.spaceId }, 'mcp'))).toBe(
      'unavailable',
    );
    expect(
      await codeOf(
        call({ ...c.stranger, via: 'mcp' }, 'wiki.createUpload', { spaceId: c.spaceId }, 'mcp'),
      ),
    ).toBe('not_found');
  });

  it('the team wiki: a member writes a team page; a space page may not take its title', async () => {
    const c = await cast();
    const team = await upsert(c.ana, {
      teamId: c.teamId,
      kind: 'concept',
      title: 'Kafka',
      bodyMd: 't',
    });
    expect(team.id).toMatch(new RegExp(`^wiki_team\\.${c.teamId}\\.`));
    expect(team).toMatchObject({ teamId: c.teamId, showId: null });
    expect(
      await codeOf(
        upsert(c.ana, { spaceId: c.spaceId, kind: 'concept', title: 'Kafka', bodyMd: 's' }),
      ),
    ).toBe('conflict');
    expect(
      await codeOf(
        upsert(c.stranger, { teamId: c.teamId, kind: 'concept', title: 'Y', bodyMd: '' }),
      ),
    ).toBe('not_found');
  });

  it('a 100,000-character body with 300 links, citations and claims saves', async () => {
    const c = await cast();
    const items = Array.from(
      { length: 300 },
      (_, i) =>
        `- Claim ${i} about [[Page ${i}]] [quote ${i}](@doc:doc_space.${c.spaceId}.x${i}#"quoted text ${i}") [t](@rec_x${i}:${i}-${i + 5})`,
    );
    let body = `## Summary\n\nBig page.\n\n## Claims\n\n${items.join('\n')}\n\n## Notes\n\n`;
    body += 'filler text. '.repeat(Math.ceil((99_000 - body.length) / 13));
    body = body.slice(0, 99_999);
    expect(body.length).toBeGreaterThan(95_000);
    const out = await call(
      c.agent,
      'wiki.upsert',
      { spaceId: c.spaceId, kind: 'practice', title: 'Big', bodyMd: body },
      'mcp',
    );
    expect(out).toMatchObject({ title: 'Big', revision: 1 });
    const links = await inSpace(c.spaceId, (db) =>
      db.select().from(wikiLinks).where(eq(wikiLinks.fromPageId, out.id)),
    );
    expect(links).toHaveLength(300);
  });
});
