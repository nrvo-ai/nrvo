// Agent keys, orchestrators and the card claim in the team object.

import { teamMembers } from '@nrvo/host';
import { type Db, newId, sha256 } from '@nrvo/kernel';
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { cards, installations, leads, repos } from './schema.ts';
import { call, codeOf, idIn, inAccount, inTeam, signUp } from './test/helpers.ts';

/** A user with their personal team, one repo in it and a way to add cards. */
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
  const db = <T>(fn: (db: Db) => Promise<T>) => inTeam(teamId, fn);
  await db((db) =>
    db
      .insert(repos)
      .values({ id: repoId, githubId: newId('gh'), installationId, fullName: `${email}/r` }),
  );
  const addCard = async (lane: (typeof cards.$inferInsert)['lane'] = 'requested', extra = {}) => {
    const id = idIn(teamId, 'card');
    await db((db) =>
      db.insert(cards).values({ id, teamId, repoId, title: 't', source: 'web', lane, ...extra }),
    );
    return id;
  };
  return { actor, teamId, repoId, addCard, db };
}

const register = async (s: Awaited<ReturnType<typeof setup>>) =>
  call(s.actor, 'orchestrator.register', { teamId: s.teamId, host: 'box' }) as Promise<{
    orchestratorId: string;
    key: string;
  }>;

describe('orchestrator keys', () => {
  it('an orchestrator key works only for its orchestrator', async () => {
    const a = await setup('a@example.com');
    const b = await setup('b@example.com');
    const oa = await register(a);
    const ob = await register(b);
    const card = await a.addCard();
    expect(await codeOf(call(a.actor, 'orchestrator.heartbeat', oa))).toBe('ok');
    expect(
      await codeOf(
        call(a.actor, 'orchestrator.heartbeat', { orchestratorId: oa.orchestratorId, key: ob.key }),
      ),
    ).toBe('not_found');
    expect(
      await codeOf(
        call(b.actor, 'orchestrator.heartbeat', { orchestratorId: oa.orchestratorId, key: oa.key }),
      ),
    ).toBe('not_found');
    expect(await codeOf(call(a.actor, 'cards.claim', { ...ob, cardId: card }))).toBe('not_found');
  });

  it('a new orchestrator retires the old one and sees its starting cards', async () => {
    const s = await setup('c@example.com');
    const o1 = await register(s);
    const card = await s.addCard();
    await call(s.actor, 'cards.claim', { ...o1, cardId: card });
    const o2 = await register(s);
    expect(await codeOf(call(s.actor, 'orchestrator.heartbeat', o1))).toBe('not_found');
    const list = await call(s.actor, 'cards.list', { teamId: s.teamId, lanes: ['starting'] });
    expect(list.map((c: { id: string }) => c.id)).toContain(card);
    expect(await codeOf(call(s.actor, 'orchestrator.heartbeat', o2))).toBe('ok');
  });
});

