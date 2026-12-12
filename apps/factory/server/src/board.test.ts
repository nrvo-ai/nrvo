// What the web board reads: each card's lead, pull request and waiting messages, and the team's
// orchestrator status, against real Postgres.

import { newId, sha256 } from '@nrvo/kernel';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { db, sqlClient } from './db.ts';
import './app.ts'; // configures the host (sign-up hooks)
import './ops/index.ts';
import { cards, installations, leads, messages, repos } from './schema.ts';
import { call, codeOf, resetDb, signUp } from './test/helpers.ts';

beforeAll(async () => {
  await resetDb();
});

afterAll(async () => {
  await sqlClient.end();
});

async function setup(email: string) {
  const actor = await signUp(email);
  const [team] = await call(actor, 'teams.list', {});
  const teamId: string = team.id;
  const installationId = newId('inst');
  await db
    .insert(installations)
    .values({ id: installationId, teamId, accountLogin: email, accountType: 'User' });
  const repoId = newId('repo');
  await db.insert(repos).values({ id: repoId, installationId, fullName: `${email}/r` });
  return { actor, teamId, repoId };
}

const message = (
  teamId: string,
  cardId: string,
  state: (typeof messages.$inferInsert)['state'],
  createdAt: Date,
) => ({
  id: newId('msg'),
  teamId,
  target: 'lead' as const,
  cardId,
  kind: 'comment' as const,
  state,
  repoFullName: 'o/r',
  number: 7,
  url: 'https://github.com/o/r/pull/7',
  authorLogin: 'someone',
  authorAssociation: 'MEMBER',
  createdAt,
});

describe('the board', () => {
  it('cards.list carries the lead, its pull request and the oldest waiting message', async () => {
    const s = await setup('board@example.com');
    const withLead = newId('card');
    const bare = newId('card');
    await db.insert(cards).values([
      {
        id: withLead,
        teamId: s.teamId,
        repoId: s.repoId,
        title: 'a',
        source: 'web',
        lane: 'building',
      },
      {
        id: bare,
        teamId: s.teamId,
        repoId: s.repoId,
        title: 'b',
        source: 'pr',
        sourceNumber: 9,
        lane: 'requested',
      },
    ]);
    const leadId = newId('lead');
    const seen = new Date('2026-12-01T10:00:00Z');
    await db.insert(leads).values({
      id: leadId,
      teamId: s.teamId,
      userId: s.actor.user.id,
      cardId: withLead,
      feature: 'login',
      label: 'lead:login',
      branch: 'login',
      prNumber: 12,
      keyHash: sha256('fak_x'),
      host: 'box',
      tmuxSession: 's',
      lastSeenAt: seen,
    });
    await db.update(cards).set({ leadId }).where(eq(cards.id, withLead));
    const old = new Date('2026-12-01T09:00:00Z');
    await db
      .insert(messages)
      .values([
        message(s.teamId, withLead, 'answered', new Date('2026-12-01T08:00:00Z')),
        message(s.teamId, withLead, 'delivered', old),
        message(s.teamId, withLead, 'pending', new Date('2026-12-01T11:00:00Z')),
        message(s.teamId, bare, 'held', new Date('2026-12-01T08:00:00Z')),
      ]);

    const list = await call(s.actor, 'cards.list', { teamId: s.teamId });
    const a = list.find((c: { id: string }) => c.id === withLead);
    const b = list.find((c: { id: string }) => c.id === bare);
    expect(a).toMatchObject({
      leadLabel: 'lead:login',
      leadLastSeenAt: seen.toISOString(),
      prNumber: 12,
      waitingSince: old.toISOString(),
    });
    // An adopted pull request's card names it before any lead does; held messages wait on a person.
    expect(b).toMatchObject({
      leadLabel: null,
      leadLastSeenAt: null,
      prNumber: 9,
      waitingSince: null,
    });
  });

  it('orchestrator.status is the active orchestrator, for the team only, web only', async () => {
    const s = await setup('status@example.com');
    const other = await setup('other@example.com');
    expect(await call(s.actor, 'orchestrator.status', { teamId: s.teamId })).toBeNull();
    await call(s.actor, 'orchestrator.register', { teamId: s.teamId, host: 'old' });
    const { orchestratorId } = await call(s.actor, 'orchestrator.register', {
      teamId: s.teamId,
      host: 'box',
    });
    const status = await call(s.actor, 'orchestrator.status', { teamId: s.teamId });
    expect(status).toMatchObject({ orchestratorId, host: 'box' });
    expect(Number.isNaN(Date.parse(status.lastSeenAt))).toBe(false);
    expect(Object.keys(status).sort()).toEqual(['host', 'lastSeenAt', 'orchestratorId']);
    expect(await codeOf(call(other.actor, 'orchestrator.status', { teamId: s.teamId }))).toBe(
      'not_found',
    );
    const agent = await signUp('status@example.com', 'mcp');
    expect(await codeOf(call(agent, 'orchestrator.status', { teamId: s.teamId }, 'mcp'))).not.toBe(
      'ok',
    );
  });
});
