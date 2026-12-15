// The long-poll inbox in the team object. A wait holds no AbortSignal (none
// crosses a Durable Object call): it ends at its deadline, and what it returned stays delivered
// until acked, so an answer lost on the way is returned again.

import { runInDurableObject } from 'cloudflare:test';
import { type Db, newId, scopeTopic, sha256 } from '@nrvo/kernel';
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { INBOX_WAIT_CAP_SEC, inboxWaitMs } from './ops/inbox.ts';
import { cards, installations, leads, messages, repos } from './schema.ts';
import { call, codeOf, idIn, inAccount, inTeam, signUp, teamObject } from './test/helpers.ts';

let n = 0;

type MessageInsert = typeof messages.$inferInsert;

/** A user with a team, a repo, cards, leads and a way to store messages (written directly). */
async function setup(email: string) {
  const actor = await signUp(email);
  const [team] = await call(actor, 'teams.list', {});
  const teamId: string = team.id;
  const db = <T>(fn: (db: Db) => Promise<T>) => inTeam(teamId, fn);
  const installationId = newId('inst');
  await inAccount((db) =>
    db
      .insert(installations)
      .values({ id: installationId, teamId, accountLogin: email, accountType: 'User' }),
  );
  const repoId = idIn(teamId, 'repo');
  const fullName = `${email}/r`;
  await db((db) =>
    db.insert(repos).values({ id: repoId, githubId: newId('gh'), installationId, fullName }),
  );
  const addCard = async (extra: Partial<typeof cards.$inferInsert> = {}) => {
    const id = idIn(teamId, 'card');
    await db((db) =>
      db
        .insert(cards)
        .values({ id, teamId, repoId, title: 't', source: 'web', lane: 'building', ...extra }),
    );
    return id;
  };
  const addLead = async (cardId: string) => {
    const leadId = idIn(teamId, 'lead');
    const key = `fak_${leadId}`;
    await db((db) =>
      db.insert(leads).values({
        id: leadId,
        teamId,
        userId: actor.user.id,
        cardId,
        feature: `f${n}`,
        label: `lead:f${n++}`,
        branch: 'b',
        keyHash: sha256(key),
        host: 'box',
        tmuxSession: 's',
      }),
    );
    return { leadId, key };
  };
  /** Stores a message (a comment to lead `leadId` unless `extra` says otherwise); its id. */
  const send = async (extra: Partial<MessageInsert>, leadId: string | null, cardId: string) => {
    const id = idIn(teamId, 'msg');
    await db((db) =>
      db.insert(messages).values({
        id,
        teamId,
        target: leadId ? 'lead' : 'orchestrator',
        leadId,
        cardId,
        kind: 'comment',
        state: 'pending',
        repoFullName: fullName,
        number: 1,
        githubId: `comment:${n++}`,
        url: 'https://github.com/x/y/1',
        authorLogin: 'someone',
        authorAssociation: 'MEMBER',
        body: 'please look',
        ...extra,
      }),
    );
    return id;
  };
  /** Stores a pending message and tells its agent's waiters, as the GitHub router does; its id. */
  const deliver = async (extra: Partial<MessageInsert>, leadId: string | null, cardId: string) => {
    const id = await send(extra, leadId, cardId);
    await runInDurableObject(teamObject(teamId), (obj) =>
      obj.bus.publish(leadId ? scopeTopic('lead', leadId) : scopeTopic('orchestrator', teamId), {
        type: 'invalidate',
        entity: 'message',
        id,
      }),
    );
    return id;
  };
  const message = (id: string) =>
    db((db) => db.select().from(messages).where(eq(messages.id, id))).then(([m]) => m!);
  const listeners = () => runInDurableObject(teamObject(teamId), (obj) => obj.bus.listenerCount());
  return {
    actor,
    teamId,
    repoId,
    fullName,
    db,
    addCard,
    addLead,
    send,
    deliver,
    message,
    listeners,
  };
}

