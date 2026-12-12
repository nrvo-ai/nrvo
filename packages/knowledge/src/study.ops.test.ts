// The Study extensions end to end: real Postgres, a fake "course" variant (test/db.ts), the
// knowledge ops with Study page kinds and the Study ops. Covers the doc-citation round trip
// (save → index → lint states), the claim index and lint, every skill gate passing and failing,
// approval permissions, and export to a local bare git repository.

import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type Actor,
  changes,
  configureEmbeddings,
  executeOp,
  type OpName,
  type Surface,
} from '@nrvo/kernel';
import { and, desc, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  db,
  docs,
  grant,
  makeActor,
  queued,
  resetDb,
  setPushExport,
  setupDb,
  sqlClient,
} from '../test/db.ts';
import { longQuotes, type StudyLint } from './contract/index.ts';
import { gitPushExport } from './exportGit.ts';
import { CORE_LINT_LISTS, lintListKeys, STUDY_LINT_LISTS } from './lintNarrow.ts';
import { embedWikiBacklog } from './meaning.ts';
import { wikiClaims, wikiDocCitations } from './schema.ts';
import { buildExport } from './study.ts';
import { wikiNames } from './wiki.ts';

beforeAll(setupDb);
afterAll(() => sqlClient.end());
beforeEach(resetDb);

// Inputs are loosely typed: the Study kinds are not in the module's own (AutoLogger) kind enum.
const call = (
  actor: Actor,
  name: OpName,
  input: Record<string, unknown>,
  surface: Surface = 'web',
) =>
  // biome-ignore lint/suspicious/noExplicitAny: results of several ops, checked field by field
  executeOp(name, input, actor, surface) as Promise<any>;

async function codeOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    return (e as { code?: string }).code ?? (e as Error).message;
  }
  return 'ok';
}

const COURSE = 'crs_apps';
const day = (d: string) => new Date(`${d}T00:00:00Z`);

function seedDocs() {
  docs.set('doc_retry', {
    course: COURSE,
    title: 'Handling API errors',
    url: 'https://docs.example.test/errors',
    trust: 'primary',
    snapshots: [
      {
        id: 'snap_1',
        text: 'For 529 overloaded errors, retry with exponential backoff and jitter.',
        at: day('2026-10-01'),
      },
    ],
  });
  docs.set('doc_blog', {
    course: COURSE,
    title: 'A community post',
    url: 'https://blog.example.test/p',
    trust: 'community',
    snapshots: [{ id: 'snap_b', text: 'We cap retries at five.', at: day('2026-10-01') }],
  });
}

const today = new Date().toISOString().slice(0, 10);
const practice = (extra = '') =>
  [
    '## Summary',
    'How to retry calls to the Claude API.',
    '## Claims',
    `- Retry 529s with exponential backoff and jitter — status: consensus; applies: Claude API; checked: ${today}; tags: latency; [errors](@doc:doc_retry#"retry with exponential backoff")`,
    `- Cap retries at five — status: contested; applies: any; checked: ${today}; [post](@doc:doc_blog#"We cap retries at five")`,
    extra,
  ].join('\n');

const skillBody = (
  instruction = '- Retry 529 with exponential backoff and jitter [[Retries#claim-1]].',
) =>
  [
    '---',
    'name: claude-retries',
    'description: Use when a service calls the Claude API and must survive overloads.',
    'allowed-tools: Read, Bash(npm test:*)',
    '---',
    '## Instructions',
    instruction,
    '## Evals',
    '- Given a 529, the client retries with backoff.',
    '## Security review',
    '- Read only; tests run through npm test.',
    '## Versions',
    '- Claude API, December 2026',
    '## Notes',
    '- Retries add latency: cap the total wait.',
  ].join('\n');

async function lint(actor: Actor): Promise<StudyLint> {
  const r = await call(actor, 'wiki.lint', { showId: COURSE });
  expect(r.study).toBeDefined();
  return r.study as StudyLint;
}

async function setup() {
  const owner = await makeActor();
  const agent = await makeActor('mcp');
  grant(COURSE, owner, 'manage');
  grant(COURSE, agent, 'write');
  seedDocs();
  const page = await call(
    agent,
    'wiki.upsert',
    {
      showId: COURSE,
      kind: 'practice',
      title: 'Retries',
      bodyMd: practice(),
    },
    'mcp',
  );
  return { owner, agent, page };
}

describe('document citations and claims', () => {
  it('index on save, lint clean, then follow the document as it changes', async () => {
    const { owner, page } = await setup();
    const cites = await db
      .select()
      .from(wikiDocCitations)
      .where(eq(wikiDocCitations.fromPageId, page.id));
    expect(cites.map((c) => [c.docId, c.snapshotId])).toEqual([
      ['doc_retry', 'snap_1'],
      ['doc_blog', 'snap_b'],
    ]);
    const claims = await db.select().from(wikiClaims).where(eq(wikiClaims.pageId, page.id));
    expect(claims.map((c) => [c.anchor, c.status])).toEqual([
      ['claim-1', 'consensus'],
      ['claim-2', 'contested'],
    ]);
    let s = await lint(owner);
    expect(s.docCitations).toEqual([]);
    // claim-2 rests on one community source only
    expect(s.claims).toEqual([
      expect.objectContaining({
        title: 'Retries',
        issues: ['claim-2: needs a primary or reputable source, or two community ones'],
      }),
    ]);
    // A new snapshot keeps the quote: stale_snapshot (save again to move onto it).
    docs.get('doc_retry')!.snapshots.push({
      id: 'snap_2',
      text: 'For 529 errors, retry with exponential backoff and jitter. New paragraph.',
      at: new Date(),
    });
    s = await lint(owner);
    expect(s.docCitations[0]!.items).toEqual([
      expect.objectContaining({ docId: 'doc_retry', status: 'stale_snapshot' }),
    ]);
    // The wording changes: changed; then the passage goes: gone.
    docs.get('doc_retry')!.snapshots.push({
      id: 'snap_3',
      text: 'For 529s, retry with exponential delays.',
      at: new Date(),
    });
    s = await lint(owner);
    expect(s.docCitations[0]!.items[0]!.status).toBe('changed');
    docs.get('doc_retry')!.snapshots.push({ id: 'snap_4', text: 'Nothing here.', at: new Date() });
    s = await lint(owner);
    expect(s.docCitations[0]!.items[0]!.status).toBe('gone');
    // A document of another course is unknown.
    docs.set('doc_other', { ...docs.get('doc_blog')!, course: 'crs_other' });
    await call(owner, 'wiki.patch', {
      pageId: page.id,
      append: '\nSee [x](@doc:doc_other#"We cap retries at five").',
    });
    s = await lint(owner);
    expect(s.docCitations[0]!.items.map((i) => i.status)).toContain('unknown_document');
  });

  it("keeps a claim's changedAt until its text or status changes", async () => {
    const { agent, page } = await setup();
    const before = await db.select().from(wikiClaims).where(eq(wikiClaims.pageId, page.id));
    await call(agent, 'wiki.patch', { pageId: page.id, append: '\nMore summary.' }, 'mcp');
    const same = await db.select().from(wikiClaims).where(eq(wikiClaims.pageId, page.id));
    expect(same.map((c) => c.changedAt.getTime())).toEqual(
      before.map((c) => c.changedAt.getTime()),
    );
    await call(
      agent,
      'wiki.patch',
      { pageId: page.id, edits: [{ find: 'status: contested', replace: 'status: superseded' }] },
      'mcp',
    );
    const after = await db.select().from(wikiClaims).where(eq(wikiClaims.pageId, page.id));
    expect(after[0]!.changedAt.getTime()).toBe(before[0]!.changedAt.getTime());
    expect(after[1]!.changedAt.getTime()).toBeGreaterThan(before[1]!.changedAt.getTime());
  });

  it('[[Page#claim-N]] resolves to the page (no unresolved link)', async () => {
    const { owner, agent } = await setup();
    await call(
      agent,
      'wiki.upsert',
      {
        showId: COURSE,
        kind: 'concept',
        title: 'Backoff',
        bodyMd: 'See [[Retries#claim-1]] and [[Retries#claim-2]].',
      },
      'mcp',
    );
    const r = await call(owner, 'wiki.lint', { showId: COURSE });
    expect(r.unresolved).toEqual([]);
  });

  it('rejects AutoLogger kinds the Study config leaves out', async () => {
    const { agent } = await setup();
    expect(
      await codeOf(
        call(
          agent,
          'wiki.upsert',
          { showId: COURSE, kind: 'person', title: 'X', bodyMd: 'x' } as never,
          'mcp',
        ),
      ),
    ).toContain('invalid_value');
  });

  it('citationCount and lint counts.citations include document citations', async () => {
    const { agent, page } = await setup();
    expect(page.citationCount).toBe(2);
    const patched = await call(
      agent,
      'wiki.patch',
      { pageId: page.id, append: 'Also [errors](@doc:doc_retry#"529 overloaded errors").' },
      'mcp',
    );
    expect(patched.citationCount).toBe(3);
    const r = await call(agent, 'wiki.lint', { showId: COURSE });
    expect(r.study.counts.docCitations).toBe(3);
    expect(r.counts.citations).toBe(3);
  });
});

