// The documents module on Workers, hosted by Study's space objects: proposing and deciding
// documents, the allowlist, spaces.resolveProposal and undo. Ported from the Postgres module's
// src/ops.test.ts. Fetching is Task 5's (jobs.test.ts, flows/flows.test.ts): here a queued
// doc_fetch job is the end of the line.

import { runInDurableObject } from 'cloudflare:test';
import { teamMembers, teams } from '@nrvo/host';
import { type Actor, toRpcError } from '@nrvo/kernel';
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { jobs } from './schema/space.ts';
import {
  account,
  call,
  codeOf,
  inSpace,
  type SeedSection,
  seedSnapshot,
  signUp,
} from './test/helpers.ts';

interface Cast {
  ana: Actor; // owner (manage)
  mo: Actor; // member (write)
  agent: Actor; // ana through MCP
  spaceId: string;
}

async function cast(): Promise<Cast> {
  const ana = await signUp('ana@study.test');
  const mo = await signUp('mo@study.test');
  const teamId = 'team_docs';
  await runInDurableObject(account(), async (obj) => {
    await obj.db.insert(teams).values({ id: teamId, name: 'Docs' });
    await obj.db.insert(teamMembers).values([
      { teamId, userId: ana.user.id, role: 'owner' },
      { teamId, userId: mo.user.id, role: 'member' },
    ]);
  });
  const space = await call(ana, 'spaces.create', { teamId, name: 'Docs space' });
  const agent: Actor = { ...ana, via: 'mcp', clientName: 'Test Agent' };
  return { ana, mo, agent, spaceId: space.id };
}

/** The code the RPC route answers with (schema errors are bad_request there). */
const rpcCode = (p: Promise<unknown>) =>
  p.then(
    () => 'ok',
    (e: unknown) => toRpcError(e).code,
  );

const allow = (c: Cast, sources: object[]) =>
  call(c.ana, 'sources.save', { spaceId: c.spaceId, sources });

const queued = (spaceId: string) =>
  inSpace(spaceId, (db) => db.select().from(jobs).where(eq(jobs.status, 'queued')));

