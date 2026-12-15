// Study's wiki extensions on Workers: wiki.lint (with its study part: document citations, claims,
// skills), wiki.claims, wiki.communities, wiki.recordGate and wiki.approve. Ported from
// packages/knowledge/src/study.ops.test.ts, with real documents (the documents module's Workers
// copy in the same space object) instead of a fake host.

import { runInDurableObject } from 'cloudflare:test';
import { teamMembers, teams } from '@nrvo/host';
import type { Actor } from '@nrvo/kernel';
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
  agent: Actor; // ana's agent
  stranger: Actor;
  teamId: string;
  spaceId: string;
  retry: string; // primary document
  blog: string; // community document
}

const RETRY_TEXT = 'For 529 overloaded errors, retry with exponential backoff and jitter.';

async function cast(): Promise<Cast> {
  const ana = await signUp('ana@study.test');
  const mo = await signUp('mo@study.test');
  const stranger = await signUp('stranger@study.test');
  const teamId = 'team_study';
  await runInDurableObject(account(), async (obj) => {
    await obj.db.insert(teams).values({ id: teamId, name: 'Study' });
    await obj.db.insert(teamMembers).values([
      { teamId, userId: ana.user.id, role: 'owner' },
      { teamId, userId: mo.user.id, role: 'member' },
    ]);
  });
  const { id: spaceId } = await call(ana, 'spaces.create', { teamId, name: 'Apps' });
  const agent: Actor = { ...ana, via: 'mcp', clientName: 'Test Agent' };
  await call(ana, 'sources.save', {
    spaceId,
    sources: [
      { kind: 'domain', value: 'example.com', trust: 'primary' },
      { kind: 'domain', value: 'other.org', trust: 'community' },
    ],
  });
  const add = async (url: string, title: string, text: string) => {
    const { document } = await call(ana, 'documents.propose', { spaceId, url });
    if (document.status !== 'approved')
      await call(ana, 'documents.approve', { documentId: document.id });
    await seedSnapshot(spaceId, document.id, {
      title,
      sections: [{ path: '1', heading: title, text }],
    });
    return document.id as string;
  };
  const retry = await add('https://docs.example.com/errors', 'Handling API errors', RETRY_TEXT);
  const blog = await add('https://blog.other.org/p', 'A community post', 'We cap retries at five.');
  return { ana, mo, agent, stranger, teamId, spaceId, retry, blog };
}

/** A new snapshot of a document (a refetch, then the fetch Workflow's steps). */
async function newSnapshot(c: Cast, documentId: string, title: string, text: string) {
  await inSpace(c.spaceId, (db) => db.update(jobs).set({ status: 'done' }));
  await call(c.ana, 'documents.refetch', { documentId });
  const sections: SeedSection[] = [{ path: '1', heading: title, text }];
  await seedSnapshot(c.spaceId, documentId, { title, sections });
}