describe('wiki.search by meaning', () => {
  // A fake embedding endpoint: words of a synonym group share one heavy dimension, other words
  // hash into the rest, the instruction before "Query:" is ignored. Enough to test fusion.
  const GROUPS = [
    ['retry', 'retries', 'again', 'backoff', 'jitter'],
    ['cost', 'money', 'price', 'spend'],
  ];
  const vec = (text: string) => {
    const t = text.includes('Query:') ? text.slice(text.indexOf('Query:') + 6) : text;
    const v = new Array<number>(2560).fill(0);
    for (const w of t.toLowerCase().match(/[a-z]+/g) ?? []) {
      const g = GROUPS.findIndex((gr) => gr.includes(w));
      if (g >= 0) v[g]! += 5;
      else v[10 + ([...w].reduce((h, c) => (h * 31 + c.charCodeAt(0)) % 2500, 7) % 2500)]! += 1;
    }
    return v;
  };
  let server: Server;
  beforeAll(async () => {
    server = createServer((req, res) => {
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
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const { port } = server.address() as AddressInfo;
    configureEmbeddings(() => ({ url: `http://127.0.0.1:${port}`, apiKey: null, model: 'fake' }));
  });
  afterAll(() => {
    configureEmbeddings(() => null);
    server.close();
  });

  it('finds a page worded differently from the query, and fuses it with word matches', async () => {
    const { agent, page } = await setup();
    await call(agent, 'wiki.upsert', {
      showId: COURSE,
      kind: 'risk',
      title: 'Bill shock',
      bodyMd: '## Summary\nUnbounded loops spend a lot of money.',
    });
    const paraphrase = await call(
      agent,
      'wiki.search',
      { showId: COURSE, query: 'try it again later' },
      'mcp',
    );
    expect(paraphrase.byMeaning).toBe(true);
    expect(paraphrase.hits[0]).toMatchObject({ pageId: page.id, matchedBy: 'meaning' });
    expect(paraphrase.hits.map((h: { title: string }) => h.title)).not.toContain('Bill shock');
    const both = await call(
      agent,
      'wiki.search',
      { showId: COURSE, query: 'jitter backoff' },
      'mcp',
    );
    expect(both.hits[0]).toMatchObject({ pageId: page.id, matchedBy: 'both', section: 'Claims' });
    const words = await call(
      agent,
      'wiki.search',
      { showId: COURSE, query: 'try it again later', meaning: false },
      'mcp',
    );
    expect(words).toMatchObject({ hits: [], byMeaning: false });
    // hub and updatedSince narrow the meaning hits too.
    for (const narrow of [{ hub: 'Elsewhere' }, { updatedSince: '2999-01-01' }])
      expect(
        (
          await call(
            agent,
            'wiki.search',
            { showId: COURSE, query: 'try it again later', ...narrow },
            'mcp',
          )
        ).hits,
      ).toEqual([]);
    // Vectors are kept: the backlog pass finds nothing left to embed.
    expect(await embedWikiBacklog(db as never)).toBe(0);
  });

  it('falls back to words when the embedding endpoint fails', async () => {
    const { agent, page } = await setup();
    configureEmbeddings(() => ({ url: 'http://127.0.0.1:9', apiKey: null, model: 'down' }));
    try {
      const r = await call(
        agent,
        'wiki.search',
        { showId: COURSE, query: 'jitter backoff' },
        'mcp',
      );
      expect(r.byMeaning).toBe(false);
      expect(r.hits[0]).toMatchObject({ pageId: page.id, matchedBy: 'words' });
    } finally {
      const { port } = server.address() as AddressInfo;
      configureEmbeddings(() => ({ url: `http://127.0.0.1:${port}`, apiKey: null, model: 'fake' }));
    }
  });
});

describe('source changes', () => {
  it('flags pages citing a withdrawn document, or one whose text changed after the save', async () => {
    const { agent, page } = await setup();
    expect(
      (await call(agent, 'wiki.get', { pageId: page.id }, 'mcp')).sourceChanges,
    ).toBeUndefined();
    docs
      .get('doc_retry')!
      .snapshots.push({ id: 'snap_9', text: 'New text.', at: new Date(Date.now() + 60_000) });
    docs.get('doc_blog')!.withdrawn = true;
    const got = await call(agent, 'wiki.get', { pageId: page.id }, 'mcp');
    expect(got.sourceChanges).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'document_changed',
          documentId: 'doc_retry',
          citations: 1,
        }),
        expect.objectContaining({
          kind: 'document_withdrawn',
          documentId: 'doc_blog',
          title: 'A community post',
        }),
      ]),
    );
    const list = await call(agent, 'wiki.list', { showId: COURSE, sourcesChanged: true }, 'mcp');
    expect(list.pages.map((p: { id: string }) => p.id)).toEqual([page.id]);
    // Saved after the change (updatedAt later): document_changed clears; withdrawn stays while cited.
    await db.execute(
      sql`update knowledge.wiki_pages set updated_at = now() + interval '2 minutes' where id = ${page.id}`,
    );
    const after = await call(agent, 'wiki.get', { pageId: page.id }, 'mcp');
    expect(after.sourceChanges.map((c: { kind: string }) => c.kind)).toEqual([
      'document_withdrawn',
    ]);
  });
});

describe('strict writes', () => {
  it('create: true refuses a page whose title or alias exists, saving nothing', async () => {
    const { agent, page } = await setup();
    await call(agent, 'wiki.patch', { pageId: page.id, aliases: ['Retry policy'] }, 'mcp');
    for (const title of ['Retries', 'retry policy']) {
      const err = await call(
        agent,
        'wiki.upsert',
        { showId: COURSE, kind: 'practice', title, bodyMd: 'Replaced.', create: true },
        'mcp',
      ).catch((e: Error) => e);
      expect(err).toMatchObject({ code: 'conflict' });
      expect((err as Error).message).toContain(page.id);
    }
    const now = await call(agent, 'wiki.get', { pageId: page.id }, 'mcp');
    expect(now.revision).toBe(2);
    expect(now.bodyMd).toBe(practice());
    expect(
      await call(
        agent,
        'wiki.upsert',
        { showId: COURSE, kind: 'concept', title: 'Backoff', bodyMd: 'New.', create: true },
        'mcp',
      ),
    ).toMatchObject({ title: 'Backoff', revision: 1 });
    expect(
      await codeOf(
        call(agent, 'wiki.upsert', {
          showId: COURSE,
          kind: 'concept',
          title: 'Backoff 2',
          bodyMd: 'x',
          create: true,
          pageId: page.id,
        }),
      ),
    ).toContain('create: true makes a new page');
  });

  it('strictCitations refuses quotes not found in an approved document, and passes clean ones', async () => {
    const { agent, page } = await setup();
    const bad = '[x](@doc:doc_retry#"retry forever")';
    for (const p of [
      call(
        agent,
        'wiki.upsert',
        {
          showId: COURSE,
          kind: 'practice',
          title: 'Strict',
          bodyMd: `See ${bad}.`,
          strictCitations: true,
        },
        'mcp',
      ),
      call(
        agent,
        'wiki.patch',
        { pageId: page.id, append: `See ${bad}.`, strictCitations: true },
        'mcp',
      ),
    ]) {
      const err = await p.catch((e: Error) => e);
      expect(err).toMatchObject({ code: 'bad_request' });
      expect((err as Error).message).toMatch(/nothing was saved.*@doc:doc_retry\): gone/);
    }
    expect(await codeOf(call(agent, 'wiki.get', { showId: COURSE, title: 'Strict' }, 'mcp'))).toBe(
      'not_found',
    );
    expect((await call(agent, 'wiki.get', { pageId: page.id }, 'mcp')).revision).toBe(1);
    // A refused save leaves nothing behind: no change-log entry besides setup's create.
    expect(await db.select().from(changes)).toHaveLength(1);
    // A withdrawn document's quotes are no evidence, even word for word.
    docs.get('doc_blog')!.withdrawn = true;
    expect(
      await codeOf(
        call(
          agent,
          'wiki.patch',
          {
            pageId: page.id,
            edits: [{ find: 'jitter —', replace: 'jitter, always —' }],
            strictCitations: true,
          },
          'mcp',
        ),
      ),
    ).toBe('bad_request');
    docs.get('doc_blog')!.withdrawn = false;
    expect(
      await call(
        agent,
        'wiki.patch',
        {
          pageId: page.id,
          edits: [{ find: 'jitter —', replace: 'jitter, always —' }],
          strictCitations: true,
        },
        'mcp',
      ),
    ).toMatchObject({ revision: 2 });
  });
});

describe('appendTo and the claim citation cap', () => {
  it('wiki.patch appendTo lands in that section; a missing heading saves nothing (#600)', async () => {
    const { agent } = await setup();
    const source = await call(
      agent,
      'wiki.upsert',
      {
        showId: COURSE,
        kind: 'source',
        title: 'Handling API errors',
        bodyMd: '## Summary\nErrors.\n\n## Supports\n- [[Retries]]\n\n## Contradicts\nNone found.',
      },
      'mcp',
    );
    await call(
      agent,
      'wiki.patch',
      { pageId: source.id, append: '- [[Retries#claim-2]]', appendTo: '## Supports' },
      'mcp',
    );
    const err = await call(
      agent,
      'wiki.patch',
      { pageId: source.id, append: '- x', appendTo: '## Claims' },
      'mcp',
    ).catch((e: Error) => e);
    expect(err).toMatchObject({ code: 'bad_request' });
    expect((err as Error).message).toContain(
      'its headings: ## Summary, ## Supports, ## Contradicts',
    );
    const now = await call(agent, 'wiki.get', { pageId: source.id }, 'mcp');
    expect(now.revision).toBe(2);
    expect(now.bodyMd).toBe(
      '## Summary\nErrors.\n\n## Supports\n- [[Retries]]\n- [[Retries#claim-2]]\n\n## Contradicts\nNone found.',
    );
  });

  it('strictCitations refuses a claim pushed past 3 citations, naming it (#601)', async () => {
    const { agent, page } = await setup();
    const cite = '[errors](@doc:doc_retry#"529 overloaded errors")';
    const end = 'retry with exponential backoff")';
    await call(
      agent,
      'wiki.patch',
      {
        pageId: page.id,
        edits: [{ find: end, replace: `${end} ${cite} ${cite}` }],
        strictCitations: true,
      },
      'mcp',
    );
    const fourth = { pageId: page.id, edits: [{ find: end, replace: `${end} ${cite}` }] };
    const err = await call(agent, 'wiki.patch', { ...fourth, strictCitations: true }, 'mcp').catch(
      (e: Error) => e,
    );
    expect(err).toMatchObject({ code: 'bad_request' });
    expect((err as Error).message).toMatch(
      /1 claim has more than 3 citations: claim claim-1 \("Retry 529s with exponential backoff and jitter"\): 4 citations/,
    );
    expect((await call(agent, 'wiki.get', { pageId: page.id }, 'mcp')).revision).toBe(2);
    // Without the flag it saves, and lint reports the crowded claim.
    expect(await call(agent, 'wiki.patch', fourth, 'mcp')).toMatchObject({ revision: 3 });
  });
});