const ids = (list: { id: string }[]) => list.map((m) => m.id);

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
    expect((await s.message(first[0].id)).state).toBe('delivered');
    const again = await call(s.actor, 'inbox.wait', { agent });
    expect(ids(again)).toEqual([first[0].id]);
    expect(await call(s.actor, 'inbox.ack', { agent, messageId: first[0].id })).toEqual({
      ok: true,
    });
    expect(await s.message(first[0].id)).toMatchObject({ state: 'answered' });
    expect(await call(s.actor, 'inbox.wait', { agent })).toEqual([]);
  });

  it('an orchestrator reads the team’s orchestrator messages', async () => {
    const s = await setup('o@example.com');
    const o = await call(s.actor, 'orchestrator.register', { teamId: s.teamId, host: 'box' });
    const card = await s.addCard();
    await s.send({ kind: 'new_request', body: 'build it' }, null, card);
    const got = await call(s.actor, 'inbox.wait', {
      agent: { orchestratorId: o.orchestratorId, key: o.key },
    });
    expect(got).toMatchObject([{ kind: 'new_request', body: 'build it' }]);
    // A waiting orchestrator wakes when a new request for the team arrives.
    const agent = { orchestratorId: o.orchestratorId, key: o.key };
    await call(s.actor, 'inbox.ack', { agent, messageId: got[0].id });
    const waiting = call(s.actor, 'inbox.wait', { agent, waitSec: 5 });
    await new Promise((r) => setTimeout(r, 200));
    const t0 = Date.now();
    const next = await s.deliver({ kind: 'new_request' }, null, card);
    expect(ids(await waiting)).toEqual([next]);
    expect(Date.now() - t0).toBeLessThan(1000);
  });

  it('a lead cannot read another lead’s inbox', async () => {
    const s = await setup('b@example.com');
    const c1 = await s.addCard();
    const c2 = await s.addCard();
    const l1 = await s.addLead(c1);
    const l2 = await s.addLead(c2);
    const msg = await s.send({}, l2.leadId, c2);
    expect(
      await codeOf(call(s.actor, 'inbox.wait', { agent: { leadId: l2.leadId, key: l1.key } })),
    ).toBe('not_found');
    expect(await call(s.actor, 'inbox.wait', { agent: l1 })).toEqual([]);
    expect(await codeOf(call(s.actor, 'inbox.ack', { agent: l1, messageId: msg }))).toBe(
      'not_found',
    );
    // Another team's member, with the lead's own id and key: no such lead in their call.
    const stranger = await signUp('b-stranger@example.com');
    expect(await codeOf(call(stranger, 'inbox.wait', { agent: l2 }))).toBe('not_found');
    expect((await s.message(msg)).state).toBe('pending');
  });

  it('a wait never outlasts open-compute’s 30 s Durable Object call limit', () => {
    expect(INBOX_WAIT_CAP_SEC).toBeLessThan(30);
    expect(inboxWaitMs(55)).toBe(INBOX_WAIT_CAP_SEC * 1000);
    expect(inboxWaitMs(3)).toBe(3000);
  });

  it('waiter released at deadline', async () => {
    const s = await setup('c@example.com');
    const agent = await s.addLead(await s.addCard());
    const t0 = Date.now();
    const waiting = call(s.actor, 'inbox.wait', { agent, waitSec: 1 });
    await new Promise((r) => setTimeout(r, 200));
    expect(await s.listeners()).toBe(1);
    expect(await waiting).toEqual([]);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(900);
    expect(Date.now() - t0).toBeLessThan(2500);
    expect(await s.listeners()).toBe(0);
  });

  it('a wait wakes for its own agent only', async () => {
    const s = await setup('w@example.com');
    const c1 = await s.addCard();
    const c2 = await s.addCard();
    const mine = await s.addLead(c1);
    const other = await s.addLead(c2);
    let result: { id: string }[] | null = null;
    const waiting = call(s.actor, 'inbox.wait', { agent: mine, waitSec: 5 }).then((r) => {
      result = r;
    });
    await new Promise((r) => setTimeout(r, 200));
    // Another lead's message does not end this wait.
    await s.deliver({}, other.leadId, c2);
    await new Promise((r) => setTimeout(r, 200));
    expect(result).toBeNull();
    const ours = await s.deliver({}, mine.leadId, c1);
    await waiting;
    expect(ids(result!)).toEqual([ours]);
    expect(await s.listeners()).toBe(0);
  });

  it('lost answer is redelivered', async () => {
    const s = await setup('l@example.com');
    const card = await s.addCard();
    const agent = await s.addLead(card);
    const waiting = call(s.actor, 'inbox.wait', { agent, waitSec: 5 });
    await new Promise((r) => setTimeout(r, 200));
    const msg = await s.deliver({}, agent.leadId, card);
    // The answer is computed and the message marked delivered; say the agent never got it.
    expect(ids(await waiting)).toEqual([msg]);
    expect((await s.message(msg)).state).toBe('delivered');
    const t0 = Date.now();
    expect(ids(await call(s.actor, 'inbox.wait', { agent, waitSec: 5 }))).toEqual([msg]);
    expect(Date.now() - t0).toBeLessThan(1000);
  });
});

// Held rows are legacy (team migration 0003 closed them; nothing sets held now): the agent-side
// guards stay, fail-closed.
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
    const [row] = await s.db((db) => db.select().from(cards).where(eq(cards.id, card)));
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