const today = new Date().toISOString().slice(0, 10);
const practice = (c: Cast, extra = '') =>
  [
    '## Summary',
    'How to retry calls to the Claude API.',
    '## Claims',
    `- Retry 529s with exponential backoff and jitter — status: consensus; applies: Claude API; checked: ${today}; tags: latency; [errors](@doc:${c.retry}#"retry with exponential backoff")`,
    `- Cap retries at five — status: contested; applies: any; checked: ${today}; [post](@doc:${c.blog}#"We cap retries at five")`,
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

const save = (c: Cast, input: object) =>
  call(c.agent, 'wiki.upsert', { spaceId: c.spaceId, compact: false, ...input }, 'mcp');

async function withPractice() {
  const c = await cast();
  const page = await save(c, { kind: 'practice', title: 'Retries', bodyMd: practice(c) });
  return { c, page };
}

const lint = async (c: Cast, input: object = {}) =>
  call(c.ana, 'wiki.lint', { spaceId: c.spaceId, ...input });

describe('wiki.lint: document citations and claims', () => {
  it('a clean citation lints nothing; a newer snapshot is stale_snapshot, then changed, then gone', async () => {
    const { c, page } = await withPractice();
    let s = (await lint(c)).study;
    expect(s.docCitations).toEqual([]);
    expect(s.counts.docCitations).toBe(2);
    // claim-2 rests on one community source only.
    expect(s.claims).toEqual([
      expect.objectContaining({
        pageId: page.id,
        issues: ['claim-2: needs a primary or reputable source, or two community ones'],
      }),
    ]);
    await newSnapshot(c, c.retry, 'Handling API errors', `${RETRY_TEXT} New paragraph.`);
    s = (await lint(c)).study;
    expect(s.docCitations[0].items).toEqual([
      expect.objectContaining({ docId: c.retry, status: 'stale_snapshot' }),
    ]);
    await newSnapshot(
      c,
      c.retry,
      'Handling API errors',
      'For 529s, retry with exponential delays.',
    );
    s = (await lint(c)).study;
    expect(s.docCitations[0].items[0].status).toBe('changed');
    await newSnapshot(c, c.retry, 'Handling API errors', 'Nothing here.');
    s = (await lint(c)).study;
    expect(s.docCitations[0].items[0].status).toBe('gone');
  });

  it('an unknown document, a withdrawn one (no evidence) and a document citation on a team page', async () => {
    const { c, page } = await withPractice();
    await call(
      c.agent,
      'wiki.patch',
      { pageId: page.id, append: '\nSee [x](@doc:doc_space.nope.x#"words").' },
      'mcp',
    );
    let s = (await lint(c)).study;
    expect(s.docCitations[0].items.map((i: { status: string }) => i.status)).toEqual([
      'unknown_document',
    ]);
    await call(c.ana, 'documents.withdraw', { documentId: c.blog, note: 'spam' });
    s = (await lint(c)).study;
    expect(s.docCitations[0].items.map((i: { status: string }) => i.status).sort()).toEqual([
      'unknown_document',
      'withdrawn',
    ]);
    expect(s.claims[0].issues).toEqual([
      'claim-2: needs a primary or reputable source, or two community ones (1 cited document is not approved: no evidence)',
    ]);
    const team = await call(
      c.agent,
      'wiki.upsert',
      {
        teamId: c.teamId,
        kind: 'concept',
        title: 'Shared',
        bodyMd: `[q](@doc:${c.retry}#"retry with exponential backoff")`,
        compact: false,
      },
      'mcp',
    );
    const t = (await call(c.ana, 'wiki.lint', { teamId: c.teamId })).study;
    expect(t.docCitations).toEqual([
      expect.objectContaining({
        pageId: team.id,
        items: [expect.objectContaining({ status: 'team_page' })],
      }),
    ]);
  });

  it('narrows with countsOnly, only, pageIds and updatedSince; an unknown list is bad_request', async () => {
    const { c, page } = await withPractice();
    const full = await lint(c);
    expect(full.toolWords).toEqual([]);
    const counts = await lint(c, { countsOnly: true });
    expect(counts.counts).toEqual(full.counts);
    expect(counts.study.counts).toEqual(full.study.counts);
    expect(counts.study.claims).toEqual([]);
    const only = await lint(c, { only: ['claims'] });
    expect(only.study.claims).toHaveLength(1);
    expect((await lint(c, { pageIds: ['nope'] })).study.claims).toEqual([]);
    expect((await lint(c, { pageIds: [page.id] })).study.claims).toHaveLength(1);
    const later = new Date(Date.now() + 60_000).toISOString();
    expect((await lint(c, { updatedSince: later })).study.claims).toEqual([]);
    expect(await codeOf(lint(c, { only: ['nope'] }))).toBe('bad_request');
  });
});

describe('wiki.lint across a team', () => {
  it('two spaces with a "Kafka" page: [[Kafka]] is unresolved on a team page and in a third space', async () => {
    const c = await cast();
    const { id: b } = await call(c.ana, 'spaces.create', { teamId: c.teamId, name: 'B' });
    const { id: third } = await call(c.ana, 'spaces.create', { teamId: c.teamId, name: 'C' });
    for (const spaceId of [c.spaceId, b])
      await call(c.ana, 'wiki.upsert', { spaceId, kind: 'concept', title: 'Kafka', bodyMd: 'x' });
    await call(c.ana, 'wiki.upsert', {
      teamId: c.teamId,
      kind: 'concept',
      title: 'Overview',
      bodyMd: '[[Kafka]]',
    });
    await call(c.ana, 'wiki.upsert', {
      spaceId: third,
      kind: 'concept',
      title: 'Notes',
      bodyMd: '[[Kafka]]',
    });
    const team = await call(c.ana, 'wiki.lint', { teamId: c.teamId });
    expect(team.unresolved).toEqual([
      expect.objectContaining({ title: 'Overview', targets: ['Kafka'] }),
    ]);
    const inThird = await call(c.ana, 'wiki.lint', { spaceId: third });
    expect(inThird.unresolved).toEqual([
      expect.objectContaining({ title: 'Notes', targets: ['Kafka'] }),
    ]);
    // Each space's own Kafka resolves for it.
    expect((await lint(c)).unresolved).toEqual([]);
  });

  it('orphans: a space page linked only from the team wiki, and a team page linked only from a space, are not orphans', async () => {
    const c = await cast();
    await call(c.ana, 'wiki.upsert', {
      spaceId: c.spaceId,
      kind: 'concept',
      title: 'Kafka',
      bodyMd: 'x',
    });
    await call(c.ana, 'wiki.upsert', {
      spaceId: c.spaceId,
      kind: 'concept',
      title: 'Lonely',
      bodyMd: 'x',
    });
    await call(c.ana, 'wiki.upsert', {
      spaceId: c.spaceId,
      kind: 'concept',
      title: 'Notes',
      bodyMd: '[[Shared]]',
    });
    await call(c.ana, 'wiki.upsert', {
      teamId: c.teamId,
      kind: 'concept',
      title: 'Shared',
      bodyMd: '[[Kafka]]',
    });
    await call(c.ana, 'wiki.upsert', {
      teamId: c.teamId,
      kind: 'concept',
      title: 'Alone',
      bodyMd: 'x',
    });
    const titles = (l: { orphans: { title: string }[] }) => l.orphans.map((o) => o.title).sort();
    expect(titles(await lint(c))).toEqual(['Lonely', 'Notes']);
    expect(titles(await call(c.ana, 'wiki.lint', { teamId: c.teamId }))).toEqual(['Alone']);
  });
});

describe('wiki.claims', () => {
  it('finds claims by words (stemmed), status, tag, document and page; paged; a stranger gets not_found', async () => {
    const { c, page } = await withPractice();
    await call(
      c.agent,
      'wiki.patch',
      {
        pageId: page.id,
        append: `- Old advice: retry at once — status: superseded; applies: any; checked: ${today}; [errors](@doc:${c.retry}#"retry with exponential backoff")`,
      },
      'mcp',
    );
    const anchors = (r: { claims: { anchor: string }[] }) => r.claims.map((x) => x.anchor);
    const ask = (input: object) =>
      call(c.agent, 'wiki.claims', { spaceId: c.spaceId, ...input }, 'mcp');
    const all = await ask({});
    expect(anchors(all)).toEqual(['claim-1', 'claim-2']);
    expect(all.claims[0]).toMatchObject({
      pageId: page.id,
      title: 'Retries',
      link: '[[Retries#claim-1]]',
      status: 'consensus',
      tags: ['latency'],
      docIds: [c.retry],
      sources: 1,
      rank: null,
    });
    const found = await ask({ query: 'capping five' });
    expect(anchors(found)).toEqual(['claim-2']);
    expect(found.claims[0].rank).toBeGreaterThan(0);
    // The page title counts as words of every claim.
    expect(anchors(await ask({ query: 'retries jitter' }))).toEqual(['claim-1']);
    expect(anchors(await ask({ status: ['superseded'] }))).toEqual(['claim-3']);
    expect(anchors(await ask({ tags: ['LATENCY'] }))).toEqual(['claim-1']);
    expect(anchors(await ask({ documentId: c.blog }))).toEqual(['claim-2']);
    expect(anchors(await ask({ pageId: 'nope' }))).toEqual([]);
    expect((await ask({ limit: 1 })).nextOffset).toBe(1);
    expect(anchors(await ask({ query: 'NEAR( "unbalanced' }))).toEqual([]);
    expect(await codeOf(call(c.stranger, 'wiki.claims', { spaceId: c.spaceId }))).toBe('not_found');
  });
});

describe('skill pages: gates and approval', () => {
  async function withSkill() {
    const { c, page } = await withPractice();
    const skill = await save(c, { kind: 'skill', title: 'Claude retries', bodyMd: skillBody() });
    return { c, page, skill };
  }
  const passGates = async (c: Cast, pageId: string, result = 'pass') => {
    for (const gate of ['evals', 'trigger', 'security', 'validation'])
      await call(c.agent, 'wiki.recordGate', { pageId, gate, result, runId: `run-${gate}` }, 'mcp');
  };
  const skillOf = async (c: Cast) => (await lint(c)).study.skills[0];
  const gatesOf = async (c: Cast) => (await skillOf(c)).issues.map((i: { gate: string }) => i.gate);

  it('lists missing gates and approval, then passes once recorded and approved; who may approve', async () => {
    const { c, skill } = await withSkill();
    expect(await gatesOf(c)).toEqual(['evals', 'trigger', 'security', 'validation', 'approval']);
    await passGates(c, skill.id);
    expect(await gatesOf(c)).toEqual(['approval']);
    expect(await skillOf(c)).toMatchObject({ approvable: true, approvedRevision: null });
    const approve = (actor: Actor, revision: number, surface?: 'mcp') =>
      call(actor, 'wiki.approve', { pageId: skill.id, revision }, surface);
    expect(await codeOf(approve(c.agent, skill.revision, 'mcp'))).toBe('not_found');
    expect(await codeOf(approve(c.mo, skill.revision))).toBe('forbidden');
    expect(await codeOf(approve(c.ana, 99))).toBe('conflict');
    expect(await codeOf(approve(c.stranger, skill.revision))).toBe('not_found');
    const approved = await approve(c.ana, skill.revision);
    expect(approved).toMatchObject({ pageId: skill.id, revision: skill.revision });
    expect(await gatesOf(c)).toEqual([]);
    expect(await skillOf(c)).toMatchObject({ approvedRevision: skill.revision });
    // A failing gate shows; a newer passing run clears it.
    const failed = await call(
      c.agent,
      'wiki.recordGate',
      { pageId: skill.id, gate: 'evals', result: 'fail', runId: 'r9' },
      'mcp',
    );
    expect(failed).toMatchObject({
      gate: 'evals',
      result: 'fail',
      current: true,
      revision: skill.revision,
    });
    expect(await gatesOf(c)).toEqual(['evals']);
    await call(
      c.agent,
      'wiki.recordGate',
      { pageId: skill.id, gate: 'evals', result: 'pass', runId: 'r10' },
      'mcp',
    );
    expect(await gatesOf(c)).toEqual([]);
    // Only skill and agent pages have gates.
    const page = (await call(c.ana, 'wiki.list', { spaceId: c.spaceId, kind: 'practice' }))
      .pages[0];
    expect(
      await codeOf(
        call(
          c.agent,
          'wiki.recordGate',
          { pageId: page.id, gate: 'evals', result: 'pass', runId: 'x' },
          'mcp',
        ),
      ),
    ).toBe('bad_request');
  });

  it('a changed claim makes gates stale and flags version pinning; approving again clears it', async () => {
    const { c, page, skill } = await withSkill();
    await passGates(c, skill.id);
    await call(c.ana, 'wiki.approve', { pageId: skill.id, revision: skill.revision });
    await new Promise((r) => setTimeout(r, 5));
    await call(
      c.agent,
      'wiki.patch',
      {
        pageId: page.id,
        edits: [{ find: 'backoff and jitter —', replace: 'backoff, jitter and a cap —' }],
      },
      'mcp',
    );
    const gates = await gatesOf(c);
    expect(gates).toEqual(
      expect.arrayContaining(['versions', 'evals', 'trigger', 'security', 'validation']),
    );
    expect(gates).not.toContain('approval');
    await new Promise((r) => setTimeout(r, 5));
    await passGates(c, skill.id);
    await call(c.ana, 'wiki.approve', { pageId: skill.id, revision: skill.revision });
    expect(await gatesOf(c)).toEqual([]);
  });

  it('undoes an approval and a gate result; an agent may not undo an approval', async () => {
    const { c, skill } = await withSkill();
    await passGates(c, skill.id);
    await call(c.ana, 'wiki.approve', { pageId: skill.id, revision: skill.revision });
    const log = await call(c.ana, 'changes.list', { spaceId: c.spaceId, limit: 100 });
    const approval = log.find((x: { entity: string }) => x.entity === 'wiki_approval');
    const gate = log.find((x: { entity: string }) => x.entity === 'wiki_gate_result');
    expect(await codeOf(call(c.agent, 'changes.revert', { changeId: approval.id }, 'mcp'))).toBe(
      'forbidden',
    );
    await call(c.ana, 'changes.revert', { changeId: approval.id });
    expect(await gatesOf(c)).toEqual(['approval']);
    await call(c.agent, 'changes.revert', { changeId: gate.id }, 'mcp');
    expect(await gatesOf(c)).toEqual(['validation', 'approval']);
  });

  it('caps gate records per page per hour', async () => {
    const { c, skill } = await withSkill();
    const record = (runId: string) =>
      call(
        c.agent,
        'wiki.recordGate',
        { pageId: skill.id, gate: 'evals', result: 'pass', runId },
        'mcp',
      );
    for (let i = 0; i < 30; i++) await record(`r${i}`);
    expect(await codeOf(record('r31'))).toBe('conflict');
  });

  it('app-side gates fail on an untraced, superseded or over-privileged skill', async () => {
    const { c, page, skill } = await withSkill();
    await call(
      c.agent,
      'wiki.patch',
      { pageId: page.id, edits: [{ find: 'status: contested', replace: 'status: superseded' }] },
      'mcp',
    );
    await save(c, {
      pageId: skill.id,
      kind: 'skill',
      title: 'Claude retries',
      bodyMd: skillBody('- Cap at five [[Retries#claim-2]].\n- Just do it.').replace(
        'Read, Bash(npm test:*)',
        'Read, Write',
      ),
    });
    const gates = await gatesOf(c);
    expect(gates.filter((g: string) => g === 'traceability')).toHaveLength(2);
    expect(gates).toContain('privilege');
  });
});

describe('wiki.communities', () => {
  it('matches a theme page to its community, says what changed since, and a changed community answers conflict', async () => {
    const { c } = await withPractice();
    const up = (kind: string, title: string, bodyMd: string) =>
      call(c.ana, 'wiki.upsert', { spaceId: c.spaceId, kind, title, bodyMd });
    await up('hub', 'Course hub', '## Topics\n- [[Reliability]]\n- [[Cost]]');
    await up('concept', 'Reliability', 'Retries and friends.');
    const rel = (t: string, more: string) =>
      up('practice', t, `**Hub:** [[Reliability]]\n\n${more}`);
    await rel('Backoff', `See [[Timeouts]]. [e](@doc:${c.retry}#"retry with exponential backoff")`);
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
    const ask = (input: object = {}) =>
      call(c.agent, 'wiki.communities', { spaceId: c.spaceId, ...input }, 'mcp');
    const all = await ask();
    expect(all.pages).toBe(8);
    expect(all.isolated).toBe(1);
    expect(all.communities[0]).toMatchObject({
      mainHub: { title: 'Reliability', share: 0.75 },
      covered: true,
      documents: [
        { documentId: c.retry, title: 'Handling API errors', pages: 2 },
        { documentId: c.blog, title: 'A community post', pages: 1 },
      ],
      theme: { pageId: resilience.id, overlap: 1, added: 0, removed: 0, edited: 0, stale: false },
    });
    expect(all.communities[1].theme).toBeNull();
    expect(all.orphanThemes).toEqual([{ pageId: expect.any(String), title: 'Old theme' }]);
    const c1 = all.communities[0];
    await new Promise((r) => setTimeout(r, 5));
    await up('practice', 'Jitter', '**Hub:** [[Reliability]]\n\nSee [[Backoff]] and [[Timeouts]].');
    expect(await codeOf(ask({ community: c1.id, fingerprint: c1.fingerprint }))).toBe('conflict');
    const now = await ask();
    expect(now.communities[0].theme).toMatchObject({ added: 1, stale: true });
    expect(await codeOf(ask({ fingerprint: c1.fingerprint }))).toBe('bad_request');
    expect(await codeOf(call(c.stranger, 'wiki.communities', { spaceId: c.spaceId }))).toBe(
      'not_found',
    );
  });
});