describe('skill pages: gates, approval, export', () => {
  async function skillSetup() {
    const ctx = await setup();
    const skill = await call(
      ctx.agent,
      'wiki.upsert',
      {
        showId: COURSE,
        kind: 'skill',
        title: 'Claude retries',
        bodyMd: skillBody(),
      },
      'mcp',
    );
    return { ...ctx, skill };
  }
  const gatesFor = async (agent: Actor, pageId: string, result = 'pass') => {
    for (const gate of ['evals', 'trigger', 'security', 'validation'] as const)
      await call(
        agent,
        'wiki.recordGate',
        { pageId, gate, result: result as 'pass', runId: `run-${gate}` },
        'mcp',
      );
  };
  const skillIssues = async (owner: Actor) =>
    (await lint(owner)).skills.flatMap((s) => s.issues.map((i) => i.gate));

  it('lists missing gates and approval, then passes once recorded and approved', async () => {
    const { owner, agent, skill } = await skillSetup();
    expect(await skillIssues(owner)).toEqual([
      'evals',
      'trigger',
      'security',
      'validation',
      'approval',
    ]);
    await gatesFor(agent, skill.id);
    expect(await skillIssues(owner)).toEqual(['approval']);
    // approval: web only, manage only, current revision only
    expect(
      await codeOf(
        call(agent, 'wiki.approve', { pageId: skill.id, revision: skill.revision }, 'mcp'),
      ),
    ).toBe('not_found');
    expect(
      await codeOf(call(agent, 'wiki.approve', { pageId: skill.id, revision: skill.revision })),
    ).toBe('forbidden');
    expect(await codeOf(call(owner, 'wiki.approve', { pageId: skill.id, revision: 99 }))).toBe(
      'conflict',
    );
    const stranger = await makeActor();
    expect(
      await codeOf(call(stranger, 'wiki.approve', { pageId: skill.id, revision: skill.revision })),
    ).toBe('not_found');
    await call(owner, 'wiki.approve', { pageId: skill.id, revision: skill.revision });
    expect(await skillIssues(owner)).toEqual([]);
    // A failing gate shows; a newer passing run clears it.
    await call(
      agent,
      'wiki.recordGate',
      { pageId: skill.id, gate: 'evals', result: 'fail', runId: 'r9' },
      'mcp',
    );
    expect(await skillIssues(owner)).toEqual(['evals']);
    await call(
      agent,
      'wiki.recordGate',
      { pageId: skill.id, gate: 'evals', result: 'pass', runId: 'r10' },
      'mcp',
    );
    expect(await skillIssues(owner)).toEqual([]);
  });

  it('a changed claim makes gates stale and flags version pinning', async () => {
    const { owner, agent, page, skill } = await skillSetup();
    await gatesFor(agent, skill.id);
    await call(owner, 'wiki.approve', { pageId: skill.id, revision: skill.revision });
    await new Promise((r) => setTimeout(r, 5));
    await call(
      agent,
      'wiki.patch',
      {
        pageId: page.id,
        edits: [{ find: 'backoff and jitter —', replace: 'backoff, jitter and a cap —' }],
      },
      'mcp',
    );
    const gates = await skillIssues(owner);
    expect(gates).toEqual(
      expect.arrayContaining(['versions', 'evals', 'trigger', 'security', 'validation']),
    );
    expect(gates).not.toContain('approval');
  });

  it('app-side gates fail on an untraced, superseded or over-privileged skill', async () => {
    const { owner, agent, page, skill } = await skillSetup();
    await call(
      agent,
      'wiki.patch',
      { pageId: page.id, edits: [{ find: 'status: contested', replace: 'status: superseded' }] },
      'mcp',
    );
    await call(
      agent,
      'wiki.upsert',
      {
        showId: COURSE,
        pageId: skill.id,
        kind: 'skill',
        title: 'Claude retries',
        bodyMd: skillBody('- Cap at five [[Retries#claim-2]].\n- Just do it.').replace(
          'Read, Bash(npm test:*)',
          'Read, Write',
        ),
      },
      'mcp',
    );
    const gates = await skillIssues(owner);
    expect(gates.filter((g) => g === 'traceability')).toHaveLength(2);
    expect(gates).toContain('privilege');
  });

  it('exports the approved skill to a bare repository, once', async () => {
    const { owner, agent, skill } = await skillSetup();
    // a draft agent page that is never approved: listed, not shipped, not blocking
    await call(
      agent,
      'wiki.upsert',
      {
        showId: COURSE,
        kind: 'agent',
        title: 'Draft agent',
        bodyMd: skillBody().replace('allowed-tools:', 'tools:'),
      },
      'mcp',
    );
    let dry = await call(owner, 'knowledge.export', {
      showId: COURSE,
      version: '1.0.0',
      dryRun: true,
    });
    expect(dry.ok).toBe(false); // nothing approved yet
    await gatesFor(agent, skill.id);
    await call(owner, 'wiki.approve', { pageId: skill.id, revision: skill.revision });
    dry = await call(owner, 'knowledge.export', { showId: COURSE, version: '1.0.0', dryRun: true });
    expect(dry.ok).toBe(true);
    expect(dry.files.map((f: { path: string }) => f.path)).toEqual([
      '.claude-plugin/plugin.json',
      'skills/claude-retries/SKILL.md',
      'skills/claude-retries/EVALS.md',
      'skills/claude-retries/SECURITY.md',
      'SOURCES.md',
      'README.md',
    ]);
    expect(dry.pages.find((p: { title: string }) => p.title === 'Draft agent')).toMatchObject({
      ships: false,
    });
    expect(dry.jobId).toBeNull();
    expect(
      await codeOf(call(agent, 'knowledge.export', { showId: COURSE, version: '1.0.0' }, 'mcp')),
    ).toBe('not_found');
    const dir = mkdtempSync(join(tmpdir(), 'kexport-test-'));
    try {
      const bare = join(dir, 'plugin.git');
      execFileSync('git', ['init', '-q', '--bare', bare]);
      setPushExport(gitPushExport({ remote: bare }));
      const res = await call(owner, 'knowledge.export', { showId: COURSE, version: '1.0.0' });
      expect(res.jobId).toBe('job_1');
      const { runKnowledgeExport } = await import('./ops/study.ts');
      const pushed = await runKnowledgeExport(queued[0]!);
      expect(pushed).toMatchObject({ branch: 'release/1.0.0', tag: 'v1.0.0' });
      const refs = execFileSync('git', ['ls-remote', bare], { encoding: 'utf8' });
      expect(refs).toContain('refs/heads/release/1.0.0');
      expect(refs).toContain('refs/tags/v1.0.0');
      expect(refs).not.toContain('refs/heads/main');
      const skillMd = execFileSync(
        'git',
        ['--git-dir', bare, 'show', 'v1.0.0:skills/claude-retries/SKILL.md'],
        {
          encoding: 'utf8',
        },
      );
      expect(skillMd).toContain('(Retries, claim 1)');
      expect(skillMd).not.toContain('## Evals');
      const sources = execFileSync('git', ['--git-dir', bare, 'show', 'v1.0.0:SOURCES.md'], {
        encoding: 'utf8',
      });
      expect(sources).toContain('Handling API errors — https://docs.example.test/errors (primary)');
      // the same version again: conflict, nothing overwritten
      expect(await codeOf(runKnowledgeExport(queued[0]!))).toBe('conflict');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('exports an agent page with its notes outside agents/', async () => {
    const { owner, agent } = await skillSetup();
    const page = await call(
      agent,
      'wiki.upsert',
      {
        showId: COURSE,
        kind: 'agent',
        title: 'Retry reviewer',
        bodyMd: skillBody().replace('allowed-tools:', 'tools:'),
      },
      'mcp',
    );
    await gatesFor(agent, page.id);
    await call(owner, 'wiki.approve', { pageId: page.id, revision: page.revision });
    const dry = await call(owner, 'knowledge.export', {
      showId: COURSE,
      version: '1.0.0',
      dryRun: true,
    });
    const paths = dry.files.map((f: { path: string }) => f.path);
    // Claude Code loads every .md under agents/ as an agent: only the agent itself goes there.
    expect(paths.filter((p: string) => p.startsWith('agents/'))).toEqual([
      'agents/claude-retries.md',
    ]);
    expect(paths).toEqual(
      expect.arrayContaining([
        'docs/agents/claude-retries/EVALS.md',
        'docs/agents/claude-retries/SECURITY.md',
      ]),
    );
  });
});

describe('review fixes', () => {
  async function skillSetup(title = 'Claude retries', name = 'claude-retries') {
    const ctx = await setup();
    const skill = await call(
      ctx.agent,
      'wiki.upsert',
      {
        showId: COURSE,
        kind: 'skill',
        title,
        bodyMd: skillBody().replace('name: claude-retries', `name: ${name}`),
      },
      'mcp',
    );
    return { ...ctx, skill };
  }
  const passGates = async (agent: Actor, pageId: string) => {
    for (const gate of ['evals', 'trigger', 'security', 'validation'] as const)
      await call(
        agent,
        'wiki.recordGate',
        { pageId, gate, result: 'pass', runId: `run-${gate}` },
        'mcp',
      );
  };
  const issuesOf = async (owner: Actor, title = 'Claude retries') =>
    (await lint(owner)).skills.find((s) => s.title === title)?.issues.map((i) => i.gate) ?? [];
  const lastChange = async (entity: string) => {
    const [c] = await db
      .select()
      .from(changes)
      .where(eq(changes.entity, entity as never))
      .orderBy(desc(changes.at))
      .limit(1);
    return c!;
  };

  it('re-approves the same revision after a cited claim changed', async () => {
    const { owner, agent, page, skill } = await skillSetup();
    await passGates(agent, skill.id);
    await call(owner, 'wiki.approve', { pageId: skill.id, revision: skill.revision });
    await new Promise((r) => setTimeout(r, 5));
    await call(
      agent,
      'wiki.patch',
      {
        pageId: page.id,
        edits: [{ find: 'backoff and jitter —', replace: 'backoff, jitter and a cap —' }],
      },
      'mcp',
    );
    expect(await issuesOf(owner)).toContain('versions');
    await new Promise((r) => setTimeout(r, 5));
    await passGates(agent, skill.id);
    await call(owner, 'wiki.approve', { pageId: skill.id, revision: skill.revision });
    expect(await issuesOf(owner)).toEqual([]);
  });

  it("a claim's swapped evidence counts as a change", async () => {
    const { agent, page } = await setup();
    const before = await db.select().from(wikiClaims).where(eq(wikiClaims.pageId, page.id));
    await new Promise((r) => setTimeout(r, 5));
    await call(
      agent,
      'wiki.patch',
      { pageId: page.id, edits: [{ find: '(@doc:doc_blog#', replace: '(@doc:doc_retry#' }] },
      'mcp',
    );
    const after = await db.select().from(wikiClaims).where(eq(wikiClaims.pageId, page.id));
    expect(after[0]!.changedAt.getTime()).toBe(before[0]!.changedAt.getTime());
    expect(after[1]!.changedAt.getTime()).toBeGreaterThan(before[1]!.changedAt.getTime());
  });

  it('undoes an approval and a gate result; an agent may not undo an approval', async () => {
    const { owner, agent, skill } = await skillSetup();
    await passGates(agent, skill.id);
    await call(owner, 'wiki.approve', { pageId: skill.id, revision: skill.revision });
    const approval = await lastChange('wiki_approval');
    expect(
      await codeOf(call(agent, 'test.revert' as OpName, { changeId: approval.id }, 'mcp')),
    ).toBe('forbidden');
    expect(await issuesOf(owner)).toEqual([]);
    await call(owner, 'test.revert' as OpName, { changeId: approval.id });
    expect(await issuesOf(owner)).toEqual(['approval']);
    const gate = await lastChange('wiki_gate_result');
    await call(agent, 'test.revert' as OpName, { changeId: gate.id }, 'mcp');
    expect(await issuesOf(owner)).toEqual(['validation', 'approval']);
  });

  it('caps gate records per page per hour', async () => {
    const { agent, skill } = await skillSetup();
    const record = (runId: string) =>
      call(
        agent,
        'wiki.recordGate',
        { pageId: skill.id, gate: 'evals', result: 'pass', runId },
        'mcp',
      );
    for (let i = 0; i < 30; i++) await record(`r${i}`);
    expect(await codeOf(record('r31'))).toBe('conflict');
  });

  it('a page approved then edited blocks the release unless excluded on purpose', async () => {
    const { owner, agent, skill } = await skillSetup();
    const other = await call(
      agent,
      'wiki.upsert',
      {
        showId: COURSE,
        kind: 'skill',
        title: 'Other skill',
        bodyMd: skillBody().replace('name: claude-retries', 'name: other-skill'),
      },
      'mcp',
    );
    for (const p of [skill, other]) {
      await passGates(agent, p.id);
      await call(owner, 'wiki.approve', { pageId: p.id, revision: p.revision });
    }
    await call(agent, 'wiki.patch', { pageId: other.id, append: '\nMore notes.' }, 'mcp');
    let r = await call(owner, 'knowledge.export', {
      showId: COURSE,
      version: '1.1.0',
      dryRun: true,
    });
    expect(r.ok).toBe(false);
    r = await call(owner, 'knowledge.export', {
      showId: COURSE,
      version: '1.1.0',
      dryRun: true,
      exclude: [other.id],
    });
    expect(r.ok).toBe(true);
    expect(r.excluded).toEqual([other.id]);
    expect(r.files.map((f: { path: string }) => f.path)).not.toContain(
      'skills/other-skill/SKILL.md',
    );
  });

  it('a long claim blocks the export; shipped files carry document titles, never ids', async () => {
    const { owner, agent, skill } = await skillSetup();
    await passGates(agent, skill.id);
    await call(owner, 'wiki.approve', { pageId: skill.id, revision: skill.revision });
    const byName = await wikiNames(db as never, { showId: COURSE, teamId: 'team_study' });
    const space = { id: COURSE, name: 'Claude Apps' };
    let tree = await buildExport(db as never, space, '1.0.0', byName);
    expect(tree.ok).toBe(true);
    const all = tree.files.map((f) => f.content).join('\n');
    expect(all).not.toContain('doc_retry');
    expect(all).not.toContain('@doc:');
    expect(all).toContain('Handling API errors');
    // README.md always; LICENSE and plugin.json license/author only when the space sets them
    const file = (t: typeof tree, path: string) => t.files.find((f) => f.path === path)?.content;
    const readme = file(tree, 'README.md')!;
    expect(readme).toContain(
      '- **claude-retries**: Use when a service calls the Claude API and must survive overloads.',
    );
    expect(readme).toContain('claude --plugin-dir');
    expect(readme).not.toContain('/plugin marketplace add');
    expect(readme).toContain('No license specified.');
    expect(readme).not.toContain('e.g.');
    expect(longQuotes(readme)).toEqual([]);
    expect(file(tree, 'LICENSE')).toBeUndefined();
    expect(JSON.parse(file(tree, '.claude-plugin/plugin.json')!)).not.toHaveProperty('license');
    const licensed = await buildExport(
      db as never,
      { ...space, pluginLicense: 'MIT', pluginAuthor: 'Ada Lovelace', pluginRepo: 'octo/retries' },
      '1.0.0',
      byName,
    );
    expect(JSON.parse(file(licensed, '.claude-plugin/plugin.json')!)).toMatchObject({
      license: 'MIT',
      author: { name: 'Ada Lovelace' },
    });
    expect(file(licensed, 'LICENSE')).toContain(
      `Copyright (c) ${new Date().getUTCFullYear()} Ada Lovelace`,
    );
    expect(file(licensed, 'LICENSE')).toContain('Permission is hereby granted, free of charge');
    expect(file(licensed, 'README.md')).toContain('/plugin marketplace add octo/retries');
    expect(file(licensed, 'README.md')).toContain('/plugin install ');
    expect(file(licensed, 'README.md')).toMatch(/git clone --branch v\d+\.\d+\.\d+ /);
    expect(file(licensed, 'README.md')).toContain('MIT. See LICENSE.');
    const retries = await call(owner, 'wiki.get', { showId: COURSE, title: 'Retries' });
    await call(
      agent,
      'wiki.upsert',
      {
        showId: COURSE,
        pageId: retries.id,
        kind: 'practice',
        title: 'Retries',
        bodyMd: practice().replace(
          'Retry 529s with exponential backoff and jitter',
          'Retry 529s. Use exponential backoff. Add jitter',
        ),
      },
      'mcp',
    );
    tree = await buildExport(db as never, space, '1.0.0', byName);
    expect(tree.ok).toBe(false);
    expect(tree.pages[0]!.issues.map((i) => i.gate)).toContain('copyright');
  });

  it('doc citations on team pages lint as team_page; moving into a course re-indexes them', async () => {
    const { owner } = await setup();
    const team = await call(owner, 'wiki.upsert', {
      teamId: 'team_study',
      kind: 'concept',
      title: 'Backoff',
      bodyMd: 'See [errors](@doc:doc_retry#"retry with exponential backoff").',
    });
    const s = (await call(owner, 'wiki.lint', { teamId: 'team_study' })).study as StudyLint;
    expect(s.docCitations[0]!.items[0]!.status).toBe('team_page');
    let [row] = await db
      .select()
      .from(wikiDocCitations)
      .where(eq(wikiDocCitations.fromPageId, team.id));
    expect(row!.snapshotId).toBeNull();
    await call(owner, 'wiki.move', { pageId: team.id, showId: COURSE });
    [row] = await db
      .select()
      .from(wikiDocCitations)
      .where(and(eq(wikiDocCitations.fromPageId, team.id), eq(wikiDocCitations.ord, 1)));
    expect(row!.snapshotId).toBe('snap_1');
  });
});

describe('evidence integrity', () => {
  const gates = async (agent: Actor, pageId: string) => {
    for (const gate of ['evals', 'trigger', 'security', 'validation'] as const)
      await call(agent, 'wiki.recordGate', { pageId, gate, result: 'pass', runId: 'r' }, 'mcp');
  };
  const skillOf = async (owner: Actor, title: string) =>
    (await lint(owner)).skills.find((s) => s.title === title)!;

  it('weak and contested claims hold a skill back; a withdrawn document counts for nothing', async () => {
    const { owner, agent, page } = await setup();
    // claim-2 is contested and has one community citation (weak).
    const contested = await call(
      agent,
      'wiki.upsert',
      {
        showId: COURSE,
        kind: 'skill',
        title: 'Capped retries',
        bodyMd: skillBody('- Cap retries at five [[Retries#claim-2]].'),
      },
      'mcp',
    );
    let s = await skillOf(owner, 'Capped retries');
    expect(s.blockers.map((i) => i.message)).toEqual([
      expect.stringContaining('[[Retries#claim-2]] is weak'),
      expect.stringContaining('[[Retries#claim-2]] is contested: name it under "## Notes"'),
      'evals: no result recorded yet',
      'trigger: no result recorded yet',
      'security: no result recorded yet',
      'validation: no result recorded yet',
    ]);
    // Notes may name the claim's page by an alias.
    await call(agent, 'wiki.patch', { pageId: page.id, aliases: ['Retry policy'] }, 'mcp');
    await call(
      agent,
      'wiki.patch',
      {
        pageId: contested.id,
        edits: [
          {
            find: '- Retries add latency: cap the total wait.',
            replace:
              '- Retries add latency: cap the total wait.\n- [[Retry policy#claim-2]] is contested: we cap at five.',
          },
        ],
      },
      'mcp',
    );
    s = await skillOf(owner, 'Capped retries');
    expect(s.issues.filter((i) => i.gate === 'traceability')).toEqual([
      expect.objectContaining({ message: expect.stringContaining('is weak') }),
    ]);

    // A clean skill on claim-1, approved; then its document is withdrawn.
    const skill = await call(
      agent,
      'wiki.upsert',
      { showId: COURSE, kind: 'skill', title: 'Claude retries', bodyMd: skillBody() },
      'mcp',
    );
    await gates(agent, skill.id);
    await call(owner, 'wiki.approve', { pageId: skill.id, revision: skill.revision });
    expect((await skillOf(owner, 'Claude retries')).issues).toEqual([]);
    docs.get('doc_retry')!.withdrawn = true;
    const l = await lint(owner);
    expect(l.docCitations.flatMap((p) => p.items.map((i) => [i.docId, i.status]))).toContainEqual([
      'doc_retry',
      'withdrawn',
    ]);
    expect(l.claims.find((c) => c.title === 'Retries')!.issues).toContainEqual(
      expect.stringMatching(/^claim-1: needs a primary .*not approved/),
    );
    s = l.skills.find((x) => x.title === 'Claude retries')!;
    expect(s.issues.map((i) => i.gate)).toEqual(['traceability', 'versions']);
    expect(s.approvable).toBe(false);
    const dry = await call(owner, 'knowledge.export', {
      showId: COURSE,
      version: '1.0.0',
      dryRun: true,
    });
    expect(dry.ok).toBe(false);
  });

  it('lints crowded, unlinked superseded and contradicted consensus claims', async () => {
    const { owner, agent, page } = await setup();
    const cite = '[errors](@doc:doc_retry#"retry with exponential backoff")';
    await call(
      agent,
      'wiki.patch',
      {
        pageId: page.id,
        append: [
          `- Back off on 429 too — status: consensus; applies: any; checked: ${today}; ${cite} ${cite} ${cite} ${cite}`,
          `- Retry forever — status: superseded; applies: any; checked: ${today}; ${cite}`,
          `- Retry twice — status: superseded; applies: any; checked: ${today}; superseded by [[Retries#claim-1]] ${cite}`,
        ].join('\n'),
      },
      'mcp',
    );
    await call(
      agent,
      'wiki.upsert',
      {
        showId: COURSE,
        kind: 'source',
        title: 'Retry myths',
        bodyMd:
          '## Supports\n- [[Retries#claim-2]] — yes\n## Contradicts\n- [[Retries#claim-1]] — no',
      },
      'mcp',
    );
    const issues = (await lint(owner)).claims.find((c) => c.title === 'Retries')!.issues;
    expect(issues).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^claim-1: status consensus, but \[\[Retry myths\]\] lists it/),
        expect.stringMatching(/^claim-3: 4 citations/),
        expect.stringMatching(/^claim-4: superseded with no "superseded by/),
      ]),
    );
    expect(issues.join('\n')).not.toMatch(/claim-5|claim-2: status consensus/);
  });

  it('wiki.list citesDocument lists the citing pages and their claims', async () => {
    const { owner } = await setup();
    const res = await call(owner, 'wiki.list', { showId: COURSE, citesDocument: 'doc_blog' });
    expect(res.total).toBe(1);
    expect(res.pages[0]).toMatchObject({
      title: 'Retries',
      docCitationCount: 1,
      docClaims: ['claim-2'],
    });
    expect((await call(owner, 'wiki.list', { showId: COURSE, citesDocument: 'doc_x' })).total).toBe(
      0,
    );
  });
});

