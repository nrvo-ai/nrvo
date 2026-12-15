// The documents ops and jobs against real Postgres, a fake host and a local fixture server.

import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  type Actor,
  configureEmbeddings,
  executeOp,
  type OpInput,
  type OpName,
  type Surface,
} from '@nrvo/kernel-pg';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  db,
  grant,
  host,
  makeActor,
  published,
  queued,
  resetDb,
  setupDb,
  sqlClient,
} from '../test/db.ts';
import {
  type FixtureServer,
  fakeResolver,
  fixtureOnly,
  startFixtureServer,
} from '../test/server.ts';
import { reanchor, resolveQuote } from './anchors.ts';
import { configureDocuments } from './config.ts';
import { dueFeeds, runDocFetch, runFeedPoll } from './jobs.ts';
import { embedDocSections } from './meaning.ts';
import { waitForHostSlot } from './rateLimit.ts';
import { clearRobotsCache } from './robots.ts';
import { docSections, docSources, documents, feedItems } from './schema.ts';

const fixture = (name: string) =>
  readFileSync(new URL(`../test/fixtures/${name}`, import.meta.url));

let srv: FixtureServer;
beforeAll(async () => {
  await setupDb();
  srv = await startFixtureServer();
});
afterAll(async () => {
  await srv.close();
  await sqlClient.end();
});
beforeEach(async () => {
  await resetDb();
  srv.routes.clear();
  clearRobotsCache();
});

const call = <N extends OpName>(
  actor: Actor,
  name: N,
  input: OpInput<N>,
  surface: Surface = 'web',
) => executeOp(name, input, actor, surface);

async function codeOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    return (e as { code?: string }).code ?? (e as Error).message;
  }
  return 'ok';
}

async function spaceWithAllowlist() {
  const owner = await makeActor();
  grant('spc_1', owner, 'manage');
  await call(owner, 'sources.save', {
    spaceId: 'spc_1',
    sources: [
      { kind: 'domain', value: 'https://www.docs.test/', trust: 'primary' },
      { kind: 'domain', value: 'community.test', trust: 'community' },
      { kind: 'rss', value: srv.url('docs.test', '/feed.xml'), trust: 'primary' },
    ],
  });
  return owner;
}

describe('permissions', () => {
  it('hides spaces from strangers and limits each level', async () => {
    const owner = await spaceWithAllowlist();
    const stranger = await makeActor();
    const reader = await makeActor();
    const agent = await makeActor('mcp');
    grant('spc_1', reader, 'read');
    grant('spc_1', agent, 'write');
    const url = srv.url('docs.test', '/agents');

    expect(await codeOf(call(stranger, 'documents.list', { spaceId: 'spc_1' }))).toBe('not_found');
    expect(await codeOf(call(stranger, 'documents.propose', { spaceId: 'spc_1', url }))).toBe(
      'not_found',
    );
    expect(await codeOf(call(reader, 'documents.propose', { spaceId: 'spc_1', url }))).toBe(
      'forbidden',
    );
    expect(await codeOf(call(reader, 'sources.list', { spaceId: 'spc_1' }))).toBe('ok');

    const { document } = await call(
      agent,
      'documents.propose',
      { spaceId: 'spc_1', url: srv.url('elsewhere.test', '/x') },
      'mcp',
    );
    // Approval and the allowlist are web-only, and need manage.
    expect(await codeOf(call(agent, 'documents.approve', { documentId: document.id }, 'mcp'))).toBe(
      'not_found',
    );
    expect(
      await codeOf(call(agent, 'sources.save', { spaceId: 'spc_1', sources: [] }, 'mcp')),
    ).toBe('not_found');
    expect(await codeOf(call(agent, 'documents.approve', { documentId: document.id }))).toBe(
      'forbidden',
    );
    expect(await codeOf(call(stranger, 'documents.read', { documentId: document.id }))).toBe(
      'not_found',
    );
    expect(await codeOf(call(owner, 'documents.approve', { documentId: document.id }))).toBe('ok');
  });
});