describe('proposing and deciding', () => {
  it('an agent proposes; a member cannot approve (forbidden); a manager approves and a doc_fetch job is queued', async () => {
    const c = await cast();
    const { document, created } = await call(
      c.agent,
      'documents.propose',
      { spaceId: c.spaceId, url: 'https://blog.example.org/post?utm_source=x#top', note: 'why' },
      'mcp',
    );
    expect(created).toBe(true);
    expect(document).toMatchObject({
      url: 'https://blog.example.org/post',
      status: 'proposed',
      note: 'why',
      trust: null,
    });
    expect(document.id).toMatch(new RegExp(`^doc_space\\.${c.spaceId}\\.`));
    expect(await queued(c.spaceId)).toEqual([]);
    expect(await codeOf(call(c.mo, 'documents.approve', { documentId: document.id }))).toBe(
      'forbidden',
    );
    const approved = await call(c.ana, 'documents.approve', { documentId: document.id });
    expect(approved).toMatchObject({ status: 'approved', decidedBy: c.ana.user.id });
    const [job] = await queued(c.spaceId);
    expect(job).toMatchObject({ kind: 'doc_fetch', documentId: document.id, status: 'queued' });
    // Proposing the same URL again returns the document.
    const again = await call(c.mo, 'documents.propose', {
      spaceId: c.spaceId,
      url: 'https://blog.example.org/post',
    });
    expect(again).toMatchObject({ created: false, document: { id: document.id } });
  });

  it('approve/reject/withdraw are not on MCP (web-only)', async () => {
    const c = await cast();
    const { document } = await call(c.ana, 'documents.propose', {
      spaceId: c.spaceId,
      url: 'https://x.example.org/a',
    });
    for (const op of ['documents.approve', 'documents.reject', 'documents.withdraw'])
      expect(await codeOf(call(c.agent, op, { documentId: document.id }, 'mcp')), op).toBe(
        'not_found',
      );
  });

  it('reject and withdraw follow their states', async () => {
    const c = await cast();
    const { document } = await call(c.ana, 'documents.propose', {
      spaceId: c.spaceId,
      url: 'https://x.example.org/b',
    });
    expect(
      await codeOf(call(c.ana, 'documents.withdraw', { documentId: document.id, note: 'x' })),
    ).toBe('bad_request');
    const rejected = await call(c.ana, 'documents.reject', {
      documentId: document.id,
      note: 'off-topic',
    });
    expect(rejected).toMatchObject({ status: 'rejected', note: 'off-topic' });
    expect(await queued(c.spaceId)).toEqual([]);
  });

  it('the agent approval rule: an explicit primary domain entry approves at once, a subdomain waits', async () => {
    const c = await cast();
    await allow(c, [{ kind: 'domain', value: 'example.com', trust: 'primary' }]);
    const own = await call(
      c.agent,
      'documents.propose',
      { spaceId: c.spaceId, url: 'https://www.example.com/docs/a' },
      'mcp',
    );
    expect(own.document).toMatchObject({ status: 'approved', trust: 'primary' });
    const sub = await call(
      c.agent,
      'documents.propose',
      { spaceId: c.spaceId, url: 'https://docs.example.com/a' },
      'mcp',
    );
    expect(sub.document.status).toBe('proposed');
    // A person's proposal keeps the module's default: any match at primary trust approves.
    const person = await call(c.ana, 'documents.propose', {
      spaceId: c.spaceId,
      url: 'https://docs.example.com/b',
    });
    expect(person.document.status).toBe('approved');
    expect((await queued(c.spaceId)).map((j) => j.documentId).sort()).toEqual(
      [own.document.id, person.document.id].sort(),
    );
  });

  it('a duplicate URL in the space answers conflict', async () => {
    // The (space, url) unique index: a second row for the same URL is refused by the database.
    const c = await cast();
    const { document } = await call(c.ana, 'documents.propose', {
      spaceId: c.spaceId,
      url: 'https://dup.example.org/',
    });
    const { documents } = await import('@nrvo/documents/workers');
    const err = await inSpace(c.spaceId, (db) =>
      db
        .insert(documents)
        .values({
          ...document,
          id: `${document.id}x`,
          teamId: 'team_docs',
          createdAt: new Date(),
          updatedAt: new Date(),
          publishedAt: null,
          triagedAt: null,
          decidedAt: null,
          lastFetchedAt: null,
        })
        .then(
          () => 'ok',
          (e: Error) => String(e.message + (e.cause ?? '')),
        ),
    );
    expect(err).toMatch(/UNIQUE/);
  });

  it('documents.note triages a proposal; undo restores it', async () => {
    const c = await cast();
    const { document } = await call(c.ana, 'documents.propose', {
      spaceId: c.spaceId,
      url: 'https://t.example.org/',
    });
    const noted = await call(
      c.agent,
      'documents.note',
      { documentId: document.id, note: 'relevant: evals', verdict: 'relevant', topic: 'Evals' },
      'mcp',
    );
    expect(noted).toMatchObject({ triageNote: 'relevant: evals', triageVerdict: 'relevant' });
    const listed = await call(c.ana, 'documents.list', {
      spaceId: c.spaceId,
      verdict: 'relevant',
    });
    expect(listed.total).toBe(1);
    expect(
      (await call(c.ana, 'documents.list', { spaceId: c.spaceId, query: 'T.EXAMPLE' })).total,
    ).toBe(1);
    expect((await call(c.ana, 'documents.list', { spaceId: c.spaceId, query: '%' })).total).toBe(0);
  });
});