describe('hub and date filters', () => {
  it('wiki.list and wiki.search keep the pages of one topic hub, or changed since a time', async () => {
    const { agent, page } = await setup();
    const hub = await call(agent, 'wiki.upsert', {
      showId: COURSE,
      kind: 'concept',
      title: 'Reliability',
      aliases: ['Resilience'],
      bodyMd: 'Keeping calls working.',
    });
    await call(agent, 'wiki.patch', {
      pageId: page.id,
      edits: [{ find: '## Summary', replace: '**Hub:** [[resilience]]\n\n## Summary' }],
    });
    const other = await call(agent, 'wiki.upsert', {
      showId: COURSE,
      kind: 'risk',
      title: 'Cost blowups',
      bodyMd: '**Hub:** [[Spending]]\n\n## Summary\nRetries cost money.',
    });
    const titles = (r: { pages: { title: string }[] }) => r.pages.map((p) => p.title);
    for (const h of ['Reliability', 'RESILIENCE', hub.id])
      expect(titles(await call(agent, 'wiki.list', { showId: COURSE, hub: h }, 'mcp'))).toEqual([
        'Retries',
      ]);
    // A hub no page has yet still filters by the name written on the hub lines.
    expect(
      titles(await call(agent, 'wiki.list', { showId: COURSE, hub: 'spending' }, 'mcp')),
    ).toEqual(['Cost blowups']);
    const hits = await call(
      agent,
      'wiki.search',
      { showId: COURSE, query: 'retries', hub: 'Reliability' },
      'mcp',
    );
    expect(hits.hits.map((h: { pageId: string }) => h.pageId)).toEqual([page.id]);

    await db.execute(
      sql`update knowledge.wiki_pages set updated_at = '2026-01-01' where id <> ${other.id}`,
    );
    expect(
      titles(await call(agent, 'wiki.list', { showId: COURSE, updatedSince: '2026-06-01' }, 'mcp')),
    ).toEqual(['Cost blowups']);
    const recent = await call(
      agent,
      'wiki.search',
      { showId: COURSE, query: 'retries', updatedSince: '2026-06-01' },
      'mcp',
    );
    expect(recent.hits.map((h: { pageId: string }) => h.pageId)).toEqual([other.id]);
    expect(
      await codeOf(call(agent, 'wiki.list', { showId: COURSE, updatedSince: 'last week' }, 'mcp')),
    ).not.toBe('ok');
    expect(
      await codeOf(call(agent, 'wiki.list', { showId: COURSE, hub: 'wiki_nope0' }, 'mcp')),
    ).toBe('not_found');
    // A time without a zone is refused (it would depend on the server's).
    expect(
      await codeOf(
        call(agent, 'wiki.list', { showId: COURSE, updatedSince: '2026-06-01T12:00' }, 'mcp'),
      ),
    ).not.toBe('ok');
    // Spacing and case on the hub line don't matter.
    await call(agent, 'wiki.upsert', {
      showId: COURSE,
      kind: 'risk',
      title: 'Spaced',
      bodyMd: '**Hub:** [[  reliability\t]]\n\n## Summary\nx',
    });
    expect(
      (await call(agent, 'wiki.list', { showId: COURSE, hub: 'Reliability' }, 'mcp')).pages.map(
        (p: { title: string }) => p.title,
      ),
    ).toEqual(['Retries', 'Spaced']);
    // A page of another team's wiki is not found as a hub.
    const elsewhere = await call(agent, 'wiki.upsert', {
      teamId: 'team_study',
      kind: 'concept',
      title: 'Elsewhere',
      bodyMd: 'x',
    });
    await db.execute(
      sql`insert into kernel.teams (id, name) values ('team_other', 'Other') on conflict do nothing`,
    );
    await db.execute(
      sql`update knowledge.wiki_pages set team_id = 'team_other' where id = ${elsewhere.id}`,
    );
    expect(
      await codeOf(call(agent, 'wiki.list', { showId: COURSE, hub: elsewhere.id }, 'mcp')),
    ).toBe('not_found');
  });
});

