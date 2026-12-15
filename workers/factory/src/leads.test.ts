// Web cards, lead registration and repo-scoped tokens in the team object, with a fake GitHub.

import { type Db, newId } from '@nrvo/kernel';
import { and, eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Env } from './env.ts';
import { useGitHub } from './github/api.ts';
import { type FakeGitHub, fakeGitHub } from './github/fake.ts';
import { clearProtectionCache, notProtectedMessage, repoProtection } from './github/protection.ts';
import { cards, installations, leads, messages, repos } from './schema.ts';
import { call, codeOf, idIn, inAccount, inTeam, signUp } from './test/helpers.ts';

let gh: FakeGitHub;

beforeEach(() => {
  clearProtectionCache();
  gh = fakeGitHub();
  useGitHub(gh);
});

async function setup(email: string) {
  const actor = await signUp(email);
  const mcp = { ...actor, via: 'mcp' as const, clientName: 'Test Agent' };
  const [team] = await call(actor, 'teams.list', {});
  const teamId: string = team.id;
  const installationId = newId('inst');
  await inAccount((db) =>
    db
      .insert(installations)
      .values({ id: installationId, teamId, accountLogin: email, accountType: 'User' }),
  );
  const repoId = idIn(teamId, 'repo');
  const fullName = `${email}/r`;
  const db = <T>(fn: (db: Db) => Promise<T>) => inTeam(teamId, fn);
  await db((db) =>
    db.insert(repos).values({ id: repoId, githubId: newId('gh'), installationId, fullName }),
  );
  const orchestrator = (await call(actor, 'orchestrator.register', {
    teamId,
    host: 'box',
  })) as { orchestratorId: string; key: string };
  /** A card the orchestrator claimed: lane starting. */
  const claimed = async (extra: Partial<typeof cards.$inferInsert> = {}) => {
    const id = idIn(teamId, 'card');
    await db((db) =>
      db.insert(cards).values({ id, teamId, repoId, title: 't', source: 'web', ...extra }),
    );
    await call(actor, 'cards.claim', { ...orchestrator, cardId: id });
    return id;
  };
  /** A card in starting claimed by the orchestrator, written directly (no checks). */
  const claimedRaw = async () => {
    const id = idIn(teamId, 'card');
    await db((db) =>
      db.insert(cards).values({
        id,
        teamId,
        repoId,
        title: 't',
        source: 'web',
        lane: 'starting',
        orchestratorId: orchestrator.orchestratorId,
      }),
    );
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
  return {
    actor,
    mcp,
    teamId,
    repoId,
    installationId,
    fullName,
    orchestrator,
    claimed,
    claimedRaw,
    register,
    db,
  };
}

const removal = (leadId: string, moveCardTo: 'requested' | 'closed') => ({ leadId, moveCardTo });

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
    const msgs = await s.db((db) => db.select().from(messages).where(eq(messages.cardId, card.id)));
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
    ).toBe('not_found');
    expect(gh.calls.filter((c) => c.method === 'createIssue')).toHaveLength(1); // the web call only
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
    await s.db((db) => db.update(cards).set({ lane: 'merged' }).where(eq(cards.id, cardId)));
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
    const [row] = await s.db((db) => db.select().from(leads).where(eq(leads.cardId, prCard)));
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
    expect(await codeOf(call(s.actor, 'github.token', { lead: agent }, 'web'))).toBe('not_found');
    await s.db((db) => db.update(leads).set({ state: 'parked' }).where(eq(leads.id, lead.leadId)));
    expect(await codeOf(call(s.mcp, 'github.token', { lead: agent }, 'mcp'))).toBe('not_found');
  });

  /** The error a call ends with ({code, message}), or null when it succeeds. */
  const failure = (p: Promise<unknown>) =>
    p.then(
      () => null,
      (e: { code?: string; message?: string }) => e,
    );
  // The fake GitHub is injected, so repoProtection never reads the env.
  const noEnv = {} as Env;

  it('github.token is refused for an unprotected repo, with the reason', async () => {
    const s = await setup('p@example.com');
    const reason = 'no ruleset on main requires an approving review';
    gh.protection.set(s.fullName, { protected: false, reason });
    const lead = await s.register(await s.claimed());
    const err = await failure(
      call(s.mcp, 'github.token', { lead: { leadId: lead.leadId, key: lead.key } }, 'mcp'),
    );
    expect(err?.code).toBe('forbidden');
    expect(err?.message).toBe(notProtectedMessage(s.fullName, reason));
    expect(gh.calls.some((c) => c.method === 'installationToken')).toBe(false);
  });

  it('github.token says when protection could not be confirmed', async () => {
    const s = await setup('u@example.com');
    gh.protection.set(s.fullName, { protected: false, unknown: true, reason: 'GitHub: rules' });
    const lead = await s.register(await s.claimed());
    const err = await failure(
      call(s.mcp, 'github.token', { lead: { leadId: lead.leadId, key: lead.key } }, 'mcp'),
    );
    expect(err?.code).toBe('forbidden');
    expect(err?.message).toBe(
      `Factory could not confirm ${s.fullName} is protected (GitHub: rules); try again in a minute.`,
    );
    expect(gh.calls.some((c) => c.method === 'installationToken')).toBe(false);
  });

  it('an unknown protection answer is cached for 10 seconds only', async () => {
    const s = await setup('v@example.com');
    gh.protection.set(s.fullName, { protected: false, unknown: true, reason: 'GitHub: rules' });
    const repo = { id: s.repoId, installationId: s.installationId, fullName: s.fullName };
    const asked = () => gh.calls.filter((c) => c.method === 'branchProtection').length;
    const t = Date.now();
    await repoProtection(noEnv, repo, t);
    await repoProtection(noEnv, repo, t + 9_000);
    expect(asked()).toBe(1);
    await repoProtection(noEnv, repo, t + 10_001);
    expect(asked()).toBe(2);
  });

  it('protection answers are cached for a minute', async () => {
    const s = await setup('q@example.com');
    const lead = await s.register(await s.claimed());
    const agent = { leadId: lead.leadId, key: lead.key };
    await call(s.mcp, 'github.token', { lead: agent }, 'mcp');
    await call(s.mcp, 'github.token', { lead: agent }, 'mcp');
    const asked = () => gh.calls.filter((c) => c.method === 'branchProtection').length;
    expect(asked()).toBe(1);
    const repo = { id: s.repoId, installationId: s.installationId, fullName: s.fullName };
    await repoProtection(noEnv, repo, Date.now() + 60_001);
    expect(asked()).toBe(2);
  });

  it('removing a lead sends it stop and requeues the card', async () => {
    const s = await setup('g@example.com');
    const cardId = await s.claimed();
    const lead = await s.register(cardId);
    const agent = { leadId: lead.leadId, key: lead.key };
    expect(
      await codeOf(call(s.mcp, 'leads.remove', removal(lead.leadId, 'requested'), 'mcp')),
    ).toBe('not_found');
    expect(await call(s.actor, 'leads.remove', removal(lead.leadId, 'requested'))).toEqual({
      ok: true,
    });
    const [row] = await s.db((db) => db.select().from(leads).where(eq(leads.id, lead.leadId)));
    expect(row!.state).toBe('retired');
    const [card] = await s.db((db) => db.select().from(cards).where(eq(cards.id, cardId)));
    expect(card).toMatchObject({ lane: 'requested', leadId: null });
    const [stop] = await s.db((db) =>
      db
        .select()
        .from(messages)
        .where(and(eq(messages.leadId, lead.leadId), eq(messages.kind, 'stop'))),
    );
    expect(stop).toMatchObject({ target: 'lead', state: 'pending' });
    // The orchestrator hears about the requeued card.
    const requests = await s.db((db) =>
      db
        .select()
        .from(messages)
        .where(and(eq(messages.cardId, cardId), eq(messages.kind, 'new_request'))),
    );
    expect(requests).toMatchObject([{ target: 'orchestrator', state: 'pending' }]);

    // A message of another kind for the removed lead stays invisible to it.
    await s.db((db) =>
      db.insert(messages).values({
        id: idIn(s.teamId, 'msg'),
        teamId: s.teamId,
        target: 'lead',
        leadId: lead.leadId,
        cardId,
        kind: 'comment',
        state: 'pending',
        repoFullName: s.fullName,
        number: 1,
        url: '',
        authorLogin: 'x',
        authorAssociation: 'MEMBER',
      }),
    );
    const started = Date.now();
    const inbox = await call(s.actor, 'inbox.wait', { agent, waitSec: 5 });
    expect(Date.now() - started).toBeLessThan(2000);
    expect(inbox.map((m: { id: string; kind: string }) => [m.id, m.kind])).toEqual([
      [stop!.id, 'stop'],
    ]);
    expect(await call(s.actor, 'inbox.ack', { agent, messageId: stop!.id })).toEqual({
      ok: true,
    });
    const waited = Date.now();
    expect(await call(s.actor, 'inbox.wait', { agent, waitSec: 5 })).toEqual([]);
    expect(Date.now() - waited).toBeLessThan(2000);
    for (const [op, input] of [
      ['leads.heartbeat', { lead: agent }],
      ['leads.attachPr', { lead: agent, prNumber: 3 }],
    ] as const)
      expect(await codeOf(call(s.actor, op, input))).toBe('not_found');
    expect(await codeOf(call(s.mcp, 'github.token', { lead: agent }, 'mcp'))).toBe('not_found');
    expect(await codeOf(call(s.actor, 'leads.remove', removal(lead.leadId, 'closed')))).toBe(
      'not_found',
    );
  });

  it('closing instead of requeueing sends no new request', async () => {
    const s = await setup('h@example.com');
    const cardId = await s.claimed();
    const lead = await s.register(cardId);
    await call(s.actor, 'leads.remove', removal(lead.leadId, 'closed'));
    const requests = await s.db((db) =>
      db
        .select()
        .from(messages)
        .where(and(eq(messages.cardId, cardId), eq(messages.kind, 'new_request'))),
    );
    expect(requests).toHaveLength(0);
  });

  it('two registrations of one card: one wins, one conflicts, one active lead', async () => {
    const s = await setup('i@example.com');
    const cardId = await s.claimed();
    const results = await Promise.all([
      codeOf(s.register(cardId, { feature: 'one' })),
      codeOf(s.register(cardId, { feature: 'two' })),
    ]);
    expect(results.sort()).toEqual(['conflict', 'ok']);
    const active = await s.db((db) =>
      db
        .select()
        .from(leads)
        .where(and(eq(leads.cardId, cardId), eq(leads.state, 'active'))),
    );
    expect(active).toHaveLength(1);
    const [card] = await s.db((db) => db.select().from(cards).where(eq(cards.id, cardId)));
    expect(card!.leadId).toBe(active[0]!.id);
  });

  it('adopting a pull request moves the card straight to building', async () => {
    const s = await setup('j@example.com');
    const cardId = await s.claimed({ source: 'pr', sourceNumber: 4 });
    await s.register(cardId, { prNumber: 4 });
    const [card] = await s.db((db) => db.select().from(cards).where(eq(cards.id, cardId)));
    expect(card!.lane).toBe('building');
  });

  it('a repo moved to another team’s installation, or a suspended one, gives no token', async () => {
    const s = await setup('cross@example.com');
    const other = await setup('cross2@example.com');
    const lead = await s.register(await s.claimed());
    const agent = { leadId: lead.leadId, key: lead.key };
    const token = () => codeOf(call(s.mcp, 'github.token', { lead: agent }, 'mcp'));
    expect(await token()).toBe('ok');
    // The App was reinstalled and the repo now belongs to another team's installation.
    await s.db((db) =>
      db.update(repos).set({ installationId: other.installationId }).where(eq(repos.id, s.repoId)),
    );
    expect(await token()).toBe('not_found');
    expect(await codeOf(call(s.actor, 'leads.attachPr', { lead: agent, prNumber: 3 }))).toBe(
      'not_found',
    );
    expect(await codeOf(s.register(await s.claimedRaw(), { feature: 'other' }))).toBe('not_found');
    await s.db((db) =>
      db.update(repos).set({ installationId: s.installationId }).where(eq(repos.id, s.repoId)),
    );
    expect(await token()).toBe('ok');
    await inAccount((db) =>
      db
        .update(installations)
        .set({ suspended: true })
        .where(eq(installations.id, s.installationId)),
    );
    expect(await token()).toBe('not_found');
    expect(gh.calls.filter((c) => c.method === 'installationToken')).toHaveLength(2);
  });

  it('a merged or closed card cannot be requeued by retiring its lead', async () => {
    const s = await setup('requeue@example.com');
    for (const lane of ['merged', 'closed'] as const) {
      const cardId = await s.claimed();
      const lead = await s.register(cardId, { feature: `f-${lane}` });
      await s.db((db) => db.update(cards).set({ lane }).where(eq(cards.id, cardId)));
      expect(await codeOf(call(s.actor, 'leads.remove', removal(lead.leadId, 'requested')))).toBe(
        'bad_request',
      );
      expect(await call(s.actor, 'leads.remove', removal(lead.leadId, 'closed'))).toEqual({
        ok: true,
      });
    }
  });
});