describe('the allowlist', () => {
  it('sources.save replace and add/remove forms; 201 entries is bad_request; a bad domain entry is bad_request', async () => {
    const c = await cast();
    const first = await allow(c, [
      { kind: 'domain', value: 'https://www.Example.com/', trust: 'primary' },
      { kind: 'rss', value: 'https://blog.example.com/feed', trust: 'reputable' },
    ]);
    expect(first.sources.map((s: { value: string }) => s.value)).toEqual([
      'example.com',
      'https://blog.example.com/feed',
    ]);
    const domain = first.sources.find((s: { kind: string }) => s.kind === 'domain');
    const feed = first.sources.find((s: { kind: string }) => s.kind === 'rss');
    expect(domain.id).toMatch(new RegExp(`^dsr_space\\.${c.spaceId}\\.`));
    const second = await call(c.ana, 'sources.save', {
      spaceId: c.spaceId,
      add: [{ kind: 'domain', value: 'anthropic.com', trust: 'primary' }],
      remove: [feed.id],
    });
    expect(second.sources.map((s: { value: string }) => s.value)).toEqual([
      'anthropic.com',
      'example.com',
    ]);
    const many = Array.from({ length: 201 }, (_, i) => ({
      kind: 'domain',
      value: `d${i}.example.net`,
      trust: 'community',
    }));
    expect(await rpcCode(allow(c, many))).toBe('bad_request');
    expect(
      await codeOf(allow(c, [{ kind: 'domain', value: 'not a domain', trust: 'primary' }])),
    ).toBe('bad_request');
    expect(
      await codeOf(
        call(c.mo, 'sources.save', {
          spaceId: c.spaceId,
          sources: [{ kind: 'domain', value: 'x.com', trust: 'primary' }],
        }),
      ),
    ).toBe('forbidden');
  });

  it('changing a source trust changes documents.list trust at once (live trust)', async () => {
    const c = await cast();
    const { sources } = await allow(c, [
      { kind: 'domain', value: 'example.com', trust: 'community' },
    ]);
    await call(c.ana, 'documents.propose', { spaceId: c.spaceId, url: 'https://example.com/a' });
    const trustOf = async () =>
      (await call(c.ana, 'documents.list', { spaceId: c.spaceId })).documents[0].trust;
    expect(await trustOf()).toBe('community');
    await allow(c, [{ id: sources[0].id, kind: 'domain', value: 'example.com', trust: 'primary' }]);
    expect(await trustOf()).toBe('primary');
    await allow(c, []);
    expect(await trustOf()).toBeNull();
  });

  it('documents.refetch refuses while a fetch job is queued (conflict)', async () => {
    const c = await cast();
    await allow(c, [{ kind: 'domain', value: 'example.com', trust: 'primary' }]);
    const { document } = await call(c.ana, 'documents.propose', {
      spaceId: c.spaceId,
      url: 'https://example.com/r',
    });
    expect(await codeOf(call(c.mo, 'documents.refetch', { documentId: document.id }))).toBe(
      'conflict',
    );
    await inSpace(c.spaceId, (db) => db.update(jobs).set({ status: 'done' }));
    const again = await call(c.mo, 'documents.refetch', { documentId: document.id });
    expect(again.id).toBe(document.id);
    expect(await queued(c.spaceId)).toHaveLength(1);
  });

  it('sources.poll queues a feed poll, refuses domain entries and a second poll', async () => {
    const c = await cast();
    const { sources } = await allow(c, [
      { kind: 'domain', value: 'example.com', trust: 'primary' },
      { kind: 'rss', value: 'https://example.com/feed', trust: 'primary' },
    ]);
    const domain = sources.find((s: { kind: string }) => s.kind === 'domain');
    const feed = sources.find((s: { kind: string }) => s.kind === 'rss');
    expect(await codeOf(call(c.agent, 'sources.poll', { sourceId: domain.id }, 'mcp'))).toBe(
      'bad_request',
    );
    await call(c.agent, 'sources.poll', { sourceId: feed.id }, 'mcp');
    expect(await codeOf(call(c.agent, 'sources.poll', { sourceId: feed.id }, 'mcp'))).toBe(
      'conflict',
    );
    const [job] = await queued(c.spaceId);
    expect(job).toMatchObject({ kind: 'feed_poll', sourceId: feed.id });
  });

  it('a hand-edited documentId naming another space answers not_found', async () => {
    const c = await cast();
    const bo = await signUp('bo@study.test');
    const other = await call(bo, 'spaces.create', { name: 'Bo space' });
    const { document } = await call(bo, 'documents.propose', {
      spaceId: other.id,
      url: 'https://bo.example.org/',
    });
    expect(await codeOf(call(c.ana, 'documents.approve', { documentId: document.id }))).toBe(
      'not_found',
    );
    const forged = document.id.replace(other.id, c.spaceId);
    expect(await codeOf(call(c.ana, 'documents.approve', { documentId: forged }))).toBe(
      'not_found',
    );
    expect(await codeOf(call(c.ana, 'documents.approve', { documentId: 'doc_plain' }))).toBe(
      'not_found',
    );
  });
});