describe('smaller reads', () => {
  it('wiki.get returns one section, chosen claims, or no backlinks list', async () => {
    const { agent, page } = await setup();
    await call(agent, 'wiki.upsert', {
      showId: COURSE,
      kind: 'concept',
      title: 'Reliability',
      bodyMd: 'See [[Retries]].',
    });
    const full = await call(agent, 'wiki.get', { pageId: page.id }, 'mcp');
    expect(full.backlinks).toHaveLength(1);
    expect(full.partial).toBeUndefined();

    const sec = await call(agent, 'wiki.get', { pageId: page.id, section: 'claims' }, 'mcp');
    expect(sec.bodyMd.startsWith('## Claims\n- Retry 529s')).toBe(true);
    expect(sec.bodyMd).not.toContain('## Summary');
    expect(sec.partial).toEqual({ section: 'Claims', bodyChars: full.bodyMd.length });
    const err = await call(agent, 'wiki.get', { pageId: page.id, section: 'Setup' }, 'mcp').catch(
      (e: Error) => e,
    );
    expect(err).toMatchObject({ code: 'bad_request' });
    expect((err as Error).message).toContain('Its headings: Summary; Claims');

    const one = await call(
      agent,
      'wiki.get',
      { showId: COURSE, title: 'Retries', claims: ['claim-2', 'claim-9'], backlinks: false },
      'mcp',
    );
    expect(one.bodyMd).toMatch(/^- Cap retries at five — status: contested/);
    expect(one.bodyMd.split('\n')).toHaveLength(1);
    expect(one.partial).toMatchObject({ claims: ['claim-2'], missingClaims: ['claim-9'] });
    expect(one.backlinks).toEqual([]);
    expect(one.backlinkCount).toBe(1);
    expect(
      await codeOf(call(agent, 'wiki.get', { pageId: page.id, claims: ['claim-7'] }, 'mcp')),
    ).toBe('bad_request');
  });

  it('wiki.claims finds claims by words, status, tag, document and page', async () => {
    const { agent, page } = await setup();
    await call(agent, 'wiki.patch', {
      pageId: page.id,
      append: `- Old advice: retry at once — status: superseded; applies: any; checked: ${today}; [errors](@doc:doc_retry#"retry with exponential backoff")`,
    });
    const anchors = (r: { claims: { anchor: string }[] }) => r.claims.map((c) => c.anchor);
    const all = await call(agent, 'wiki.claims', { showId: COURSE }, 'mcp');
    expect(anchors(all)).toEqual(['claim-1', 'claim-2']);
    expect(all.claims[0]).toMatchObject({
      pageId: page.id,
      title: 'Retries',
      link: '[[Retries#claim-1]]',
      status: 'consensus',
      tags: ['latency'],
      docIds: ['doc_retry'],
      sources: 1,
      rank: null,
    });
    expect(
      anchors(await call(agent, 'wiki.claims', { showId: COURSE, query: 'cap five' }, 'mcp')),
    ).toEqual(['claim-2']);
    expect(
      anchors(await call(agent, 'wiki.claims', { showId: COURSE, status: ['superseded'] }, 'mcp')),
    ).toEqual(['claim-3']);
    expect(
      anchors(await call(agent, 'wiki.claims', { showId: COURSE, tags: ['latency'] }, 'mcp')),
    ).toEqual(['claim-1']);
    expect(
      anchors(await call(agent, 'wiki.claims', { showId: COURSE, documentId: 'doc_blog' }, 'mcp')),
    ).toEqual(['claim-2']);
    const paged = await call(agent, 'wiki.claims', { showId: COURSE, limit: 1 }, 'mcp');
    expect(paged.nextOffset).toBe(1);
    const outsider = await makeActor('mcp');
    expect(await codeOf(call(outsider, 'wiki.claims', { showId: COURSE }, 'mcp'))).toBe(
      'not_found',
    );
  });
});

