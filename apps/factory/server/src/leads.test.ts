// Web cards, lead registration and repo-scoped tokens against real Postgres and a fake GitHub.

import { newId } from '@nrvo/kernel';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { db, sqlClient } from './db.ts';
import './app.ts'; // configures the host (sign-up hooks)
import { useGitHub } from './github/api.ts';
import { type FakeGitHub, fakeGitHub } from './github/fake.ts';
import './ops/index.ts';
import { cards, installations, leads, messages, repos } from './schema.ts';
import { call, codeOf, resetDb, signUp } from './test/helpers.ts';

let gh: FakeGitHub;

beforeAll(async () => {
  await resetDb();
});

beforeEach(() => {
  gh = fakeGitHub();
  useGitHub(gh);
});

afterAll(async () => {
  await sqlClient.end();
});

async function setup(email: string) {
  const actor = await signUp(email);
  const mcp = { ...actor, via: 'mcp' as const, clientName: 'Test Agent' };
  const [team] = await call(actor, 'teams.list', {});
  const teamId: string = team.id;
  const installationId = newId('inst');
  await db
    .insert(installations)
    .values({ id: installationId, teamId, accountLogin: email, accountType: 'User' });
  const repoId = newId('repo');
  const fullName = `${email}/r`;
  await db.insert(repos).values({ id: repoId, installationId, fullName });
  const orchestrator = (await call(actor, 'orchestrator.register', {
    teamId,
    host: 'box',
  })) as { orchestratorId: string; key: string };
  /** A card the orchestrator claimed: lane starting. */
  const claimed = async (extra: Partial<typeof cards.$inferInsert> = {}) => {
    const id = newId('card');
    await db.insert(cards).values({ id, teamId, repoId, title: 't', source: 'web', ...extra });
    await call(actor, 'cards.claim', { ...orchestrator, cardId: id });
    return id;
  };
  const register = (cardId: string, extra = {}) =>
    call(actor, 'leads.register', {
      orchestrator,
      cardId,
      feature: 'csv-export',
      branch: 'feat/csv-export',
      host: 'box',
      tmuxSession: 'lead-1',
      ...extra,
    }) as Promise<{ leadId: string; key: string; label: string }>;
  return { actor, mcp, teamId, repoId, installationId, fullName, orchestrator, claimed, register };
}

// biome-ignore lint/suspicious/noThenProperty: the op's agreed input name
const removal = (leadId: string, then: 'requested' | 'closed') => ({ leadId, then });

