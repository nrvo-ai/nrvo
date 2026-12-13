// The long-poll inbox and the hold queue against real Postgres.

import { changes, newId, sha256, teamMembers } from '@nrvo/kernel';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { db, sqlClient } from './db.ts';
import './app.ts'; // configures the host (sign-up hooks)
import { applyActions } from './github/apply.ts';
import type { Action } from './github/route.ts';
import './ops/index.ts';
import { cards, installations, leads, messages, repos } from './schema.ts';
import { call, codeOf, resetDb, signUp } from './test/helpers.ts';

beforeAll(async () => {
  await resetDb();
});

afterAll(async () => {
  await sqlClient.end();
});

let n = 0;

/** A user with a team, a repo, a card with an active lead, and a way to store messages. */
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
  const addCard = async (extra: Partial<typeof cards.$inferInsert> = {}) => {
    const id = newId('card');
    await db
      .insert(cards)
      .values({ id, teamId, repoId, title: 't', source: 'web', lane: 'building', ...extra });
    return id;
  };
  const addLead = async (cardId: string) => {
    const leadId = newId('lead');
    const key = `fak_${leadId}`;
    await db.insert(leads).values({
      id: leadId,
      teamId,
      userId: actor.user.id,
      cardId,
      feature: `f${n++}`,
      label: `lead:f${n}`,
      branch: 'b',
      keyHash: sha256(key),
      host: 'box',
      tmuxSession: 's',
    });
    return { leadId, key };
  };
  const send = (
    action: Partial<Extract<Action, { do: 'message' }>>,
    leadId: string,
    cardId: string,
  ) =>
    applyActions(
      db,
      [
        {
          do: 'message',
          to: { lead: { leadId, cardId, teamId, state: 'active' } },
          kind: 'comment',
          source: {
            repoFullName: `${email}/r`,
            number: 1,
            githubId: `gh${n++}`,
            url: 'https://github.com/x/y/1',
            authorLogin: 'someone',
            authorAssociation: 'MEMBER',
            body: 'please look',
          },
          ...action,
        } as Action,
      ],
      { installationId: 'i' },
    );
  /** A held message, as the router stored outsiders' text before it dropped it (Task 5 removes). */
  const hold = async (m: { leadId?: string; cardId: string; kind?: 'comment' | 'new_request' }) => {
    const id = newId('msg');
    await db.insert(messages).values({
      id,
      teamId,
      target: m.leadId ? 'lead' : 'orchestrator',
      leadId: m.leadId ?? null,
      cardId: m.cardId,
      kind: m.kind ?? 'comment',
      state: 'held',
      repoFullName: `${email}/r`,
      number: 1,
      githubId: `gh${n++}`,
      url: 'https://github.com/x/y/1',
      authorLogin: 'someone',
      authorAssociation: 'NONE',
      body: 'please look',
    });
    return id;
  };
  return { actor, teamId, repoId, addCard, addLead, send, hold };
}