describe('proposing and approving', () => {
  it('approves allowlisted primary domains at once and proposes the rest', async () => {
    const owner = await spaceWithAllowlist();
    const agent = await makeActor('mcp');
    grant('spc_1', agent, 'write');

    const listed = await call(
      agent,
      'documents.propose',
      {
        spaceId: 'spc_1',
        url: `${srv.url('docs.test', '/agents')}?utm_source=x#top`,
        note: 'core guidance',
      },
      'mcp',
    );
    expect(listed.document).toMatchObject({
      status: 'approved',
      trust: 'primary',
      note: 'core guidance',
    });
    expect(listed.document.url).toBe(srv.url('docs.test', '/agents'));
    expect(queued).toEqual([
      expect.objectContaining({ kind: 'doc_fetch', payload: { documentId: listed.document.id } }),
    ]);

    const community = await call(
      agent,
      'documents.propose',
      { spaceId: 'spc_1', url: 'https://community.test/post' },
      'mcp',
    );
    expect(community.document).toMatchObject({ status: 'proposed', trust: 'community' });
    const off = await call(
      agent,
      'documents.propose',
      { spaceId: 'spc_1', url: 'https://unknown.test/a' },
      'mcp',
    );
    expect(off.document).toMatchObject({ status: 'proposed', trust: null });

    const again = await call(
      agent,
      'documents.propose',
      { spaceId: 'spc_1', url: srv.url('docs.test', '/agents/') },
      'mcp',
    );
    expect(again).toMatchObject({ created: false, document: { id: listed.document.id } });

    const rejected = await call(owner, 'documents.reject', {
      documentId: off.document.id,
      note: 'not a lab',
    });
    expect(rejected).toMatchObject({
      status: 'rejected',
      decidedBy: owner.user.id,
      note: 'not a lab',
    });
    expect(await codeOf(runDocFetch({ documentId: off.document.id }))).toBe(
      'Only approved documents are fetched.',
    );

    const list = await call(agent, 'documents.list', { spaceId: 'spc_1', status: 'proposed' });
    expect(list.documents.map((d) => d.url)).toEqual(['https://community.test/post']);
    const changes = await sqlClient`select entity, kind, summary from kernel.changes order by at`;
    expect(changes.filter((c) => c.entity === 'document').map((c) => c.kind)).toEqual([
      'create',
      'create',
      'create',
      'update',
    ]);
    expect(published.length).toBeGreaterThan(0);
  });

  it('validates and replaces the allowlist', async () => {
    const owner = await spaceWithAllowlist();
    expect(
      await codeOf(
        call(owner, 'sources.save', {
          spaceId: 'spc_1',
          sources: [{ kind: 'domain', value: 'localhost', trust: 'primary' }],
        }),
      ),
    ).toBe('bad_request');
    const { sources } = await call(owner, 'sources.list', { spaceId: 'spc_1' });
    expect(sources.map((s) => [s.kind, s.value])).toContainEqual(['domain', 'docs.test']);
    const kept = sources.find((s) => s.kind === 'domain' && s.value === 'docs.test')!;
    const after = await call(owner, 'sources.save', {
      spaceId: 'spc_1',
      sources: [{ id: kept.id, kind: 'domain', value: 'docs.test', trust: 'reputable' }],
    });
    expect(after.sources.map((s) => [s.value, s.trust])).toEqual([['docs.test', 'reputable']]);
  });
});

