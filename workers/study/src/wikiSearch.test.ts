// wiki.search on Workers: keyword search (FTS5, English stemming) over a space's wiki and its
// team's, by page and by the section that matches best. Search by meaning comes with
// services/embed (plan 2a-4b): byMeaning is false here.

import { runInDurableObject } from 'cloudflare:test';
import { teamMembers, teams } from '@nrvo/host';
import type { Actor } from '@nrvo/kernel';
import { describe, expect, it } from 'vitest';
import { account, call, codeOf, signUp } from './test/helpers.ts';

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
  const teamId = 'team_search';
  await runInDurableObject(account(), async (obj) => {
    await obj.db.insert(teams).values({ id: teamId, name: 'Search' });
    await obj.db.insert(teamMembers).values({ teamId, userId: ana.user.id, role: 'owner' });
  });
  const { id: spaceId } = await call(ana, 'spaces.create', { teamId, name: 'Apps' });
  const agent: Actor = { ...ana, via: 'mcp', clientName: 'Test Agent' };
  return { ana, agent, stranger, teamId, spaceId };
}

const page = (c: Cast, title: string, bodyMd: string, more: object = {}) =>
  call(c.ana, 'wiki.upsert', { spaceId: c.spaceId, kind: 'concept', title, bodyMd, ...more });
const search = (c: Cast, query: string, more: object = {}) =>
  call(c.agent, 'wiki.search', { spaceId: c.spaceId, query, ...more }, 'mcp');
const titles = (r: { hits: { title: string }[] }) => r.hits.map((h) => h.title);

describe('wiki.search', () => {
  it('finds a page by a stemmed word in its body, names the best section and marks the match; a title match ranks first', async () => {
    const c = await cast();
    const body = await page(
      c,
      'Backoff',
      '## Summary\nWait longer each time.\n\n## Details\nClients keep retrying 529 errors with jitter.',
    );
    await page(c, 'Retries', 'How a client tries again.', { aliases: ['Retry policy'] });
    const out = await search(c, 'retries');
    expect(titles(out)).toEqual(['Retries', 'Backoff']);
    expect(out.byMeaning).toBe(false);
    const hit = out.hits.find((h: { pageId: string }) => h.pageId === body.id);
    expect(hit).toMatchObject({
      section: 'Details',
      showId: c.spaceId,
      teamId: null,
      hub: null,
      matchedBy: 'words',
    });
    expect(hit.snippet).toContain('«retrying»');
    expect(hit.rank).toBeGreaterThan(0);
    // An alias counts as the title.
    expect(titles(await search(c, 'policy'))).toEqual(['Retries']);
    expect(await codeOf(call(c.stranger, 'wiki.search', { spaceId: c.spaceId, query: 'x' }))).toBe(
      'not_found',
    );
  });

  it('pages matching every word come first, then pages matching at least half of them', async () => {
    const c = await cast();
    await page(c, 'Both', 'Prompt caching lowers cost.');
    await page(c, 'One', 'Prompt engineering.');
    await page(c, 'None', 'Unrelated.');
    expect(titles(await search(c, 'prompt caching'))).toEqual(['Both', 'One']);
  });

  it('kinds, hub and updatedSince filter; paging gives nextOffset', async () => {
    const c = await cast();
    const hub = await page(c, 'Reliability', 'The reliability topic.');
    await page(c, 'Timeouts', '**Hub:** [[Reliability]]\n\nTimeouts and deadlines.');
    await call(c.ana, 'wiki.upsert', {
      spaceId: c.spaceId,
      kind: 'practice',
      title: 'Deadline practice',
      bodyMd: '## Summary\nSet deadlines.\n## Claims\n',
    });
    for (let i = 0; i < 3; i++) await page(c, `Deadline ${i}`, 'deadlines everywhere');
    expect(titles(await search(c, 'deadlines', { kinds: ['practice'] }))).toEqual([
      'Deadline practice',
    ]);
    const byHub = await search(c, 'deadlines', { hub: 'reliability' });
    expect(byHub.hits).toEqual([
      expect.objectContaining({ title: 'Timeouts', hub: { title: 'Reliability', pageId: hub.id } }),
    ]);
    expect(titles(await search(c, 'deadlines', { hub: hub.id }))).toEqual(['Timeouts']);
    const later = new Date(Date.now() + 60_000).toISOString();
    expect((await search(c, 'deadlines', { updatedSince: later })).hits).toEqual([]);
    const first = await search(c, 'deadlines', { limit: 2 });
    expect(first.hits).toHaveLength(2);
    expect(first.nextOffset).toBe(2);
    const rest = await search(c, 'deadlines', { limit: 2, offset: 4 });
    expect(rest.nextOffset).toBeNull();
  });

  it('includeTeam: a team page is found from a space; includeTeam false leaves it out; a team search reads the team wiki', async () => {
    const c = await cast();
    await page(c, 'Local', 'Kafka partitions.');
    const team = await call(c.ana, 'wiki.upsert', {
      teamId: c.teamId,
      kind: 'concept',
      title: 'Kafka',
      bodyMd: 'A distributed log with partitions.',
    });
    const both = await search(c, 'partitions');
    expect(titles(both).sort()).toEqual(['Kafka', 'Local']);
    const teamHit = both.hits.find((h: { pageId: string }) => h.pageId === team.id);
    expect(teamHit).toMatchObject({ showId: null, teamId: c.teamId, section: null });
    expect(teamHit.snippet).toContain('«partitions»');
    expect(titles(await search(c, 'partitions', { includeTeam: false }))).toEqual(['Local']);
    const onTeam = await call(
      c.agent,
      'wiki.search',
      { teamId: c.teamId, query: 'partitions' },
      'mcp',
    );
    expect(titles(onTeam)).toEqual(['Kafka']);
  });

  it('a theme with 3 of its pages in the top 20 ranks right after the third', async () => {
    const c = await cast();
    const ops = await page(c, 'Ops', 'The ops topic.');
    for (const t of ['Alpha', 'Beta', 'Gamma', 'Delta'])
      await page(
        c,
        t,
        `${t === 'Gamma' ? '' : '**Hub:** [[Ops]]\n\n'}${t} is about resilient services. resilient resilient`,
      );
    await call(c.ana, 'wiki.upsert', {
      spaceId: c.spaceId,
      kind: 'theme',
      title: 'Overview',
      bodyMd:
        '## Summary\nA summary.\n\n## Key claims\n- x\n\n## Disagreements\nNone.\n\n## Gaps\nNone.\n\n## Pages\n- [[Alpha]]\n- [[Beta]]\n- [[Gamma]]',
    });
    const out = await search(c, 'resilient');
    const order = titles(out);
    const third = Math.max(order.indexOf('Alpha'), order.indexOf('Beta'), order.indexOf('Gamma'));
    expect(order[third + 1]).toBe('Overview');
    const theme = out.hits.find((h: { title: string }) => h.title === 'Overview');
    expect(theme.matchedBy).toBe('community');
    // A theme hit carries the hubs of the pages it covers.
    expect(theme.hubs).toEqual([{ title: 'Ops', pageId: ops.id, pages: 2 }]);
  });

  it.each(['NEAR(a b', 'foo*', '^bar', 'title:x', '"unbalanced', '-only -minus', 'a OR', '(((('])(
    'the query %s answers hits or none, never internal',
    async (q) => {
      const c = await cast();
      await page(c, 'Foo', 'foo bar title a b only minus');
      const out = await search(c, q);
      expect(Array.isArray(out.hits)).toBe(true);
    },
  );
});