describe('inbox', () => {
  it('inbox.wait returns pending messages once as delivered, and again until acked', async () => {
    const s = await setup('a@example.com');
    const card = await s.addCard();
    const agent = await s.addLead(card);
    await s.send({}, agent.leadId, card);
    const first = await call(s.actor, 'inbox.wait', { agent });
    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({
      kind: 'comment',
      cardId: card,
      number: 1,
      authorLogin: 'someone',
      authorAssociation: 'MEMBER',
      body: 'please look',
    });
    const [row] = await db.select().from(messages).where(eq(messages.id, first[0].id));
    expect(row!.state).toBe('delivered');
    const again = await call(s.actor, 'inbox.wait', { agent });
    expect(again.map((m: { id: string }) => m.id)).toEqual([first[0].id]);
    expect(await call(s.actor, 'inbox.ack', { agent, messageId: first[0].id })).toEqual({
      ok: true,
    });
    expect(await call(s.actor, 'inbox.wait', { agent })).toEqual([]);
  });

  it('an orchestrator reads the team’s orchestrator messages', async () => {
    const s = await setup('o@example.com');
    const o = await call(s.actor, 'orchestrator.register', { teamId: s.teamId, host: 'box' });
    const card = await s.addCard();
    await applyActions(
      db,
      [
        {
          do: 'message',
          to: { orchestrator: { teamId: s.teamId, cardId: card } },
          kind: 'new_request',
          source: {
            repoFullName: 'o/r',
            number: 3,
            githubId: 'gho',
            url: 'u',
            authorLogin: 'p',
            authorAssociation: 'OWNER',
            body: 'build it',
          },
        },
      ],
      { installationId: 'i' },
    );
    const got = await call(s.actor, 'inbox.wait', {
      agent: { orchestratorId: o.orchestratorId, key: o.key },
    });
    expect(got).toMatchObject([{ kind: 'new_request', body: 'build it' }]);
  });

  it('a lead cannot read another lead’s inbox', async () => {
    const s = await setup('b@example.com');
    const c1 = await s.addCard();
    const c2 = await s.addCard();
    const l1 = await s.addLead(c1);
    const l2 = await s.addLead(c2);
    await s.send({}, l2.leadId, c2);
    expect(
      await codeOf(call(s.actor, 'inbox.wait', { agent: { leadId: l2.leadId, key: l1.key } })),
    ).toBe('not_found');
    expect(await call(s.actor, 'inbox.wait', { agent: l1 })).toEqual([]);
    const [msg] = await db.select().from(messages).where(eq(messages.leadId, l2.leadId));
    expect(await codeOf(call(s.actor, 'inbox.ack', { agent: l1, messageId: msg!.id }))).toBe(
      'not_found',
    );
  });

  it('a wait times out empty', async () => {
    const s = await setup('c@example.com');
    const agent = await s.addLead(await s.addCard());
    const t0 = Date.now();
    expect(await call(s.actor, 'inbox.wait', { agent, waitSec: 1 })).toEqual([]);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(900);
    expect(Date.now() - t0).toBeLessThan(2500);
  });
});

