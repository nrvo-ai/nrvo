// The long-poll inbox against real Postgres, and the migration that closed the hold queue.

import { readFileSync } from 'node:fs';
import { newId, sha256 } from '@nrvo/kernel';
import { eq, sql } from 'drizzle-orm';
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
  return { actor, teamId, repoId, addCard, addLead, send };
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

describe('no hold queue', () => {
  it('messages.approve and messages.dismiss are gone', async () => {
    const s = await setup('d@example.com');
    for (const op of ['messages.approve', 'messages.dismiss'])
      expect(await codeOf(call(s.actor, op as never, { messageId: 'x' } as never))).toBe(
        'not_found',
      );
  });

  it('the migration closes held cards and dismisses held messages', async () => {
    const s = await setup('f@example.com');
    const heldMessage = async (cardId: string, kind: 'new_request' | 'comment') => {
      const id = newId('msg');
      await db.insert(messages).values({
        id,
        teamId: s.teamId,
        target: 'orchestrator',
        cardId,
        kind,
        state: 'held',
        repoFullName: 'o/r',
        number: 1,
        githubId: `gh-held-${id}`,
        url: 'https://github.com/o/r/1',
        authorLogin: 'someone',
        authorAssociation: 'NONE',
        body: 'please look',
      });
      return id;
    };
    const requested = await s.addCard({ held: true, lane: 'requested', source: 'issue' });
    const merged = await s.addCard({ held: true, lane: 'merged' });
    const open = await s.addCard({ held: false, lane: 'requested' });
    const msgRequested = await heldMessage(requested, 'new_request');
    const msgMerged = await heldMessage(merged, 'comment');
    const sqlText = readFileSync(
      new URL('../drizzle/0005_close_held.sql', import.meta.url),
      'utf8',
    );
    for (const statement of sqlText.split('--> statement-breakpoint'))
      if (statement.trim()) await db.execute(sql.raw(statement));
    const row = async (id: string) => (await db.select().from(cards).where(eq(cards.id, id)))[0];
    expect(await row(requested)).toMatchObject({ lane: 'closed', held: false });
    expect(await row(merged)).toMatchObject({ lane: 'merged', held: false });
    expect(await row(open)).toMatchObject({ lane: 'requested', held: false });
    for (const id of [msgRequested, msgMerged]) {
      const [m] = await db.select().from(messages).where(eq(messages.id, id));
      expect(m!.state).toBe('dismissed');
    }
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