describe('wiki.search', () => {
  it('ranks pages, names the matching section and the hub, and stays inside readable wikis', async () => {
    const { agent, page } = await setup();
    const hub = await call(agent, 'wiki.upsert', {
      showId: COURSE,
      kind: 'concept',
      title: 'Reliability',
      bodyMd: 'Keeping calls to the API working.',
    });
    await call(agent, 'wiki.upsert', {
      showId: COURSE,
      kind: 'risk',
      title: 'Overload storms',
      bodyMd: `**Hub:** [[Reliability]]\n\n## Summary\nClients that retry at once make an overload worse.\n\n## Claims\n- Spread retries out with jitter — status: consensus; applies: any; checked: ${today}; [errors](@doc:doc_retry#"retry with exponential backoff")`,
    });

    const r = await call(agent, 'wiki.search', { showId: COURSE, query: 'jitter backoff' }, 'mcp');
    expect(r.hits[0]).toMatchObject({
      pageId: page.id,
      title: 'Retries',
      kind: 'practice',
      showId: COURSE,
      section: 'Claims',
    });
    expect(r.hits[0].snippet).toContain('«');
    // Citations read as their labels, not as raw Markdown.
    expect(r.hits[0].snippet).not.toContain('@doc:');
    const storms = await call(agent, 'wiki.search', { showId: COURSE, query: 'overload' }, 'mcp');
    expect(storms.hits[0]).toMatchObject({
      title: 'Overload storms',
      section: 'Summary',
      hub: { title: 'Reliability', pageId: hub.id },
    });

    // Aliases are searched; a hub in the team wiki resolves even when the team wiki isn't searched.
    const teamHub = await call(agent, 'wiki.upsert', {
      teamId: 'team_study',
      kind: 'concept',
      title: 'Throughput',
      bodyMd: 'Shared notes.',
    });
    await call(agent, 'wiki.upsert', {
      showId: COURSE,
      kind: 'decision',
      title: 'Queue first',
      aliases: ['Backpressure'],
      bodyMd: '**Hub:** [[Throughput]]\n\nPut a queue in front of the API.',
    });
    const alias = await call(agent, 'wiki.search', {
      showId: COURSE,
      query: 'backpressure',
      includeTeam: false,
    });
    expect(alias.hits).toHaveLength(1);
    expect(alias.hits[0]).toMatchObject({
      title: 'Queue first',
      hub: { title: 'Throughput', pageId: teamHub.id },
    });

    const kinds = await call(agent, 'wiki.search', {
      showId: COURSE,
      query: 'retry',
      kinds: ['risk'],
      limit: 1,
    });
    expect(kinds.hits.map((h: { kind: string }) => h.kind)).toEqual(['risk']);
    expect(kinds.nextOffset).toBeNull();

    const stranger = await makeActor('mcp');
    expect(await codeOf(call(stranger, 'wiki.search', { showId: COURSE, query: 'retry' }))).toBe(
      'not_found',
    );
  });
});