describe('fetching, reading, searching and diffing', () => {
  it('fetches, extracts, reads by section, finds, re-fetches and diffs', async () => {
    await spaceWithAllowlist();
    const agent = await makeActor('mcp');
    grant('spc_1', agent, 'write');
    let html = fixture('article.html').toString('utf8');
    srv.routes.set('docs.test/robots.txt', () => ({
      headers: { 'content-type': 'text/plain' },
      body: 'User-agent: *\nDisallow: /private\n',
    }));
    srv.routes.set('docs.test/agents', (req) =>
      req.headers['if-none-match'] === `"${html.length}"`
        ? { status: 304 }
        : { body: html, headers: { etag: `"${html.length}"` } },
    );
    const { document } = await call(
      agent,
      'documents.propose',
      { spaceId: 'spc_1', url: srv.url('docs.test', '/agents') },
      'mcp',
    );

    expect(await runDocFetch({ documentId: document.id })).toMatch(/Extracted \d+ sections/);
    const read = await call(
      agent,
      'documents.read',
      { documentId: document.id, maxChars: 1000 },
      'mcp',
    );
    expect(read.snapshot?.title).toContain('Building effective agents');
    expect(read.outline.map((o) => o.heading)).toContain('Prompt chaining');
    expect(read.sections.length).toBeGreaterThan(0);
    expect(read.nextSection).not.toBeNull();
    const rest = await call(
      agent,
      'documents.read',
      { documentId: document.id, fromSection: read.nextSection! },
      'mcp',
    );
    expect(rest.sections[0]!.path).toBe(read.nextSection);

    const { hits } = await call(
      agent,
      'documents.find',
      { spaceId: 'spc_1', query: 'prompt chaining' },
      'mcp',
    );
    expect(hits[0]).toMatchObject({
      documentId: document.id,
      heading: 'Prompt chaining',
      trust: 'primary',
    });
    expect(hits[0]!.snippet).toContain('«');

    // Unchanged page: the conditional request answers 304, no new snapshot.
    expect(await runDocFetch({ documentId: document.id })).toBe('Not modified');

    // An anchor made on the first snapshot.
    const firstSnap = read.snapshot!.id;
    const sel = {
      exact: 'Find the simplest solution possible, and only increase complexity when needed.',
      sectionPath: '1.1',
    };
    expect((await resolveQuote(db as never, firstSnap, sel))?.method).toBe('exact');

    // The page changes: a new snapshot, a diff, and the anchor re-anchors.
    html = html
      .replace(
        'Find the simplest solution possible, and only increase complexity when needed.',
        'Find the simplest solution possible, and only increase complexity when it is truly needed.',
      )
      .replace(
        '<h3>Prompt chaining</h3>',
        '<h3>Prompt chaining</h3><p>Add a gate between steps to check progress.</p>',
      );
    expect(await runDocFetch({ documentId: document.id })).toMatch(/Extracted/);
    const [doc] = await db.select().from(documents).where(eq(documents.id, document.id));
    expect(doc!.latestSnapshotId).not.toBe(firstSnap);
    const diff = await call(agent, 'documents.diff', { documentId: document.id }, 'mcp');
    expect(diff.fromSnapshotId).toBe(firstSnap);
    const changed = diff.sections.map((s) => s.heading);
    expect(changed).toEqual(expect.arrayContaining(['When to use agents', 'Prompt chaining']));
    expect(diff.sections.find((s) => s.heading === 'Prompt chaining')!.excerpts[0]).toContain(
      '+ Add a gate',
    );

    const moved = await reanchor(db as never, sel, doc!.latestSnapshotId!);
    expect(moved.status).toBe('changed');
    expect(moved.selector.exact).toBe(
      'Find the simplest solution possible, and only increase complexity when it is truly needed.',
    );
    const gone = await reanchor(
      db as never,
      { exact: 'This sentence never existed in the article at all.' },
      doc!.latestSnapshotId!,
    );
    expect(gone.status).toBe('gone');
    expect(
      await db.select().from(docSections).where(eq(docSections.snapshotId, firstSnap)),
    ).not.toHaveLength(0);
  });

  it('respects robots.txt and records fetch errors', async () => {
    await spaceWithAllowlist();
    const agent = await makeActor('mcp');
    grant('spc_1', agent, 'write');
    srv.routes.set('docs.test/robots.txt', () => ({
      headers: { 'content-type': 'text/plain' },
      body: 'User-agent: *\nDisallow: /private\n',
    }));
    srv.routes.set('docs.test/private/x', () => ({ body: '<p>secret</p>' }));
    const { document } = await call(
      agent,
      'documents.propose',
      { spaceId: 'spc_1', url: srv.url('docs.test', '/private/x') },
      'mcp',
    );
    expect(await codeOf(runDocFetch({ documentId: document.id }))).toMatch(/robots\.txt/);
    const [doc] = await db.select().from(documents).where(eq(documents.id, document.id));
    expect(doc!.fetchError).toMatch(/robots\.txt/);
    expect(srv.requests.some((r) => r.path === '/private/x')).toBe(false);
  });

  it('documents.refetch re-queues a failed document and re-extracts unchanged bytes', async () => {
    await spaceWithAllowlist();
    const agent = await makeActor('mcp');
    const reader = await makeActor();
    grant('spc_1', agent, 'write');
    grant('spc_1', reader, 'read');
    const html = fixture('article.html').toString('utf8');
    srv.routes.set('docs.test/robots.txt', () => ({ body: '' }));
    srv.routes.set('docs.test/agents', () => ({ body: html, headers: { etag: '"v1"' } }));
    const { document } = await call(
      agent,
      'documents.propose',
      { spaceId: 'spc_1', url: srv.url('docs.test', '/agents') },
      'mcp',
    );
    // In flight: the propose queued a fetch.
    expect(await codeOf(call(agent, 'documents.refetch', { documentId: document.id }, 'mcp'))).toBe(
      'conflict',
    );
    queued.length = 0;

    // The extraction fails (a 1 ms budget): the document has a snapshot without text.
    const fast = { resolver: fakeResolver(), allowAddress: fixtureOnly };
    configureDocuments(host, () => ({ ...fast, extractTimeoutMs: 1 }));
    try {
      expect(await codeOf(runDocFetch({ documentId: document.id }))).toMatch(/timeout/);
    } finally {
      configureDocuments(host, () => fast);
    }
    const [failed] = await db.select().from(documents).where(eq(documents.id, document.id));
    expect(failed!.fetchError).toMatch(/Extraction refused \(timeout\)/);
    expect(failed!.latestSnapshotId).toBeNull();

    expect(await codeOf(call(reader, 'documents.refetch', { documentId: document.id }))).toBe(
      'forbidden',
    );
    const info = await call(agent, 'documents.refetch', { documentId: document.id }, 'mcp');
    expect(info.id).toBe(document.id);
    expect(queued).toEqual([
      expect.objectContaining({ kind: 'doc_fetch', payload: { documentId: document.id } }),
    ]);
    // Same bytes: no new snapshot, extracted again (the request was unconditional).
    expect(await runDocFetch({ documentId: document.id })).toMatch(/^Unchanged; Extracted/);
    expect(srv.requests.filter((r) => r.path === '/agents').at(-1)!.headers['if-none-match']).toBe(
      undefined,
    );
    const [fixed] = await db.select().from(documents).where(eq(documents.id, document.id));
    expect(fixed!.fetchError).toBeNull();
    expect(fixed!.latestSnapshotId).not.toBeNull();

    // Only approved documents are fetched.
    const off = await call(
      agent,
      'documents.propose',
      { spaceId: 'spc_1', url: srv.url('elsewhere.test', '/x') },
      'mcp',
    );
    expect(
      await codeOf(call(agent, 'documents.refetch', { documentId: off.document.id }, 'mcp')),
    ).toBe('bad_request');
  });
});