describe('hold queue', () => {
  it('held messages wake the lead only after approval', async () => {
    const s = await setup('d@example.com');
    const card = await s.addCard();
    const agent = await s.addLead(card);
    await s.hold({ leadId: agent.leadId, cardId: card });
    let result: { id: string }[] | null = null;
    const waiting = call(s.actor, 'inbox.wait', { agent, waitSec: 5 }).then((r) => {
      result = r;
    });
    await new Promise((r) => setTimeout(r, 200));
    expect(result).toBeNull();
    const [held] = await call(s.actor, 'messages.list', { teamId: s.teamId, states: ['held'] });
    expect(held).toMatchObject({ state: 'held', authorLogin: 'someone' });
    const t0 = Date.now();
    expect(await call(s.actor, 'messages.approve', { messageId: held.id })).toEqual({ ok: true });
    await waiting;
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(result).toMatchObject([{ id: held.id }]);
  });

  it('only owners and admins approve; agents never can', async () => {
    const s = await setup('e@example.com');
    const card = await s.addCard();
    const agent = await s.addLead(card);
    await s.hold({ leadId: agent.leadId, cardId: card });
    const [msg] = await db.select().from(messages).where(eq(messages.teamId, s.teamId));
    const member = await signUp('member@example.com');
    await db
      .insert(teamMembers)
      .values({ teamId: s.teamId, userId: member.user.id, role: 'member' });
    expect(await codeOf(call(member, 'messages.approve', { messageId: msg!.id }))).toBe(
      'forbidden',
    );
    expect(await codeOf(call(member, 'messages.dismiss', { messageId: msg!.id }))).toBe(
      'forbidden',
    );
    const stranger = await signUp('stranger@example.com');
    expect(await codeOf(call(stranger, 'messages.approve', { messageId: msg!.id }))).toBe(
      'not_found',
    );
    const mcp = { ...s.actor, via: 'mcp' as const };
    expect(await codeOf(call(mcp, 'messages.approve', { messageId: msg!.id }, 'mcp'))).toBe(
      'not_found',
    );
    expect(await codeOf(call(mcp, 'messages.dismiss', { messageId: msg!.id }, 'mcp'))).toBe(
      'not_found',
    );
    expect(await codeOf(call(mcp, 'messages.list', { teamId: s.teamId }, 'mcp'))).toBe('not_found');
    const [still] = await db.select().from(messages).where(eq(messages.id, msg!.id));
    expect(still!.state).toBe('held');
  });

  it('approving a held request releases its card; dismissing closes it', async () => {
    const s = await setup('f@example.com');
    // Two held requests, each on its held card, as routing stored them before it dropped them.
    for (let i = 0; i < 2; i++) {
      const card = await s.addCard({ held: true, lane: 'requested', source: 'issue' });
      await s.hold({ cardId: card, kind: 'new_request' });
    }
    const held = await db
      .select()
      .from(messages)
      .where(and(eq(messages.teamId, s.teamId), eq(messages.state, 'held')));
    expect(held).toHaveLength(2);
    const [a, b] = held;
    expect(await call(s.actor, 'messages.approve', { messageId: a!.id })).toEqual({ ok: true });
    const [cardA] = await db.select().from(cards).where(eq(cards.id, a!.cardId!));
    expect(cardA).toMatchObject({ held: false, lane: 'requested' });
    const [msgA] = await db.select().from(messages).where(eq(messages.id, a!.id));
    expect(msgA!.state).toBe('pending');
    // The change log credits the approver, on the web, for the card and the message.
    for (const [entity, id] of [
      ['card', a!.cardId!],
      ['message', a!.id],
    ] as const) {
      const rows = await db
        .select()
        .from(changes)
        .where(
          and(eq(changes.entity, entity), eq(changes.entityId, id), eq(changes.kind, 'update')),
        );
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        actorId: s.actor.user.id,
        via: 'web',
        op: 'messages.approve',
      });
      expect(rows[0]!.summary).not.toContain('GitHub');
    }
    expect(await call(s.actor, 'messages.dismiss', { messageId: b!.id })).toEqual({ ok: true });
    const [cardB] = await db.select().from(cards).where(eq(cards.id, b!.cardId!));
    expect(cardB).toMatchObject({ lane: 'closed' });
    const [msgB] = await db.select().from(messages).where(eq(messages.id, b!.id));
    expect(msgB!.state).toBe('dismissed');
    // Decided messages cannot be decided again.
    expect(await codeOf(call(s.actor, 'messages.approve', { messageId: b!.id }))).toBe('conflict');
  });
});

describe('agents and held cards', () => {
  it('an agent key cannot move or claim a held card, whatever the surface', async () => {
    const s = await setup('h@example.com');
    const card = await s.addCard({ held: true, lane: 'requested' });
    const o = await call(s.actor, 'orchestrator.register', { teamId: s.teamId, host: 'box' });
    expect(
      await codeOf(
        call(s.actor, 'cards.move', { agent: o, cardId: card, lane: 'blocked', reason: 'x' }),
      ),
    ).toBe('not_found');
    expect(await codeOf(call(s.actor, 'cards.claim', { ...o, cardId: card }))).toBe('conflict');
    const [row] = await db.select().from(cards).where(eq(cards.id, card));
    expect(row).toMatchObject({ lane: 'requested', held: true });
  });

  it('cards.move refuses a held card for an agent', async () => {
    const s = await setup('g@example.com');
    const card = await s.addCard({ held: true });
    const o = await call(s.actor, 'orchestrator.register', { teamId: s.teamId, host: 'box' });
    const mcp = { ...s.actor, via: 'mcp' as const };
    expect(
      await codeOf(
        call(mcp, 'cards.move', { agent: o, cardId: card, lane: 'blocked', reason: 'x' }, 'mcp'),
      ),
    ).toBe('not_found');
  });
});