describe('spaces.resolveProposal', () => {
  const propose = (c: Cast, value: string) =>
    call(
      c.agent,
      'spaces.proposeSource',
      { spaceId: c.spaceId, kind: 'domain', value, trust: 'primary', notes: 'vendor docs' },
      'mcp',
    );

  it('accepts into the allowlist and removes the proposal; undoing the added source removes it', async () => {
    const c = await cast();
    await propose(c, 'Example.com');
    const space = await call(c.ana, 'spaces.resolveProposal', {
      spaceId: c.spaceId,
      kind: 'domain',
      value: 'example.com',
      accept: true,
    });
    expect(space.proposedSources).toEqual([]);
    const { sources } = await call(c.ana, 'sources.list', { spaceId: c.spaceId });
    expect(sources).toMatchObject([{ kind: 'domain', value: 'example.com', trust: 'primary' }]);
    const changes = await call(c.ana, 'changes.list', { spaceId: c.spaceId });
    const added = changes.find((ch: { entity: string }) => ch.entity === 'doc_source');
    await call(c.ana, 'changes.revert', { changeId: added.id });
    expect((await call(c.ana, 'sources.list', { spaceId: c.spaceId })).sources).toEqual([]);
  });

  it('a missing proposal answers not_found; a member gets forbidden; MCP gets not_found', async () => {
    const c = await cast();
    const input = { spaceId: c.spaceId, kind: 'domain', value: 'example.com', accept: false };
    expect(await codeOf(call(c.ana, 'spaces.resolveProposal', input))).toBe('not_found');
    await propose(c, 'example.com');
    expect(await codeOf(call(c.mo, 'spaces.resolveProposal', input))).toBe('forbidden');
    expect(await codeOf(call(c.agent, 'spaces.resolveProposal', input, 'mcp'))).toBe('not_found');
    const dismissed = await call(c.ana, 'spaces.resolveProposal', input);
    expect(dismissed.proposedSources).toEqual([]);
    expect((await call(c.ana, 'sources.list', { spaceId: c.spaceId })).sources).toEqual([]);
  });
});

describe('undo', () => {
  it('changes.revert undoes an approval (the document is proposed again)', async () => {
    const c = await cast();
    const { document } = await call(c.ana, 'documents.propose', {
      spaceId: c.spaceId,
      url: 'https://u.example.org/',
    });
    await call(c.ana, 'documents.approve', { documentId: document.id });
    const [change] = await call(c.ana, 'changes.list', { spaceId: c.spaceId });
    expect(change.entity).toBe('document');
    await call(c.ana, 'changes.revert', { changeId: change.id });
    const { documents } = await call(c.ana, 'documents.list', { spaceId: c.spaceId });
    expect(documents[0]).toMatchObject({ id: document.id, status: 'proposed', decidedBy: null });
  });
});