describe('search quality', () => {
  async function page(owner: Actor, host: string, path: string, html: string) {
    srv.routes.set(`${host}${path}`, () => ({ body: html }));
    const { document } = await call(owner, 'documents.propose', {
      spaceId: 'spc_1',
      url: srv.url(host, path),
    });
    if (document.status !== 'approved')
      await call(owner, 'documents.approve', { documentId: document.id });
    expect(await runDocFetch({ documentId: document.id })).toMatch(/Extracted/);
    return document.id;
  }
  const html = (title: string, body: string) =>
    `<html><head><title>${title}</title></head><body><article>${body}</article></body></html>`;

  it('finds a passage worded differently from the query by meaning, fused with word matches', async () => {
    // A fake embedding endpoint: words of a synonym group share one heavy dimension, other words
    // hash into the rest, the instruction before "Query:" is ignored.
    const groups = [
      ['cost', 'price', 'pricing', 'money', 'expensive', 'cheap', 'tenth', 'quarter'],
    ];
    const vec = (text: string) => {
      const t = text.includes('Query:') ? text.slice(text.indexOf('Query:') + 6) : text;
      const v = new Array<number>(2560).fill(0);
      for (const w of t.toLowerCase().match(/[a-z]+/g) ?? []) {
        const g = groups.findIndex((gr) => gr.includes(w));
        if (g >= 0) v[g]! += 5;
        else v[10 + ([...w].reduce((h, c) => (h * 31 + c.charCodeAt(0)) % 2500, 7) % 2500)]! += 1;
      }
      return v;
    };
    const fake = createServer((req, res) => {
      let body = '';
      req.on('data', (c) => {
        body += c;
      });
      req.on('end', () => {
        const { input } = JSON.parse(body) as { input: string[] };
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ data: input.map((t, index) => ({ index, embedding: vec(t) })) }));
      });
    });
    await new Promise<void>((r) => fake.listen(0, '127.0.0.1', r));
    const { port } = fake.address() as AddressInfo;
    configureEmbeddings(() => ({
      url: `http://127.0.0.1:${port}`,
      apiKey: null,
      model: 'fake-docs',
    }));
    try {
      const owner = await spaceWithAllowlist();
      const caching = await page(
        owner,
        'docs.test',
        '/caching',
        html(
          'Prompt caching',
          '<h2>Overview</h2><p>Reuse a long prefix across requests to save time.</p><h2>Pricing</h2><p>Cache writes cost a quarter more than base input tokens; reads cost a tenth.</p>',
        ),
      );
      // Sections were embedded at fetch: nothing left in the backlog.
      expect(await embedDocSections(db as never)).toBe(0);
      const r = await call(owner, 'documents.find', { spaceId: 'spc_1', query: 'is it expensive' });
      expect(r.byMeaning).toBe(true);
      expect(r.hits[0]).toMatchObject({
        documentId: caching,
        heading: 'Pricing',
        matchedBy: 'meaning',
      });
      const both = await call(owner, 'documents.find', {
        spaceId: 'spc_1',
        query: 'cache writes cost',
      });
      expect(both.hits[0]).toMatchObject({ heading: 'Pricing', matchedBy: 'both' });
      const words = await call(owner, 'documents.find', {
        spaceId: 'spc_1',
        query: 'is it expensive',
        meaning: false,
      });
      expect(words.byMeaning).toBe(false);
      expect(words.hits.every((h) => h.matchedBy === 'words')).toBe(true);

      // More meaning-only hits than the words ranking's depth (50): the best one, extracted last,
      // still comes first. (Unordered reads return rows in insertion order here, so the old cut at
      // 50 dropped it.)
      const notes = Array.from(
        { length: 60 },
        (_, i) => `<h2>Note ${i}</h2><p>Some money went to item ${i}.</p>`,
      ).join('');
      await page(
        owner,
        'docs.test',
        '/ledger',
        html(
          'Ledger',
          `${notes}<h2>Budget</h2><p>Cheap price, cheap cost, cheap money, cheap pricing.</p>`,
        ),
      );
      const deep = await call(owner, 'documents.find', {
        spaceId: 'spc_1',
        query: 'is it expensive',
        limit: 1,
      });
      expect(deep.hits[0]).toMatchObject({ heading: 'Budget', matchedBy: 'meaning' });
    } finally {
      configureEmbeddings(() => null);
      fake.close();
    }
  });

  it('ranks with title and heading context, filters by trust, and relaxes to half the words', async () => {
    const owner = await spaceWithAllowlist();
    const caching = await page(
      owner,
      'docs.test',
      '/caching',
      html(
        'Prompt caching',
        '<h2>Overview</h2><p>Reuse a long prefix across requests to save time.</p><h2>Pricing</h2><p>Cache writes cost a quarter more than base input tokens; reads cost a tenth.</p>',
      ),
    );
    const notes = await page(
      owner,
      'community.test',
      '/notes',
      html('Notes', '<h2>Costs</h2><p>Token pricing changes often; check the pricing page.</p>'),
    );

    // "prompt caching pricing": only the title and headings hold "prompt caching".
    const found = await call(owner, 'documents.find', {
      spaceId: 'spc_1',
      query: 'prompt caching pricing',
      limit: 1,
    });
    expect(found.hits[0]).toMatchObject({ documentId: caching, heading: 'Pricing' });
    // A full page of sections matching every word: no partial matches added.
    expect(found.relaxedQuery).toBeUndefined();
    expect(Date.parse(found.hits[0]!.fetchedAt)).not.toBeNaN();

    const any = await call(owner, 'documents.find', { spaceId: 'spc_1', query: 'pricing' });
    expect(new Set(any.hits.map((h) => h.documentId))).toEqual(new Set([caching, notes]));
    const primary = await call(owner, 'documents.find', {
      spaceId: 'spc_1',
      query: 'pricing',
      trust: ['primary', 'reputable'],
    });
    expect(primary.hits.map((h) => h.documentId)).toEqual([caching]);

    // No section holds all three words: the ones with two of them follow, flagged.
    const relaxed = await call(owner, 'documents.find', {
      spaceId: 'spc_1',
      query: 'token pricing zebra',
    });
    expect(relaxed.relaxedQuery).toBe(true);
    // Two of the three words (in the text or the headings); one of three ("Overview") is not enough.
    expect(relaxed.hits.map((h) => h.heading).sort()).toEqual(['Costs', 'Pricing']);
    const minus = await call(owner, 'documents.find', {
      spaceId: 'spc_1',
      query: 'token pricing zebra -often',
    });
    expect(minus.hits.some((h) => h.documentId === notes)).toBe(false);
  });

  it('splits long sections into parts that anchors treat as one section', async () => {
    const owner = await spaceWithAllowlist();
    const para = (n: number) =>
      Array.from({ length: 12 }, (_, i) => `Paragraph ${n} line ${i} explains a detail.`).join(' ');
    const id = await page(
      owner,
      'docs.test',
      '/long',
      html(
        'Long guide',
        `<h2>Installation</h2><h3>Setup</h3>${Array.from({ length: 12 }, (_, n) => `<p>${para(n)}</p>`).join('')}`,
      ),
    );
    const read = await call(owner, 'documents.read', { documentId: id });
    expect(read.outline.map((o) => o.path)).toEqual(
      ['1', '1.1', '1.1~2', '1.1~3'].slice(0, read.outline.length),
    );
    expect(read.outline.length).toBeGreaterThan(2);
    const [row] = await db.select().from(docSections).where(eq(docSections.path, '1.1~2'));
    expect(row).toMatchObject({
      heading: 'Setup',
      headingPath: 'Installation > Setup',
      docTitle: 'Long guide',
    });
    // A part path that no longer exists reads from the start of its section.
    const stale = await call(owner, 'documents.read', { documentId: id, fromSection: '1.1~9' });
    expect(stale.sections[0]!.path).toBe('1.1');

    // Sections extracted before 0005 get their context from the backfill.
    await db.update(docSections).set({ headingPath: null, docTitle: null });
    const backfill = readFileSync(
      new URL('../drizzle/0005_section_context_backfill.sql', import.meta.url),
      'utf8',
    );
    for (const stmt of backfill.split('--> statement-breakpoint')) await sqlClient.unsafe(stmt);
    const [again] = await db.select().from(docSections).where(eq(docSections.path, '1.1~2'));
    expect(again).toMatchObject({ headingPath: 'Installation > Setup', docTitle: 'Long guide' });

    // A quote cited before sections were split ("1.1") is still in the same section.
    const located = await call(owner, 'documents.locate', {
      documentId: id,
      exact: 'Paragraph 11 line 3 explains a detail.',
      sectionPath: '1.1',
    });
    expect(located).toMatchObject({ status: 'same', sectionPath: expect.stringMatching(/^1\.1~/) });
  });
});