describe('claiming and moving cards', () => {
  it('two claims of one card: one wins', async () => {
    const s = await setup('d@example.com');
    const o = await register(s);
    const card = await s.addCard();
    const results = await Promise.allSettled([
      call(s.actor, 'cards.claim', { ...o, cardId: card }),
      call(s.actor, 'cards.claim', { ...o, cardId: card }),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const lost = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect(lost.reason.code).toBe('conflict');
    const got = await call(s.actor, 'cards.get', { cardId: card });
    expect(got).toMatchObject({ lane: 'starting', orchestratorId: o.orchestratorId });
  });

  it('re-claims a starting card left by a retired orchestrator', async () => {
    const s = await setup('rc@example.com');
    const o1 = await register(s);
    const card = await s.addCard();
    await call(s.actor, 'cards.claim', { ...o1, cardId: card });
    const o2 = await register(s);
    const got = await call(s.actor, 'cards.claim', { ...o2, cardId: card });
    expect(got).toMatchObject({ lane: 'starting', orchestratorId: o2.orchestratorId });
  });

  it('does not steal a starting card from a live orchestrator or with a lead', async () => {
    const s = await setup('ns@example.com');
    const o1 = await register(s);
    const live = await s.addCard();
    await call(s.actor, 'cards.claim', { ...o1, cardId: live });
    const o2 = await register(s); // retires o1; o1's card is now stranded
    const withLead = await s.addCard();
    await call(s.actor, 'cards.claim', { ...o2, cardId: withLead });
    await s.db((db) => db.update(cards).set({ leadId: 'lead_x' }).where(eq(cards.id, withLead)));
    const o3 = await register(s); // retires o2
    expect(await codeOf(call(s.actor, 'cards.claim', { ...o3, cardId: withLead }))).toBe(
      'conflict',
    );
    // a card held by the live o3 cannot be taken by anyone else
    const mine = await s.addCard();
    await call(s.actor, 'cards.claim', { ...o3, cardId: mine });
    expect(await codeOf(call(s.actor, 'cards.claim', { ...o3, cardId: mine }))).toBe('conflict');
    // The conflict says what happened without claiming the card left requested: a stranded card
    // never was in requested.
    const err = await call(s.actor, 'cards.claim', { ...o3, cardId: withLead }).then(
      () => null,
      (e: Error) => e,
    );
    expect(err?.message).not.toMatch(/no longer requested/);
    expect(err?.message).toMatch(/another claim|cannot be claimed/);
  });

  it('agents may only make the allowed lane moves', async () => {
    const s = await setup('e@example.com');
    const o = await register(s);
    const agent = { orchestratorId: o.orchestratorId, key: o.key };
    const building = await s.addCard('building');
    const move = (cardId: string, lane: string, reason?: string) =>
      call(s.actor, 'cards.move', { agent, cardId, lane, reason });
    expect(await codeOf(move(building, 'merged'))).toBe('bad_request');
    expect(await codeOf(move(building, 'blocked'))).toBe('bad_request');
    const blocked = await move(building, 'blocked', 'waiting on a decision');
    expect(blocked).toMatchObject({
      lane: 'blocked',
      prevLane: 'building',
      blockedReason: 'waiting on a decision',
    });
    expect(await codeOf(move(building, 'in_review'))).toBe('bad_request');
    expect(await move(building, 'building')).toMatchObject({
      lane: 'building',
      blockedReason: null,
    });
    expect(await move(building, 'in_review')).toMatchObject({ lane: 'in_review' });
    const requested = await s.addCard('requested');
    expect(await codeOf(move(requested, 'building'))).toBe('bad_request');
  });

  it('a lead moves only its own card', async () => {
    const s = await setup('f@example.com');
    const mine = await s.addCard('building');
    const other = await s.addCard('building');
    const leadId = idIn(s.teamId, 'lead');
    await s.db((db) =>
      db.insert(leads).values({
        id: leadId,
        teamId: s.teamId,
        userId: s.actor.user.id,
        cardId: mine,
        feature: 'x',
        label: 'lead:x',
        branch: 'x',
        keyHash: sha256('fak_lead'),
        host: 'box',
        tmuxSession: 's',
      }),
    );
    const agent = { leadId, key: 'fak_lead' };
    expect(
      await call(s.actor, 'cards.move', { agent, cardId: mine, lane: 'in_review' }),
    ).toMatchObject({
      lane: 'in_review',
    });
    expect(
      await codeOf(call(s.actor, 'cards.move', { agent, cardId: other, lane: 'in_review' })),
    ).toBe('not_found');
    expect(
      await codeOf(
        call(s.actor, 'cards.move', {
          agent: { leadId, key: 'wrong' },
          cardId: mine,
          lane: 'building',
        }),
      ),
    ).toBe('not_found');
  });
});

describe('lead keys', () => {
  it('a lead key works only for the user who registered it', async () => {
    const s = await setup('i@example.com');
    const card = await s.addCard('building');
    const leadId = idIn(s.teamId, 'lead');
    await s.db((db) =>
      db.insert(leads).values({
        id: leadId,
        teamId: s.teamId,
        userId: s.actor.user.id,
        cardId: card,
        feature: 'y',
        label: 'lead:y',
        branch: 'y',
        keyHash: sha256('fak_other'),
        host: 'box',
        tmuxSession: 's',
      }),
    );
    const peer = await signUp('j@example.com');
    await inAccount((db) =>
      db.insert(teamMembers).values({ teamId: s.teamId, userId: peer.user.id, role: 'member' }),
    );
    const input = { agent: { leadId, key: 'fak_other' }, cardId: card, lane: 'in_review' };
    expect(await codeOf(call(peer, 'cards.move', input))).toBe('not_found');
    expect(await codeOf(call(s.actor, 'cards.move', input))).toBe('ok');
  });
});

describe('changes.revert across teams', () => {
  it("cannot undo another team's change", async () => {
    const a = await setup('g@example.com');
    const b = await setup('h@example.com');
    const o = await register(a);
    const card = await a.addCard();
    await call(a.actor, 'cards.claim', { ...o, cardId: card });
    const [change] = (await call(a.actor, 'changes.list', { teamId: a.teamId })).filter(
      (c: { op: string }) => c.op === 'cards.claim',
    );
    expect(change).toBeTruthy();
    expect(await codeOf(call(b.actor, 'changes.revert', { changeId: change.id }))).toBe(
      'not_found',
    );
  });
});