describe('leads', () => {
  it('a web card opens an issue and waits in requested', async () => {
    const s = await setup('a@example.com');
    const card = await call(s.actor, 'cards.create', {
      teamId: s.teamId,
      repoId: s.repoId,
      title: 'Export CSV',
      body: 'Please.',
    });
    expect(card).toMatchObject({
      source: 'web',
      lane: 'requested',
      issueNumber: 1000,
      title: 'Export CSV',
    });
    const created = gh.calls.find((c) => c.method === 'createIssue')!;
    expect(created.args.slice(0, 2)).toEqual([s.installationId, s.fullName]);
    expect(created.args[2]).toMatchObject({
      title: 'Export CSV',
      body: 'Please.\n\n— opened from the Factory board',
    });
    const msgs = await db.select().from(messages).where(eq(messages.cardId, card.id));
    expect(msgs).toHaveLength(1);
    expect(msgs[0]).toMatchObject({
      kind: 'new_request',
      target: 'orchestrator',
      state: 'pending',
    });
    expect(
      await codeOf(call(s.actor, 'cards.create', { teamId: s.teamId, repoId: 'nope', title: 'x' })),
    ).toBe('not_found');
    expect(
      await codeOf(
        call(s.mcp, 'cards.create', { teamId: s.teamId, repoId: s.repoId, title: 'x' }, 'mcp'),
      ),
    ).not.toBe('ok');
  });

  it('register → attachPr moves starting → building and labels the PR', async () => {
    const s = await setup('b@example.com');
    const cardId = await s.claimed({ issueNumber: 12 });
    const lead = await s.register(cardId);
    expect(lead.label).toBe('lead:csv-export');
    expect(gh.calls.find((c) => c.method === 'ensureLabel')!.args).toEqual([
      s.installationId,
      s.fullName,
      'lead:csv-export',
    ]);
    const detail = await call(s.actor, 'cards.get', { cardId });
    expect(detail).toMatchObject({ leadId: lead.leadId, issues: [12] });
    const agent = { leadId: lead.leadId, key: lead.key };
    expect(await call(s.actor, 'leads.heartbeat', { lead: agent })).toEqual({ ok: true });
    expect(await call(s.actor, 'leads.attachPr', { lead: agent, prNumber: 7 })).toEqual({
      ok: true,
    });
    expect(gh.calls.find((c) => c.method === 'addLabels')!.args).toEqual([
      s.installationId,
      s.fullName,
      7,
      ['lead:csv-export'],
    ]);
    expect(await call(s.actor, 'cards.get', { cardId })).toMatchObject({
      lane: 'building',
      lead: { prNumber: 7, adopted: false },
    });
    // Not merged yet: the lead cannot leave.
    expect(await codeOf(call(s.actor, 'leads.deregister', { lead: agent }))).toBe('bad_request');
    await db.update(cards).set({ lane: 'merged' }).where(eq(cards.id, cardId));
    expect(await call(s.actor, 'leads.deregister', { lead: agent })).toEqual({ ok: true });
    expect(await codeOf(call(s.actor, 'leads.heartbeat', { lead: agent }))).toBe('not_found');
  });

  it('adopting labels the existing PR and needs a PR card', async () => {
    const s = await setup('c@example.com');
    const issueCard = await s.claimed({ source: 'issue', sourceNumber: 5 });
    expect(await codeOf(s.register(issueCard, { prNumber: 5 }))).toBe('bad_request');
    const prCard = await s.claimed({ source: 'pr', sourceNumber: 9 });
    expect(await codeOf(s.register(prCard, { prNumber: 8 }))).toBe('bad_request');
    await s.register(prCard, { prNumber: 9 });
    expect(gh.calls.find((c) => c.method === 'addLabels')!.args.slice(2)).toEqual([
      9,
      ['lead:csv-export'],
    ]);
    const [row] = await db.select().from(leads).where(eq(leads.cardId, prCard));
    expect(row).toMatchObject({ adopted: true, prNumber: 9 });
    expect(await codeOf(s.register(await s.claimed(), { feature: 'Bad Name' }))).toBe(
      'bad_request',
    );
  });

  it('a duplicate label in one repo is refused', async () => {
    const s = await setup('d@example.com');
    await s.register(await s.claimed());
    expect(await codeOf(s.register(await s.claimed()))).toBe('conflict');
    expect(await codeOf(s.register(await s.claimed(), { feature: 'other' }))).toBe('ok');
  });

  it("github.token only for the lead's own repo and never for a parked lead", async () => {
    const s = await setup('e@example.com');
    const other = await setup('f@example.com');
    const lead = await s.register(await s.claimed());
    const agent = { leadId: lead.leadId, key: lead.key };
    const out = await call(s.mcp, 'github.token', { lead: agent }, 'mcp');
    expect(out).toMatchObject({ repoFullName: s.fullName });
    expect(out.token).toBeTruthy();
    expect(gh.calls.find((c) => c.method === 'installationToken')!.args.slice(0, 2)).toEqual([
      s.installationId,
      s.fullName,
    ]);
    expect(await codeOf(call(other.mcp, 'github.token', { lead: agent }, 'mcp'))).toBe('not_found');
    expect(await codeOf(call(s.actor, 'github.token', { lead: agent }, 'web'))).not.toBe('ok');
    await db.update(leads).set({ state: 'parked' }).where(eq(leads.id, lead.leadId));
    expect(await codeOf(call(s.mcp, 'github.token', { lead: agent }, 'mcp'))).toBe('not_found');
  });

  it('removing a lead sends it stop and requeues the card', async () => {
    const s = await setup('g@example.com');
    const cardId = await s.claimed();
    const lead = await s.register(cardId);
    expect(
      await codeOf(call(s.mcp, 'leads.remove', removal(lead.leadId, 'requested'), 'mcp')),
    ).not.toBe('ok');
    expect(await call(s.actor, 'leads.remove', removal(lead.leadId, 'requested'))).toEqual({
      ok: true,
    });
    const [row] = await db.select().from(leads).where(eq(leads.id, lead.leadId));
    expect(row!.state).toBe('retired');
    const [card] = await db.select().from(cards).where(eq(cards.id, cardId));
    expect(card).toMatchObject({ lane: 'requested', leadId: null });
    const [stop] = await db
      .select()
      .from(messages)
      .where(and(eq(messages.leadId, lead.leadId), eq(messages.kind, 'stop')));
    expect(stop).toMatchObject({ target: 'lead', state: 'pending' });
    expect(await codeOf(call(s.actor, 'leads.remove', removal(lead.leadId, 'closed')))).toBe(
      'not_found',
    );
  });
});