describe('feeds', () => {
  it('turns new feed items into documents and skips seen ones', async () => {
    await spaceWithAllowlist();
    const rss = fixture('rss.xml')
      .toString('utf8')
      .replaceAll('https://docs.test/', srv.url('docs.test', '/'));
    srv.routes.set('docs.test/feed.xml', () => ({
      headers: { 'content-type': 'application/rss+xml' },
      body: rss,
    }));
    const [source] = await sqlClient`select id from documents.doc_sources where kind = 'rss'`;
    await sqlClient`update documents.doc_sources set auto_approve = true where id = ${source!.id}`;

    expect(await runFeedPoll({ sourceId: source!.id })).toBe(
      'Feed: 3 items, 3 new documents, 2 queued',
    );
    const docs = await db.select().from(documents);
    const byUrl = Object.fromEntries(docs.map((d) => [d.url, d.status]));
    expect(byUrl[srv.url('docs.test', '/engineering/writing-tools')]).toBe('approved'); // tracking param dropped
    expect(byUrl['https://elsewhere.test/post']).toBe('proposed'); // off the allowlist's hosts
    expect(queued.filter((j) => j.kind === 'doc_fetch')).toHaveLength(2);

    expect(await runFeedPoll({ sourceId: source!.id })).toBe(
      'Feed: 3 items, 0 new documents, 0 queued',
    );
    expect(await db.select().from(feedItems)).toHaveLength(3);
  });
});