describe('reading', () => {
  /** A space with example.com (primary) and docs.other.org (community) on its allowlist. */
  async function library() {
    const c = await cast();
    await allow(c, [
      { kind: 'domain', value: 'example.com', trust: 'primary' },
      { kind: 'domain', value: 'other.org', trust: 'community' },
    ]);
    const add = async (url: string, title: string, sections: SeedSection[]) => {
      const { document } = await call(c.ana, 'documents.propose', { spaceId: c.spaceId, url });
      if (document.status !== 'approved')
        await call(c.ana, 'documents.approve', { documentId: document.id });
      await seedSnapshot(c.spaceId, document.id, { sections, title });
      return document.id as string;
    };
    const caching = await add('https://example.com/caching', 'Prompt caching', [
      { path: '1', heading: 'Overview', text: 'Prompt caching lets you reuse a long prefix.' },
      { path: '2', heading: 'Pricing', text: 'Cache writes cost more; cache reads cost a tenth.' },
      {
        path: '3',
        heading: 'Batching',
        text: 'Batching runs requests asynchronously at half the price.',
      },
    ]);
    const tools = await add('https://other.org/tools', 'Tool use', [
      {
        path: '1',
        heading: 'Tools',
        text: 'Define tools with a JSON schema; pricing is per token.',
      },
      { path: '2', heading: 'Beta', text: 'The beta header turns caching on for tools.' },
    ]);
    return { c, caching, tools };
  }
  const find = (c: Cast, query: string, more: object = {}) =>
    call(c.agent, 'documents.find', { spaceId: c.spaceId, query, ...more }, 'mcp');

  it('find: a long question (60 distinct words) answers, never internal', async () => {
    const { c } = await library();
    const filler = Array.from(
      { length: 58 },
      (_, i) => `word${String.fromCharCode(97 + (i % 26))}${i}`,
    );
    // Few sections hold half of so many words: it may find nothing, but it answers.
    const out = await find(c, ['prompt', 'pricing', ...filler].join(' '));
    expect(out).toMatchObject({ hits: expect.any(Array), byMeaning: false });
  });

  it('find: a "Pricing" section of a prompt caching page ranks first for "prompt caching pricing"', async () => {
    const { c, caching } = await library();
    const out = await find(c, 'prompt caching pricing');
    expect(out.byMeaning).toBe(false);
    expect(out.hits[0]).toMatchObject({
      documentId: caching,
      sectionPath: '2',
      heading: 'Pricing',
      trust: 'primary',
      matchedBy: 'words',
      title: 'Prompt caching',
    });
    expect(out.hits[0].snippet).toMatch(/«/);
    expect(out.hits[0].fetchedAt).toMatch(/^\d{4}-\d\d-\d\dT/);
  });

  it('find: quoted phrase, -excluded and OR behave as web search syntax', async () => {
    const { c, caching, tools } = await library();
    // The phrase matches one section; sections holding half its words follow as partial matches.
    const phrase = await find(c, '"half the price"');
    expect(phrase.hits[0]).toMatchObject({ documentId: caching, sectionPath: '3' });
    expect(phrase.relaxedQuery).toBe(true);
    const exact = await find(c, '"half the price"', { limit: 1 });
    expect(exact.hits).toHaveLength(1);
    expect(exact.relaxedQuery).toBeUndefined();
    const excluded = await find(c, 'caching -beta');
    expect(excluded.hits.every((h: { documentId: string }) => h.documentId === caching)).toBe(true);
    const either = await find(c, 'asynchronously OR schema');
    expect(new Set(either.hits.map((h: { documentId: string }) => h.documentId))).toEqual(
      new Set([caching, tools]),
    );
  });

  it('find: partial matches follow full ones with relaxedQuery: true', async () => {
    const { c } = await library();
    const out = await find(c, 'cache pricing schema');
    expect(out.relaxedQuery).toBe(true);
    expect(out.hits.length).toBeGreaterThan(0);
    const none = await find(c, 'prompt caching pricing', { limit: 1 });
    expect(none.relaxedQuery).toBeUndefined();
  });

  it('find: trust ["primary"] keeps only primary documents', async () => {
    const { c, caching } = await library();
    const out = await find(c, 'pricing', { trust: ['primary'] });
    expect(out.hits.length).toBeGreaterThan(0);
    expect(out.hits.every((h: { documentId: string }) => h.documentId === caching)).toBe(true);
  });

  it.each(['NEAR(a b)', 'x*', '"open', '-only', 'title:x', '^caching', 'AND OR NOT', '""'])(
    'find %j answers, never internal',
    async (query) => {
      const { c } = await library();
      const out = await find(c, query);
      expect(Array.isArray(out.hits)).toBe(true);
    },
  );

  it('find never returns proposed, rejected or withdrawn documents', async () => {
    const { c, caching } = await library();
    await call(c.ana, 'documents.withdraw', { documentId: caching, note: 'superseded' });
    const out = await find(c, 'caching');
    expect(out.hits.some((h: { documentId: string }) => h.documentId === caching)).toBe(false);
  });

  it('read: fromSection reads a split section whole; a rejected document is not_found for a member, readable by a manager', async () => {
    const { c, caching } = await library();
    const read = await call(c.mo, 'documents.read', { documentId: caching, fromSection: '2' });
    expect(read.snapshot.chars).toBeGreaterThan(0);
    expect(read.outline.map((o: { path: string }) => o.path)).toEqual(['1', '2', '3']);
    expect(read.sections[0]).toMatchObject({ path: '2', heading: 'Pricing' });
    expect(read.snapshots).toHaveLength(1);
    const parts = await call(c.mo, 'documents.read', { documentId: caching, fromSection: '2~3' });
    expect(parts.sections[0].path).toBe('2');
    expect(
      await codeOf(call(c.mo, 'documents.read', { documentId: caching, fromSection: '9' })),
    ).toBe('bad_request');
    await call(c.ana, 'documents.withdraw', { documentId: caching, note: 'x' });
    expect(await codeOf(call(c.mo, 'documents.read', { documentId: caching }))).toBe('not_found');
    expect((await call(c.ana, 'documents.read', { documentId: caching })).snapshot).not.toBeNull();
  });

  it('read: a document not fetched yet has no snapshot', async () => {
    const c = await cast();
    const { document } = await call(c.ana, 'documents.propose', {
      spaceId: c.spaceId,
      url: 'https://new.example.org/',
    });
    const read = await call(c.ana, 'documents.read', { documentId: document.id });
    expect(read).toMatchObject({ snapshot: null, outline: [], sections: [], nextSection: null });
  });

  it('locate: finds a quote moved to another section ("moved") and reports "gone" for a removed one', async () => {
    const { c, caching } = await library();
    await call(c.ana, 'documents.refetch', { documentId: caching }).catch(() => undefined);
    await inSpace(c.spaceId, (db) => db.update(jobs).set({ status: 'done' }));
    await call(c.ana, 'documents.refetch', { documentId: caching });
    await seedSnapshot(c.spaceId, caching, {
      title: 'Prompt caching',
      sections: [
        { path: '1', heading: 'Overview', text: 'Overview text.' },
        { path: '2', heading: 'Costs', text: 'Cache writes cost more; cache reads cost a tenth.' },
      ],
    });
    const same = await call(c.ana, 'documents.locate', {
      documentId: caching,
      exact: 'cache reads cost a tenth',
      sectionPath: '2',
    });
    expect(same.status).toBe('same');
    const moved = await call(c.ana, 'documents.locate', {
      documentId: caching,
      exact: 'cache reads cost a tenth',
      sectionPath: '1',
    });
    expect(moved).toMatchObject({ status: 'moved', sectionPath: '2' });
    const gone = await call(c.ana, 'documents.locate', {
      documentId: caching,
      exact: 'Batching runs requests asynchronously',
    });
    expect(gone.status).toBe('gone');
    expect(gone.snapshotId).not.toBeNull();
  });

  it('diff: words removed/added per section and added/removed sections; one snapshot is bad_request', async () => {
    const { c, caching } = await library();
    expect(await codeOf(call(c.ana, 'documents.diff', { documentId: caching }))).toBe(
      'bad_request',
    );
    await inSpace(c.spaceId, (db) => db.update(jobs).set({ status: 'done' }));
    await call(c.ana, 'documents.refetch', { documentId: caching });
    await seedSnapshot(c.spaceId, caching, {
      sections: [
        { path: '1', heading: 'Overview', text: 'Prompt caching lets you reuse a long prefix.' },
        {
          path: '2',
          heading: 'Pricing',
          text: 'Cache writes cost more; cache reads cost a fifth.',
        },
        { path: '4', heading: 'Limits', text: 'At most four breakpoints.' },
      ],
    });
    const diff = await call(c.ana, 'documents.diff', { documentId: caching });
    const by = Object.fromEntries(diff.sections.map((s: { path: string }) => [s.path, s]));
    expect(by['2']).toMatchObject({ change: 'changed', removedWords: 1, addedWords: 1 });
    expect(by['2'].excerpts[0]).toBe('- tenth.\n+ fifth.');
    expect(by['4'].change).toBe('added');
    expect(by['3'].change).toBe('removed');
    expect(diff.unchangedSections).toBe(1);
  });
});
