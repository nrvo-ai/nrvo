// What the web board reads: each card's lead, pull request and waiting messages, and the team's
// orchestrator status, in the team object.

import { env, runInDurableObject } from 'cloudflare:test';
import { changes, type Db, newId, sha256 } from '@nrvo/kernel';
import { and, desc, eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { withCurrentObject } from './objects/current.ts';
import { cards, installations, leads, messages, repos } from './schema.ts';
import { requireTeam } from './scopes.ts';
import { call, codeOf, idIn, inAccount, inTeam, signUp, teamObject } from './test/helpers.ts';

async function setup(email: string) {
  const actor = await signUp(email);
  const [team] = await call(actor, 'teams.list', {});
  const teamId: string = team.id;
  const installationId = newId('inst');
  await inAccount((db) =>
    db
      .insert(installations)
      .values({ id: installationId, teamId, accountLogin: email, accountType: 'User' }),
  );
  const repoId = idIn(teamId, 'repo');
  await inTeam(teamId, (db) =>
    db
      .insert(repos)
      .values({ id: repoId, githubId: newId('gh'), installationId, fullName: `${email}/r` }),
  );
  // Writes and reads straight in the team's object.
  const db = <T>(fn: (db: Db) => Promise<T>) => inTeam(teamId, fn);
  return { actor, teamId, repoId, db };
}

const message = (
  teamId: string,
  cardId: string,
  state: (typeof messages.$inferInsert)['state'],
  createdAt: Date,
) => ({
  id: idIn(teamId, 'msg'),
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
    const withLead = idIn(s.teamId, 'card');
    const bare = idIn(s.teamId, 'card');
    await s.db((db) =>
      db.insert(cards).values([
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
      ]),
    );
    const leadId = idIn(s.teamId, 'lead');
    const seen = new Date('2026-12-01T10:00:00Z');
    await s.db((db) =>
      db.insert(leads).values({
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
      }),
    );
    await s.db((db) => db.update(cards).set({ leadId }).where(eq(cards.id, withLead)));
    const old = new Date('2026-12-01T09:00:00Z');
    await s.db((db) =>
      db
        .insert(messages)
        .values([
          message(s.teamId, withLead, 'answered', new Date('2026-12-01T08:00:00Z')),
          message(s.teamId, withLead, 'delivered', old),
          message(s.teamId, withLead, 'pending', new Date('2026-12-01T11:00:00Z')),
          message(s.teamId, bare, 'held', new Date('2026-12-01T08:00:00Z')),
        ]),
    );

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

  it('cards.setLane: an owner or admin moves a card, on the web only, recorded as them', async () => {
    const s = await setup('setlane@example.com');
    const member = await signUp('setlane-member@example.com');
    await call(s.actor, 'teams.members', {
      teamId: s.teamId,
      set: [{ email: member.user.email, role: 'member' }],
    });
    const cardId = idIn(s.teamId, 'card');
    await s.db((db) =>
      db.insert(cards).values({
        id: cardId,
        teamId: s.teamId,
        repoId: s.repoId,
        title: 'stuck',
        source: 'web',
        lane: 'blocked',
        prevLane: 'building',
        blockedReason: 'CI is down',
      }),
    );
    const input = { cardId, lane: 'building' as const };
    expect(await codeOf(call(member, 'cards.setLane', input))).toBe('forbidden');
    expect(await codeOf(call(s.actor, 'cards.setLane', input, 'mcp'))).toBe('not_found');
    const outsider = await signUp('setlane-out@example.com');
    expect(await codeOf(call(outsider, 'cards.setLane', input))).toBe('not_found');

    const out = await call(s.actor, 'cards.setLane', input);
    expect(out).toMatchObject({ lane: 'building', prevLane: null, blockedReason: null });
    const [logged] = await s.db((db) =>
      db
        .select()
        .from(changes)
        .where(and(eq(changes.entity, 'card'), eq(changes.entityId, cardId)))
        .orderBy(desc(changes.at)),
    );
    expect(logged).toMatchObject({
      op: 'cards.setLane',
      actorId: s.actor.user.id,
      via: 'web',
      kind: 'update',
    });

    expect(
      await call(s.actor, 'cards.setLane', {
        cardId,
        lane: 'blocked',
        reason: 'waiting on design',
      }),
    ).toMatchObject({ lane: 'blocked', prevLane: 'building', blockedReason: 'waiting on design' });
    // Back to requested: the orchestrator hears of it again.
    expect(await call(s.actor, 'cards.setLane', { cardId, lane: 'requested' })).toMatchObject({
      lane: 'requested',
      orchestratorId: null,
    });
    const requests = await s.db((db) =>
      db
        .select()
        .from(messages)
        .where(and(eq(messages.cardId, cardId), eq(messages.kind, 'new_request'))),
    );
    expect(requests).toMatchObject([{ target: 'orchestrator', state: 'pending' }]);
  });

  it('cards.setLane will not requeue a card a lead still works', async () => {
    const s = await setup('setlane-lead@example.com');
    const cardId = idIn(s.teamId, 'card');
    await s.db((db) =>
      db.insert(cards).values({
        id: cardId,
        teamId: s.teamId,
        repoId: s.repoId,
        title: 'x',
        source: 'web',
        lane: 'building',
        leadId: 'lead_x',
      }),
    );
    expect(await codeOf(call(s.actor, 'cards.setLane', { cardId, lane: 'requested' }))).toBe(
      'bad_request',
    );
    expect(await call(s.actor, 'cards.setLane', { cardId, lane: 'in_review' })).toMatchObject({
      lane: 'in_review',
    });
  });
});

describe('team access', () => {
  it('removed member loses access at once', async () => {
    const s = await setup('rm-owner@example.com');
    const member = await signUp('rm-member@example.com');
    await call(s.actor, 'teams.members', {
      teamId: s.teamId,
      set: [{ email: member.user.email, role: 'member' }],
    });
    expect(await codeOf(call(member, 'cards.list', { teamId: s.teamId }))).toBe('ok');
    await call(s.actor, 'teams.members', {
      teamId: s.teamId,
      set: [{ userId: member.user.id, role: null }],
    });
    expect(await codeOf(call(member, 'cards.list', { teamId: s.teamId }))).toBe('not_found');
  });

  it('cross-team card id', async () => {
    const a = await setup('xa@example.com');
    const b = await setup('xb@example.com');
    const cardId = idIn(a.teamId, 'card');
    await a.db((db) =>
      db
        .insert(cards)
        .values({ id: cardId, teamId: a.teamId, repoId: a.repoId, title: 'a', source: 'web' }),
    );
    expect(await codeOf(call(a.actor, 'cards.get', { cardId }))).toBe('ok');
    expect(await codeOf(call(b.actor, 'cards.get', { cardId }))).toBe('not_found');
    // The same random part, hand-edited to name team B: B's object has no such card.
    const forged = cardId.replace(a.teamId, b.teamId);
    expect(await codeOf(call(b.actor, 'cards.get', { cardId: forged }))).toBe('not_found');
    // An unscoped id has no home.
    expect(await codeOf(call(a.actor, 'cards.get', { cardId: 'card_plain' }))).toBe('not_found');
  });

  it("requireTeam answers not_found for any team but the object's own", async () => {
    const s = await setup('own@example.com');
    const ctx = { actor: s.actor, role: 'owner' as const };
    const inOwn = (teamId: string) =>
      runInDurableObject(teamObject(s.teamId), (obj) =>
        withCurrentObject(
          { env, db: obj.db, role: 'owner', self: { kind: 'team', id: s.teamId } },
          () => codeOf(requireTeam({ ...ctx, db: obj.db }, teamId, 'read')),
        ),
      );
    expect(await inOwn(s.teamId)).toBe('ok');
    expect(await inOwn('team_other')).toBe('not_found');
  });
});