describe('feed review', () => {
  it('proposes the items of a trusted feed on a trusted domain unless the feed opts in', async () => {
    const owner = await spaceWithAllowlist();
    const rss = (path: string) =>
      `<rss><channel><item><link>${srv.url('docs.test', path)}</link></item></channel></rss>`;
    let item = '/posts/one';
    srv.routes.set('docs.test/feed.xml', () => ({
      headers: { 'content-type': 'application/rss+xml' },
      body: rss(item),
    }));
    const { sources } = await call(owner, 'sources.list', { spaceId: 'spc_1' });
    const feed = sources.find((s) => s.kind === 'rss')!;
    expect(feed).toMatchObject({ autoApprove: false, lastPolledAt: null });
    // Never polled: due since it was added.
    expect(Date.parse(feed.nextPollAt!)).toBeLessThanOrEqual(Date.now());
    expect(sources.find((s) => s.kind === 'domain')!.nextPollAt).toBeNull();

    expect(await runFeedPoll({ sourceId: feed.id })).toBe('Feed: 1 item, 1 new document, 0 queued');
    const [first] = await db.select().from(documents).where(eq(documents.spaceId, 'spc_1'));
    expect(first).toMatchObject({ status: 'proposed', trust: 'primary' });

    // Domain entries cannot opt in; feeds can, and the opt-in is change-logged.
    const domain = sources.find((s) => s.kind === 'domain')!;
    expect(
      await codeOf(
        call(owner, 'sources.save', {
          spaceId: 'spc_1',
          add: [
            {
              id: domain.id,
              kind: 'domain',
              value: domain.value,
              trust: 'primary',
              autoApprove: true,
            },
          ],
        }),
      ),
    ).toBe('bad_request');
    const saved = await call(owner, 'sources.save', {
      spaceId: 'spc_1',
      add: [{ id: feed.id, kind: 'rss', value: feed.value, trust: 'primary', autoApprove: true }],
    });
    const optedIn = saved.sources.find((s) => s.id === feed.id)!;
    expect(optedIn.autoApprove).toBe(true);
    const [logged] =
      await sqlClient`select before, after from kernel.changes where entity = 'doc_source' and entity_id = ${feed.id} and kind = 'update'`;
    expect([logged!.before.autoApprove, logged!.after.autoApprove]).toEqual([false, true]);
    // A non-feed entry is never left auto-approving (e.g. a row from before this rule).
    await sqlClient`update documents.doc_sources set auto_approve = true where id = ${domain.id}`;
    const resaved = await call(owner, 'sources.save', {
      spaceId: 'spc_1',
      add: [
        { id: domain.id, kind: 'domain', value: domain.value, trust: 'primary', label: 'Docs' },
      ],
    });
    expect(resaved.sources.find((s) => s.id === domain.id)!.autoApprove).toBe(false);
    expect(Date.parse(optedIn.nextPollAt!) - Date.parse(optedIn.lastPolledAt!)).toBe(360 * 60_000);
    // Saving again without autoApprove keeps it.
    const kept = await call(owner, 'sources.save', {
      spaceId: 'spc_1',
      add: [{ id: feed.id, kind: 'rss', value: feed.value, trust: 'primary', label: 'Blog' }],
    });
    expect(kept.sources.find((s) => s.id === feed.id)!.autoApprove).toBe(true);

    item = '/posts/two';
    await sqlClient`update documents.doc_sources set etag = null, last_modified = null`;
    expect(await runFeedPoll({ sourceId: feed.id })).toBe('Feed: 1 item, 1 new document, 1 queued');
    const [second] = await db
      .select()
      .from(documents)
      .where(eq(documents.url, srv.url('docs.test', '/posts/two')));
    expect(second!.status).toBe('approved');
  });

  it('sources.poll queues one poll of a feed now, for agents too, never twice', async () => {
    const owner = await spaceWithAllowlist();
    const agent = await makeActor('mcp');
    const stranger = await makeActor('mcp');
    const reader = await makeActor('mcp');
    grant('spc_1', agent, 'write');
    grant('spc_1', reader, 'read');
    const { sources } = await call(owner, 'sources.list', { spaceId: 'spc_1' });
    const feed = sources.find((s) => s.kind === 'rss')!;
    const domain = sources.find((s) => s.kind === 'domain')!;

    expect(await codeOf(call(stranger, 'sources.poll', { sourceId: feed.id }, 'mcp'))).toBe(
      'not_found',
    );
    expect(await codeOf(call(reader, 'sources.poll', { sourceId: feed.id }, 'mcp'))).toBe(
      'forbidden',
    );
    expect(await codeOf(call(agent, 'sources.poll', { sourceId: domain.id }, 'mcp'))).toBe(
      'bad_request',
    );
    const polled = await call(agent, 'sources.poll', { sourceId: feed.id }, 'mcp');
    expect(polled.id).toBe(feed.id);
    expect(queued).toEqual([
      expect.objectContaining({ kind: 'feed_poll', payload: { sourceId: feed.id } }),
    ]);
    expect(await codeOf(call(agent, 'sources.poll', { sourceId: feed.id }, 'mcp'))).toBe(
      'conflict',
    );
    const changes =
      await sqlClient`select 1 from kernel.changes where entity_id = ${feed.id} and kind = 'update'`;
    expect(changes).toHaveLength(0);

    // The worker runs it: nextPollAt moves to lastPolledAt + the interval.
    srv.routes.set('docs.test/feed.xml', () => ({
      headers: { 'content-type': 'application/rss+xml' },
      body: '<rss><channel></channel></rss>',
    }));
    queued.length = 0;
    await runFeedPoll({ sourceId: feed.id });
    const after = (await call(owner, 'sources.list', { spaceId: 'spc_1' })).sources.find(
      (s) => s.id === feed.id,
    )!;
    expect(Date.parse(after.nextPollAt!)).toBeGreaterThan(Date.now() + 350 * 60_000);
    expect(Date.parse(after.nextPollAt!) - Date.parse(after.lastPolledAt!)).toBe(360 * 60_000);
    // Polled a moment ago: refused until the cooldown passes.
    expect(await codeOf(call(agent, 'sources.poll', { sourceId: feed.id }, 'mcp'))).toBe(
      'conflict',
    );
    await sqlClient`update documents.doc_sources set last_polled_at = now() - interval '2 minutes' where id = ${feed.id}`;
    expect(await codeOf(call(agent, 'sources.poll', { sourceId: feed.id }, 'mcp'))).toBe('ok');
  });

  it('names the target when a feed redirects to a host off the allowlist', async () => {
    await spaceWithAllowlist();
    srv.routes.set('docs.test/feed.xml', () => ({
      status: 301,
      headers: { location: `${srv.url('moved.test', '/feed/')}?token=secret#top` },
    }));
    const [source] = await db.select().from(docSources).where(eq(docSources.kind, 'rss'));
    const target = srv.url('moved.test', '/feed/');
    expect(await codeOf(runFeedPoll({ sourceId: source!.id }))).toBe(
      `feed moved to ${target} (host not on the allowlist)`,
    );
    const [after] = await db.select().from(docSources).where(eq(docSources.id, source!.id));
    expect(after!.pollError).toBe(`feed moved to ${target} (host not on the allowlist)`);
    expect(srv.requests.some((r) => r.host === 'moved.test')).toBe(false);
  });
});