describe('wiki.communities', () => {
  it('groups pages by links and shared sources, leaves hubs out and flags uncovered groups', async () => {
    const { agent } = await setup(); // "Retries" cites doc_retry and doc_blog, with no hub line
    const up = (kind: string, title: string, bodyMd: string) =>
      call(agent, 'wiki.upsert', { showId: COURSE, kind, title, bodyMd });
    // Evaluation is on the topic map, but no page is filed under it yet.
    await up('hub', 'Course hub', '## Topics\n- [[Reliability]]\n- [[Cost]]\n- [[Evaluation]]');
    await up('concept', 'Reliability', '### Practices\n- [[Backoff]]\n- [[Timeouts]]');
    await up('concept', 'Cost', '### Practices\n- [[Budgets]]');
    const rel = (t: string, more: string) =>
      up('practice', t, `**Hub:** [[Reliability]]\n\n${more}`);
    await rel('Backoff', 'See [[Timeouts]]. [e](@doc:doc_retry#"retry with exponential backoff")');
    await rel('Timeouts', 'See [[Retries#claim-1]].');
    await rel('Circuit breakers', 'See [[Backoff]] and [[Timeouts]].');
    // A group no hub covers: two hubless pages and one under Cost, tied by links.
    await up('concept', 'Evals', 'See [[Graders]] and [[Budgets]].');
    await up('concept', 'Graders', 'See [[Budgets]]. Also relevant to [[Evaluation]].');
    await up('concept', 'Evaluation', 'What to measure.');
    await up('practice', 'Budgets', '**Hub:** [[Cost]]\n\nSee [[Evals]].');
    await up('concept', 'Loner', 'Nothing links here.');

    const all = await call(agent, 'wiki.communities', { showId: COURSE }, 'mcp');
    expect(all).toMatchObject({ pages: 8, isolated: 1, small: 0, total: 2 });
    const titles = all.communities.map((c: { pages: { title: string }[] }) =>
      c.pages.map((p) => p.title).sort(),
    );
    expect(titles).toEqual([
      ['Backoff', 'Circuit breakers', 'Retries', 'Timeouts'],
      ['Budgets', 'Evals', 'Graders'],
    ]);
    expect(all.communities[0]).toMatchObject({
      size: 4,
      mainHub: { title: 'Reliability', share: 0.75 },
      covered: true,
      hubless: 1,
      documents: [
        { documentId: 'doc_retry', title: 'Handling API errors', pages: 2 },
        { documentId: 'doc_blog', title: 'A community post', pages: 1 },
      ],
    });
    expect(all.communities[0].hubs[0].pageId).toBeTruthy();
    expect(all.communities[1]).toMatchObject({ covered: false, hubless: 2 });

    const open = await call(agent, 'wiki.communities', { showId: COURSE, uncovered: true });
    expect(open.communities.map((c: { size: number }) => c.size)).toEqual([3]);
    expect(open.communities[0].id).toBe('c2'); // numbered before the filter
    const big = await call(agent, 'wiki.communities', { showId: COURSE, minSize: 4 });
    expect(big).toMatchObject({ total: 1, small: 1 });

    // One community read in parts.
    const fingerprint = all.communities[0].fingerprint;
    expect(fingerprint).toMatch(/^[0-9a-f]{12}$/);
    expect(all.communities[1].fingerprint).not.toBe(fingerprint);
    const first = await call(agent, 'wiki.communities', {
      showId: COURSE,
      community: 'c1',
      fingerprint,
      pagesPerCommunity: 3,
    });
    expect(first.communities).toHaveLength(1);
    expect(first.communities[0]).toMatchObject({ id: 'c1', nextPageOffset: 3 });
    const rest = await call(agent, 'wiki.communities', {
      showId: COURSE,
      community: 'c1',
      pagesPerCommunity: 3,
      pageOffset: 3,
    });
    expect(rest.communities[0].nextPageOffset).toBeNull();
    expect(
      [...first.communities[0].pages, ...rest.communities[0].pages]
        .map((p: { title: string }) => p.title)
        .sort(),
    ).toEqual(titles[0]);
    expect(await codeOf(call(agent, 'wiki.communities', { showId: COURSE, community: 'c9' }))).toBe(
      'not_found',
    );

    expect(
      await codeOf(
        call(agent, 'wiki.communities', { showId: COURSE, fingerprint: 'abcdef012345' }),
      ),
    ).toBe('bad_request');

    // A page under a hub stays content even when another page names it on its hub line.
    await up('practice', 'Stray', '**Hub:** [[Backoff]]\n\nSee [[Timeouts]].');
    const stray = await call(agent, 'wiki.communities', { showId: COURSE, pagesPerCommunity: 20 });
    expect(stray.pages).toBe(9);
    // c1 gained a page: its old fingerprint no longer matches.
    expect(stray.communities[0].fingerprint).not.toBe(fingerprint);
    expect(
      await codeOf(
        call(agent, 'wiki.communities', { showId: COURSE, community: 'c1', fingerprint }),
      ),
    ).toBe('conflict');

    const stranger = await makeActor('mcp');
    expect(await codeOf(call(stranger, 'wiki.communities', { showId: COURSE }))).toBe('not_found');
  });

  it('matches theme pages to communities, says what changed since and finds orphans', async () => {
    const { agent } = await setup();
    const up = (kind: string, title: string, bodyMd: string) =>
      call(agent, 'wiki.upsert', { showId: COURSE, kind, title, bodyMd });
    await up('hub', 'Course hub', '## Topics\n- [[Reliability]]\n- [[Cost]]');
    await up('concept', 'Reliability', 'Retries and friends.');
    const rel = (t: string, more: string) =>
      up('practice', t, `**Hub:** [[Reliability]]\n\n${more}`);
    await rel('Backoff', 'See [[Timeouts]]. [e](@doc:doc_retry#"retry with exponential backoff")');
    await rel('Timeouts', 'See [[Retries#claim-1]].');
    await rel('Circuit breakers', 'See [[Backoff]] and [[Timeouts]].');
    await up('concept', 'Evals', 'See [[Graders]] and [[Budgets]].');
    await up('concept', 'Graders', 'See [[Budgets]].');
    await up('practice', 'Budgets', '**Hub:** [[Cost]]\n\nSee [[Evals]].');
    const theme = (title: string, members: string[]) =>
      up(
        'theme',
        title,
        `## Summary\nResilient calls.\n\n## Key claims\n- Retry with backoff [[Retries#claim-1]]\n\n## Disagreements\nNone.\n\n## Gaps\nNone.\n\n## Pages\n${members.map((m) => `- [[${m}]]`).join('\n')}`,
      );
    const resilience = await theme('Resilient calls', [
      'Backoff',
      'Timeouts',
      'Circuit breakers',
      'Retries',
    ]);
    await up('concept', 'Only themed', 'Nothing else links here.');
    await theme('Old theme', ['Evals', 'Deleted page', 'Only themed']);

    const all = await call(agent, 'wiki.communities', { showId: COURSE });
    expect(all.pages).toBe(8); // themes are not nodes
    expect(all.isolated).toBe(1); // Only themed: a theme's ## Pages are no edges
    expect(all.communities[0].theme).toMatchObject({
      pageId: resilience.id,
      overlap: 1,
      added: 0,
      removed: 0,
      edited: 0,
      stale: false,
    });
    expect(all.communities[0].theme.addedPages).toBeUndefined();
    // Old theme shares 1 of 4 pages with the Cost group: no match, an orphan.
    expect(all.communities[1].theme).toBeNull();
    expect(all.orphanThemes).toEqual([{ pageId: expect.any(String), title: 'Old theme' }]);
    const needs = await call(agent, 'wiki.communities', { showId: COURSE, needsTheme: true });
    expect(needs.communities.map((c: { id: string }) => c.id)).toEqual(['c2']);

    // Lint: themes are never orphans, and a link from a theme reaches no page.
    const lint = await call(agent, 'wiki.lint', { showId: COURSE });
    const orphans = lint.orphans.map((o: { title: string }) => o.title);
    expect(orphans).toContain('Only themed');
    expect(orphans).not.toContain('Resilient calls');
    expect(orphans).not.toContain('Old theme');

    // A theme hit in search carries the hubs of the pages it covers.
    const found = await call(agent, 'wiki.search', {
      showId: COURSE,
      query: 'resilient',
      meaning: false,
    });
    const hit = found.hits.find((h: { pageId: string }) => h.pageId === resilience.id);
    expect(hit.hubs).toEqual([{ title: 'Reliability', pageId: expect.any(String), pages: 3 }]);
    expect(found.hits.find((h: { kind: string }) => h.kind !== 'theme')?.hubs).toBeUndefined();

    // An edit and a new page make the theme stale; one community lists which pages.
    await new Promise((r) => setTimeout(r, 5));
    await rel(
      'Backoff',
      'See [[Timeouts]] and [[Jitter]]. [e](@doc:doc_retry#"retry with exponential backoff")',
    );
    await up('practice', 'Jitter', '**Hub:** [[Reliability]]\n\nSee [[Backoff]] and [[Timeouts]].');
    const now = await call(agent, 'wiki.communities', { showId: COURSE });
    const c1 = now.communities[0];
    expect(c1.theme).toMatchObject({ added: 1, removed: 0, edited: 1, stale: true, overlap: 0.8 });
    const one = await call(agent, 'wiki.communities', {
      showId: COURSE,
      community: c1.id,
      fingerprint: c1.fingerprint,
    });
    expect(one.communities[0].theme).toMatchObject({
      addedPages: [{ pageId: expect.any(String), title: 'Jitter' }],
      removedPages: [],
      editedPages: [{ pageId: expect.any(String), title: 'Backoff' }],
    });
    const stale = await call(agent, 'wiki.communities', { showId: COURSE, needsTheme: true });
    expect(stale.communities.map((c: { id: string }) => c.id)).toEqual(['c1', 'c2']);
  });

  it('splits a community within, and matches sub-themes under its theme', async () => {
    const { agent } = await setup();
    const up = (kind: string, title: string, bodyMd: string) =>
      call(agent, 'wiki.upsert', { showId: COURSE, kind, title, bodyMd });
    // Two triangles joined by one link: one community at a low resolution, two within it.
    await up('concept', 'A1', 'See [[A2]] and [[A3]] and [[B1]].');
    await up('concept', 'A2', 'See [[A3]].');
    await up('concept', 'A3', 'See [[A1]].');
    await up('concept', 'B1', 'See [[B2]] and [[B3]].');
    await up('concept', 'B2', 'See [[B3]].');
    await up('concept', 'B3', 'See [[B1]].');
    // Retries (from setup) cites documents no other page cites: isolated.
    const theme = (title: string, members: string[], parent?: string) =>
      up(
        'theme',
        title,
        `${parent ? `**Parent:** [[${parent}]]\n\n` : ''}## Summary\nS.\n\n## Key claims\n- None.\n\n## Disagreements\nNone.\n\n## Gaps\nNone.\n\n## Pages\n${members.map((m) => `- [[${m}]]`).join('\n')}`,
      );
    const all = await theme('Theme: All', ['A1', 'A2', 'A3', 'B1', 'B2', 'B3']);
    const a = await theme('Theme: A', ['A1', 'A2', 'A3'], 'Theme: All');
    await theme('Theme: Lost', ['B1', 'B2', 'B3'], 'No such theme');
    // Merged below resolution ~0.29 (one bridge), split at 1.
    const res = { showId: COURSE, resolution: 0.2 };

    const top = await call(agent, 'wiki.communities', res);
    expect(top.communities).toHaveLength(1);
    expect(top.communities[0]).toMatchObject({
      id: 'c1',
      size: 6,
      subThemes: 1,
      theme: { pageId: all.id, stale: false },
    });
    // A sub-theme is not matched at the top level; one whose parent is gone is an orphan.
    expect(top.orphanThemes.map((t: { title: string }) => t.title)).toEqual(['Theme: Lost']);

    const within = await call(agent, 'wiki.communities', { ...res, within: 'c1' });
    expect(within.communities.map((c: { id: string; size: number }) => [c.id, c.size])).toEqual([
      ['c1.1', 3],
      ['c1.2', 3],
    ]);
    const ofA = within.communities.find((c: { theme: unknown }) => c.theme);
    expect(ofA.theme).toMatchObject({ pageId: a.id, overlap: 1, stale: false });
    expect(ofA.subThemes).toBeUndefined();
    expect(within.orphanThemes).toEqual([]);
    const needs = await call(agent, 'wiki.communities', { ...res, within: 'c1', needsTheme: true });
    expect(needs.communities).toHaveLength(1);
    expect(needs.communities[0].id).not.toBe(ofA.id);

    // One sub-community by id and fingerprint.
    const one = await call(agent, 'wiki.communities', {
      ...res,
      community: ofA.id,
      fingerprint: ofA.fingerprint,
    });
    expect(one.communities[0].pages.map((p: { title: string }) => p.title).sort()).toEqual([
      'A1',
      'A2',
      'A3',
    ]);
    expect(await codeOf(call(agent, 'wiki.communities', { ...res, within: 'c9' }))).toBe(
      'not_found',
    );
    expect(
      await codeOf(call(agent, 'wiki.communities', { ...res, within: 'c2', community: 'c1.1' })),
    ).toBe('bad_request');
  });

  it('wiki.search places a theme after the third of its pages near the top', async () => {
    const { agent } = await setup();
    const up = (kind: string, title: string, bodyMd: string) =>
      call(agent, 'wiki.upsert', { showId: COURSE, kind, title, bodyMd });
    await up('concept', 'Stripes A', 'A zebra crossing, zebra zebra.');
    await up('concept', 'Stripes B', 'A zebra crossing.');
    await up('concept', 'Stripes C', 'Another zebra.');
    await up(
      'theme',
      'Theme: Road markings',
      '## Summary\nPainted lines.\n\n## Key claims\n- None.\n\n## Disagreements\nNone.\n\n## Gaps\nNone.\n\n## Pages\n- [[Stripes A]]\n- [[Stripes B]]\n- [[Stripes C]]',
    );
    const search = (query: string) =>
      call(agent, 'wiki.search', { showId: COURSE, query, meaning: false });
    const many = await search('zebra');
    expect(
      many.hits
        .slice(0, 3)
        .map((h: { title: string }) => h.title)
        .sort(),
    ).toEqual(['Stripes A', 'Stripes B', 'Stripes C']);
    expect(many.hits.map((h: { title: string }) => h.title)[3]).toBe('Theme: Road markings');
    expect(many.hits[3]).toMatchObject({ kind: 'theme', matchedBy: 'community' });
    // Two of its pages: not enough to bring the theme in.
    const two = await search('crossing');
    expect(two.hits.map((h: { kind: string }) => h.kind)).not.toContain('theme');
    // Without the theme kind, no theme moves.
    const kinds = await call(agent, 'wiki.search', {
      showId: COURSE,
      query: 'zebra',
      meaning: false,
      kinds: ['concept'],
    });
    expect(kinds.hits).toHaveLength(3);
  });
});