describe('review fixes', () => {
  it('checks robots.txt on every redirect hop of a document fetch', async () => {
    await spaceWithAllowlist();
    const agent = await makeActor('mcp');
    grant('spc_1', agent, 'write');
    srv.routes.set('docs.test/robots.txt', () => ({
      headers: { 'content-type': 'text/plain' },
      body: 'User-agent: *\nDisallow: /private\n',
    }));
    srv.routes.set('docs.test/open', () => ({
      status: 302,
      headers: { location: '/private/doc' },
    }));
    srv.routes.set('docs.test/private/doc', () => ({ body: '<p>secret</p>' }));
    const { document } = await call(
      agent,
      'documents.propose',
      { spaceId: 'spc_1', url: srv.url('docs.test', '/open') },
      'mcp',
    );
    expect(await codeOf(runDocFetch({ documentId: document.id }))).toMatch(/robots\.txt/);
    expect(srv.requests.some((r) => r.path === '/private/doc')).toBe(false);
  });

  it("auto-approves feed items only on domain entries, not on a feed's shared host", async () => {
    const owner = await makeActor();
    grant('spc_2', owner, 'manage');
    await call(owner, 'sources.save', {
      spaceId: 'spc_2',
      sources: [
        { kind: 'rss', value: srv.url('shared.test', '/someone/feed.xml'), trust: 'primary' },
      ],
    });
    const rss = `<rss><channel><item><link>${srv.url('shared.test', '/someone/post')}</link></item><item><link>${srv.url('shared.test', '/stranger/post')}</link></item></channel></rss>`;
    srv.routes.set('shared.test/someone/feed.xml', () => ({
      headers: { 'content-type': 'application/rss+xml' },
      body: rss,
    }));
    const [source] = await db.select().from(docSources).where(eq(docSources.spaceId, 'spc_2'));
    expect(await runFeedPoll({ sourceId: source!.id })).toBe(
      'Feed: 2 items, 2 new documents, 0 queued',
    );
    const docs = await db.select().from(documents).where(eq(documents.spaceId, 'spc_2'));
    expect(docs.map((d) => d.status)).toEqual(['proposed', 'proposed']);
  });

  it('lets only managers read rejected documents, and searches list literally', async () => {
    const owner = await spaceWithAllowlist();
    const agent = await makeActor('mcp');
    grant('spc_1', agent, 'write');
    const { document } = await call(
      agent,
      'documents.propose',
      { spaceId: 'spc_1', url: 'https://unknown.test/100%_sure' },
      'mcp',
    );
    await call(
      agent,
      'documents.propose',
      { spaceId: 'spc_1', url: 'https://unknown.test/100x1sure' },
      'mcp',
    );
    const hits = await call(agent, 'documents.list', { spaceId: 'spc_1', query: '100%_' }, 'mcp');
    expect(hits.documents.map((d) => d.id)).toEqual([document.id]);

    await call(owner, 'documents.reject', { documentId: document.id });
    expect(await codeOf(call(agent, 'documents.read', { documentId: document.id }, 'mcp'))).toBe(
      'not_found',
    );
    expect(await codeOf(call(agent, 'documents.diff', { documentId: document.id }, 'mcp'))).toBe(
      'not_found',
    );
    expect((await call(owner, 'documents.read', { documentId: document.id })).document.status).toBe(
      'rejected',
    );
  });

  it('spaces arXiv API requests across callers, and hands out one arXiv feed per dueFeeds call', async () => {
    const host = `ratelimit-${Date.now()}.test`;
    const stamps: number[] = [];
    await Promise.all(
      [0, 1, 2].map(async () => {
        await waitForHostSlot(host, 300);
        stamps.push(performance.now());
      }),
    );
    stamps.sort((a, b) => a - b);
    expect(stamps[1]! - stamps[0]!).toBeGreaterThanOrEqual(280);
    expect(stamps[2]! - stamps[1]!).toBeGreaterThanOrEqual(280);

    const owner = await makeActor();
    grant('spc_3', owner, 'manage');
    await call(owner, 'sources.save', {
      spaceId: 'spc_3',
      sources: [
        { kind: 'arxiv_query', value: 'cat:cs.CR', trust: 'reputable' },
        { kind: 'arxiv_query', value: 'cat:cs.AI', trust: 'reputable' },
        { kind: 'rss', value: srv.url('docs.test', '/a.xml'), trust: 'primary' },
        { kind: 'rss', value: srv.url('docs.test', '/b.xml'), trust: 'primary' },
      ],
    });
    const due = await dueFeeds();
    expect(due.filter((d) => d.kind === 'arxiv_query')).toHaveLength(1);
    expect(due.filter((d) => d.kind === 'rss')).toHaveLength(2);
  });
});

describe('withdrawing and live trust', () => {
  it('withdraws an approved document (web, manage only); decisions follow the status', async () => {
    const owner = await spaceWithAllowlist();
    const agent = await makeActor('mcp');
    grant('spc_1', agent, 'write');
    const { document } = await call(
      agent,
      'documents.propose',
      {
        spaceId: 'spc_1',
        url: srv.url('docs.test', '/agents'),
      },
      'mcp',
    );
    expect(document.status).toBe('approved');
    const id = document.id;
    expect(
      await codeOf(call(agent, 'documents.withdraw', { documentId: id, note: 'x' }, 'mcp')),
    ).toBe('not_found');
    expect(await codeOf(call(agent, 'documents.withdraw', { documentId: id, note: 'x' }))).toBe(
      'forbidden',
    );
    expect(await codeOf(call(owner, 'documents.reject', { documentId: id }))).toBe('bad_request');
    expect(await codeOf(call(owner, 'documents.approve', { documentId: id }))).toBe('bad_request');
    const w = await call(owner, 'documents.withdraw', { documentId: id, note: 'unreliable' });
    expect(w).toMatchObject({ status: 'withdrawn', note: 'unreliable' });
    expect(await codeOf(call(owner, 'documents.withdraw', { documentId: id, note: 'x' }))).toBe(
      'bad_request',
    );
    // Like a rejected document: owners/admins only, and never fetched again.
    expect(await codeOf(call(agent, 'documents.read', { documentId: id }, 'mcp'))).toBe(
      'not_found',
    );
    expect(await codeOf(call(agent, 'documents.refetch', { documentId: id }, 'mcp'))).toBe(
      'bad_request',
    );
    const listed = await call(owner, 'documents.list', { spaceId: 'spc_1', status: 'withdrawn' });
    expect(listed.documents.map((d) => d.id)).toEqual([id]);
    // Re-approving keeps its snapshots (undo in the change log does the same: Study's tests).
    expect(await call(owner, 'documents.approve', { documentId: id })).toMatchObject({
      status: 'approved',
    });
  });

  it('counts the most trusted entry covering it: edited, downgraded or removed alike', async () => {
    const owner = await spaceWithAllowlist();
    const { document } = await call(owner, 'documents.propose', {
      spaceId: 'spc_1',
      url: srv.url('docs.test', '/agents'),
    });
    expect(document.trust).toBe('primary');
    const own = document.sourceId!;
    const trust = async () =>
      (await call(owner, 'documents.list', { spaceId: 'spc_1' })).documents[0]!.trust;
    const save = (input: Omit<OpInput<'sources.save'>, 'spaceId'>) =>
      call(owner, 'sources.save', { spaceId: 'spc_1', ...input });
    // Alone: its own entry's tier as it is now, else nothing.
    await save({ add: [{ id: own, kind: 'domain', value: 'docs.test', trust: 'community' }] });
    expect(await trust()).toBe('community');
    // Edited in place so it no longer covers the URL: its tier no longer counts.
    await save({
      add: [{ id: own, kind: 'domain', value: 'docs.test/elsewhere', trust: 'primary' }],
    });
    expect(await trust()).toBeNull();
    // With another entry covering it, downgrading and removing its own entry agree.
    await save({
      add: [
        { id: own, kind: 'domain', value: 'docs.test', trust: 'primary' },
        { kind: 'domain', value: '*.docs.test', trust: 'reputable' },
      ],
    });
    expect(await trust()).toBe('primary');
    await save({ add: [{ id: own, kind: 'domain', value: 'docs.test', trust: 'community' }] });
    const downgraded = await trust();
    await save({ remove: [own] });
    expect([downgraded, await trust()]).toEqual(['reputable', 'reputable']);
    // Re-approving a withdrawn document fetches it again.
    await call(owner, 'documents.withdraw', { documentId: document.id, note: 'x' });
    queued.length = 0;
    await call(owner, 'documents.approve', { documentId: document.id });
    expect(queued.map((j) => j.kind)).toEqual(['doc_fetch']);
  });

  it('validates path entries and matches them by case-sensitive path and port', async () => {
    const owner = await spaceWithAllowlist();
    expect(
      await codeOf(
        call(owner, 'sources.save', {
          spaceId: 'spc_1',
          add: [{ kind: 'domain', value: '*.docs.test/a', trust: 'primary' }],
        }),
      ),
    ).toBe('bad_request');
    const port = new URL(srv.url('paths.test', '/')).port;
    await call(owner, 'sources.save', {
      spaceId: 'spc_1',
      add: [{ kind: 'domain', value: `https://paths.test:${port}/Team/`, trust: 'primary' }],
    });
    const status = async (path: string) =>
      (
        await call(owner, 'documents.propose', {
          spaceId: 'spc_1',
          url: srv.url('paths.test', path),
        })
      ).document.status;
    expect([await status('/Team/doc'), await status('/team/doc'), await status('/other')]).toEqual([
      'approved',
      'proposed',
      'proposed',
    ]);
  });
});