describe('lint for the research pipeline', () => {
  const claimLine = (text: string, cites: string) =>
    `- ${text} — status: consensus; applies: any; checked: ${today}; ${cites}`;

  it('counts one publisher once, checks figures, reads Contradicts items only (#577 #582 #588)', async () => {
    const { owner, agent } = await setup();
    for (const [id, url, text] of [
      [
        'doc_sdm1',
        'https://www.strongdm.com/blog/factory',
        'Agents write the code. Humans review.',
      ],
      ['doc_sdm2', 'https://docs.strongdm.com/factory', 'Agents write the code. Tests decide.'],
      ['doc_other', 'https://example.org/post', 'Agents write the code in our shop too.'],
    ] as const)
      docs.set(id, {
        course: COURSE,
        title: id,
        url,
        trust: 'community',
        snapshots: [{ id: `snap_${id}`, text, at: day('2026-10-01') }],
      });
    const q = (doc: string) => `[s](@doc:${doc}#"Agents write the code")`;
    await call(
      agent,
      'wiki.upsert',
      {
        showId: COURSE,
        kind: 'practice',
        title: 'Factories',
        bodyMd: [
          '## Summary',
          'x',
          '## Claims',
          claimLine('Agents write the code', `${q('doc_sdm1')} ${q('doc_sdm2')}`),
          claimLine('Agents write the code elsewhere', `${q('doc_sdm1')} ${q('doc_other')}`),
          claimLine(
            'Agents wrote 40.3% of the code',
            '[e](@doc:doc_retry#"retry with exponential backoff")',
          ),
        ].join('\n'),
      },
      'mcp',
    );
    await call(
      agent,
      'wiki.upsert',
      {
        showId: COURSE,
        kind: 'source',
        title: 'Factory notes',
        bodyMd: [
          '## Supports',
          '- [[Factories#claim-3]]',
          '## Contradicts',
          'None found. It complements [[Factories#claim-1]].',
          '- [[Factories#claim-2]] (qualifies) — only for greenfield code',
          '- [[Factories#claim-3]] — says 20%',
        ].join('\n'),
      },
      'mcp',
    );
    const issues = (await lint(owner)).claims.find((c) => c.title === 'Factories')!.issues;
    expect(issues).toEqual([
      'claim-1: needs a primary or reputable source, or two community ones — community citations all from one publisher (strongdm.com): count as one source',
      'claim-3: number "40.3%" is in none of its quotes',
      'claim-3: status consensus, but [[Factory notes]] lists it under ## Contradicts: mark it contested (or fix the source page)',
    ]);
  });

  it('lists cited documents with no source page (#579)', async () => {
    const { owner, agent } = await setup();
    docs.set('doc_far', {
      course: COURSE,
      title: 'Far away',
      url: 'https://far.example.test/x',
      trust: 'primary',
      snapshots: [{ id: 'snap_far', text: 'Far text here.', at: day('2026-10-01') }],
    });
    await call(
      agent,
      'wiki.upsert',
      {
        showId: COURSE,
        kind: 'risk',
        title: 'Far risk',
        bodyMd: `## Summary\nx\n## Claims\n${claimLine('Far', '[f](@doc:doc_far#"Far text here")')}`,
      },
      'mcp',
    );
    // doc_retry has a source page by its **Document:** line, doc_blog by its own citation.
    await call(agent, 'wiki.upsert', {
      showId: COURSE,
      kind: 'source',
      title: 'Handling API errors',
      bodyMd:
        '**Hub:** [[Retries]] · **Document:** [Handling API errors](https://docs.example.test/errors/) · **Trust:** primary\n## Summary\nx',
    });
    await call(agent, 'wiki.upsert', {
      showId: COURSE,
      kind: 'source',
      title: 'A community post',
      bodyMd: '## Summary\n[p](@doc:doc_blog#"We cap retries at five")',
    });
    // A document with no text yet can't be read into a source page: not listed.
    docs.set('doc_empty', {
      course: COURSE,
      title: 'Not fetched',
      url: 'https://empty.example.test/',
      trust: 'primary',
      snapshots: [],
    });
    await call(agent, 'wiki.patch', {
      pageId: (await call(owner, 'wiki.get', { showId: COURSE, title: 'Far risk' })).id,
      append: claimLine('Empty', '[e](@doc:doc_empty#"anything")'),
    });
    const s = await lint(owner);
    expect(s.docsWithoutSourcePage).toEqual([
      { documentId: 'doc_far', title: 'Far away', citedBy: ['Far risk'] },
    ]);
    expect(s.counts.docsWithoutSourcePage).toBe(1);
  });

  it('reports a theme outside 5–12 key claims as layout, on save and in lint (#587)', async () => {
    const { owner, agent } = await setup();
    const body = [
      '## Summary',
      'x',
      '## Key claims',
      ...Array.from({ length: 13 }, (_, i) => `- point ${i} [[Retries#claim-1]]`),
      '## Disagreements',
      'None found.',
      '## Gaps',
      'None noted.',
      '## Pages',
      '- [[Retries]]',
    ].join('\n');
    const saved = await call(agent, 'wiki.upsert', {
      showId: COURSE,
      kind: 'theme',
      title: 'Theme: Retries',
      bodyMd: body,
      compact: false,
    });
    expect(saved.layout).toEqual([expect.stringContaining('"## Key claims" has 13 items')]);
    const r = await call(owner, 'wiki.lint', { showId: COURSE });
    expect(r.layout).toEqual([
      expect.objectContaining({
        title: 'Theme: Retries',
        issues: [expect.stringContaining('has 13 items')],
      }),
    ]);
  });

  it('narrows its lists with countsOnly, only, pageIds and updatedSince; no toolWords (#584)', async () => {
    const { owner, agent, page } = await setup();
    const other = await call(agent, 'wiki.upsert', {
      showId: COURSE,
      kind: 'risk',
      title: 'Weak risk',
      bodyMd: `## Summary\nFrom the transcript.\n## Claims\n${claimLine('Weak', '[p](@doc:doc_blog#"We cap retries at five")')}`,
    });
    const full = await call(owner, 'wiki.lint', { showId: COURSE });
    expect(full.toolWords).toEqual([]);
    expect(full.counts.toolWords).toBe(0);
    expect(full.study.claims.map((c: { title: string }) => c.title).sort()).toEqual([
      'Retries',
      'Weak risk',
    ]);
    const counts = await call(owner, 'wiki.lint', { showId: COURSE, countsOnly: true });
    expect(counts.counts).toEqual(full.counts);
    expect(counts.study.counts).toEqual(full.study.counts);
    expect(counts.study.claims).toEqual([]);
    expect(counts.orphans).toEqual([]);
    const only = await call(owner, 'wiki.lint', { showId: COURSE, only: ['claims'] });
    expect(only.study.claims).toHaveLength(2);
    expect(only.orphans).toEqual([]);
    expect(only.study.skills).toEqual([]);
    const one = await call(owner, 'wiki.lint', { showId: COURSE, pageIds: [other.id] });
    expect(one.study.claims.map((c: { pageId: string }) => c.pageId)).toEqual([other.id]);
    expect(one.study.counts).toEqual(full.study.counts);
    const since = new Date(Date.now() + 60_000).toISOString();
    const none = await call(owner, 'wiki.lint', { showId: COURSE, updatedSince: since });
    expect(none.study.claims).toEqual([]);
    await db.execute(
      sql`update knowledge.wiki_pages set updated_at = '2020-01-01' where id = ${page.id}`,
    );
    const recent = await call(owner, 'wiki.lint', { showId: COURSE, updatedSince: '2025-01-01' });
    expect(recent.study.claims.map((c: { pageId: string }) => c.pageId)).toEqual([other.id]);
    expect(await codeOf(call(owner, 'wiki.lint', { showId: COURSE, only: ['nope'] }))).toBe(
      'bad_request',
    );
    // Every item list in the result is one narrowLint knows how to narrow by page, and back.
    const arrays = (o: object) =>
      Object.entries(o)
        .filter(([, v]) => Array.isArray(v))
        .map(([k]) => k);
    expect([...arrays(full), ...arrays(full.study)].sort()).toEqual([...lintListKeys()].sort());
    for (const [key, shape] of Object.entries({ ...CORE_LINT_LISTS, ...STUDY_LINT_LISTS }))
      expect([key, shape]).toEqual([key, expect.stringMatching(/^(pageId|pages|citedBy)$/)]);
  });
});
