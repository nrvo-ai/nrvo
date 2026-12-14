// Undo (changes.revert) of every Factory change entity: what comes back, what refuses, and that
// nothing else is deleted along the way.

import { changes, newId, snapshot } from '@nrvo/kernel-pg';
import { and, desc, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { db, sqlClient } from './db.ts';
import './app.ts'; // configures the host (sign-up hooks)
import { useGitHub } from './github/api.ts';
import { applyActions } from './github/apply.ts';
import { fakeGitHub } from './github/fake.ts';
import './ops/index.ts';
import { cards, installations, leads, messages, orchestrators, repos } from './schema.ts';
import { call, codeOf, resetDb, signUp } from './test/helpers.ts';

beforeAll(async () => {
  await resetDb();
});

beforeEach(() => {
  useGitHub(fakeGitHub());
});

afterAll(async () => {
  await sqlClient.end();
});

/** Rows per Factory table, to show an undo deleted nothing it should not have. */
async function counts() {
  const n = async (table: string) =>
    Number(
      (
        (await db.execute(sql.raw(`select count(*)::int as n from factory.${table}`))) as never as {
          n: number;
        }[]
      )[0]!.n,
    );
  return {
    installations: await n('installations'),
    repos: await n('repos'),
    cards: await n('cards'),
    leads: await n('leads'),
    messages: await n('messages'),
    orchestrators: await n('orchestrators'),
  };
}

const latestChange = async (entity: string, entityId: string) => {
  const [c] = await db
    .select()
    .from(changes)
    .where(and(eq(changes.entity, entity as never), eq(changes.entityId, entityId)))
    .orderBy(desc(changes.at))
    .limit(1);
  return c!;
};

describe('changes.revert', () => {
  it('restores cards and messages and refuses leads, installations and orchestrators', async () => {
    const owner = await signUp('rev-owner@example.com');
    const member = await signUp('rev-member@example.com');
    const [team] = await call(owner, 'teams.list', {});
    const teamId: string = team.id;
    await call(owner, 'teams.invite', { teamId, email: member.user.email, role: 'member' });

    // The claim as setup.ts records it: a person's 'create' of the installation.
    await db.insert(installations).values({
      id: '77',
      teamId,
      accountLogin: 'acme',
      accountType: 'User',
      claimedBy: owner.user.id,
    });
    const [inst] = await db.select().from(installations).where(eq(installations.id, '77'));
    await db.insert(changes).values({
      id: newId('chg'),
      actorId: owner.user.id,
      via: 'web',
      op: 'installations.claim',
      entity: 'installation',
      entityId: '77',
      kind: 'create',
      summary: 'Claimed GitHub App installation on acme',
      teamId,
      after: snapshot(inst),
      groupId: newId('grp'),
    });
    await db.insert(repos).values({ id: 'r77', installationId: '77', fullName: 'acme/web' });

    const orchestrator = await call(member, 'orchestrator.register', { teamId, host: 'box' });
    const newCard = async () => {
      const id = newId('card');
      await db.insert(cards).values({ id, teamId, repoId: 'r77', title: 't', source: 'web' });
      await call(member, 'cards.claim', { ...orchestrator, cardId: id });
      return id;
    };
    const leadCard = await newCard();
    const lead = await call(member, 'leads.register', {
      orchestrator,
      cardId: leadCard,
      feature: 'csv',
      branch: 'feat/csv',
      host: 'box',
      tmuxSession: 'lead-1',
    });
    const claimedCard = await newCard();
    // A message the system wrote (a webhook): no actor.
    await applyActions(
      db,
      [
        {
          do: 'message',
          to: { orchestrator: { teamId, cardId: claimedCard } },
          kind: 'mention',
          held: false,
          source: {
            repoFullName: 'acme/web',
            number: 1,
            githubId: 'comment:1',
            url: '',
            authorLogin: 'alice',
            authorAssociation: 'MEMBER',
            body: '@agent hi',
          },
        },
      ],
      { installationId: '77' },
    );
    const [systemMsg] = await db.select().from(messages).where(eq(messages.githubId, 'comment:1'));

    const start = await counts();
    const revert = (who: typeof owner, changeId: string) =>
      codeOf(call(who, 'changes.revert', { changeId }));

    // Installation: never undone, neither the claim nor the system's later updates.
    expect(await revert(owner, (await latestChange('installation', '77')).id)).toBe('conflict');
    await applyActions(
      db,
      [
        {
          do: 'installation',
          installationId: '77',
          accountLogin: 'acme',
          accountType: 'User',
          suspended: true,
        },
      ],
      { installationId: '77' },
    );
    const suspended = await latestChange('installation', '77');
    expect(suspended).toMatchObject({ via: 'system', actorId: null, kind: 'update' });
    expect(await revert(member, suspended.id)).toBe('forbidden');
    expect(await revert(owner, suspended.id)).toBe('conflict');
    const [stillThere] = await db.select().from(installations).where(eq(installations.id, '77'));
    expect(stillThere).toMatchObject({ teamId, suspended: true });

    // Orchestrator: a registration cannot be undone.
    expect(
      await revert(owner, (await latestChange('orchestrator', orchestrator.orchestratorId)).id),
    ).toBe('conflict');

    // Lead: undoing its registration would leave its card pointing at nothing.
    expect(await revert(owner, (await latestChange('lead', lead.leadId)).id)).toBe('conflict');
    expect(await db.select().from(leads).where(eq(leads.id, lead.leadId))).toHaveLength(1);

    // Card: the claim is undone, the card is requested again.
    expect(await revert(member, (await latestChange('card', claimedCard)).id)).toBe('ok');
    const [card] = await db.select().from(cards).where(eq(cards.id, claimedCard));
    expect(card).toMatchObject({ lane: 'requested', orchestratorId: null });

    // Message: the system's message goes, but only an owner or admin may undo the system.
    const msgChange = await latestChange('message', systemMsg!.id);
    expect(await revert(member, msgChange.id)).toBe('forbidden');
    expect(await revert(owner, msgChange.id)).toBe('ok');

    expect(await counts()).toEqual({ ...start, messages: start.messages - 1 });
    expect(await db.select().from(orchestrators)).toHaveLength(1);
  });
  it('refuses card undos that would break the lead link or delete the card', async () => {
    const owner = await signUp('rev-card-owner@example.com');
    const [team] = await call(owner, 'teams.list', {});
    const teamId: string = team.id;
    await db.insert(installations).values({
      id: '88',
      teamId,
      accountLogin: 'acme2',
      accountType: 'User',
      claimedBy: owner.user.id,
    });
    await db.insert(repos).values({ id: 'r88', installationId: '88', fullName: 'acme2/web' });
    const orchestrator = await call(owner, 'orchestrator.register', { teamId, host: 'box' });
    const newCard = async () => {
      const id = newId('card');
      await db.insert(cards).values({ id, teamId, repoId: 'r88', title: 't', source: 'web' });
      await call(owner, 'cards.claim', { ...orchestrator, cardId: id });
      return id;
    };
    const revert = (changeId: string) => codeOf(call(owner, 'changes.revert', { changeId }));
    const cardRow = async (id: string) =>
      (await db.select().from(cards).where(eq(cards.id, id)))[0];

    // leads.register: the card change would unlink an active lead.
    const cardA = await newCard();
    const lead = await call(owner, 'leads.register', {
      orchestrator,
      cardId: cardA,
      feature: 'a',
      branch: 'feat/a',
      host: 'box',
      tmuxSession: 'lead-a',
    });
    const regChange = await latestChange('card', cardA);
    const beforeCard = await cardRow(cardA);
    expect(beforeCard!.leadId).toBe(lead.leadId);
    expect(await revert(regChange.id)).toBe('conflict');
    expect(await cardRow(cardA)).toEqual(beforeCard);
    const [leadRow] = await db.select().from(leads).where(eq(leads.id, lead.leadId));
    expect(leadRow!.state).not.toBe('retired');

    // leads.remove: the card change would link a retired lead.
    await call(owner, 'leads.remove', { leadId: lead.leadId, moveCardTo: 'closed' });
    const rmChange = await latestChange('card', cardA);
    expect(rmChange.id).not.toBe(regChange.id);
    const afterRemove = await cardRow(cardA);
    expect(await revert(rmChange.id)).toBe('conflict');
    expect(await cardRow(cardA)).toEqual(afterRemove);

    // A card create: undo would delete the card and its messages.
    const cardB = newId('card');
    await db.insert(cards).values({ id: cardB, teamId, repoId: 'r88', title: 'b', source: 'web' });
    const [rowB] = await db.select().from(cards).where(eq(cards.id, cardB));
    const createId = newId('chg');
    await db.insert(changes).values({
      id: createId,
      actorId: owner.user.id,
      via: 'web',
      op: 'cards.create',
      entity: 'card',
      entityId: cardB,
      kind: 'create',
      summary: 'Opened card',
      teamId,
      after: snapshot(rowB),
      groupId: newId('grp'),
    });
    await db.insert(messages).values({
      id: newId('msg'),
      teamId,
      target: 'orchestrator',
      cardId: cardB,
      kind: 'mention',
      state: 'pending',
      repoFullName: 'acme2/web',
      number: 1,
      githubId: 'comment:keep',
      url: '',
      authorLogin: 'alice',
      authorAssociation: 'MEMBER',
      body: 'hi',
    } as never);
    expect(await revert(createId)).toBe('conflict');
    expect(await cardRow(cardB)).toBeDefined();
    expect(await db.select().from(messages).where(eq(messages.cardId, cardB))).toHaveLength(1);

    // A person's plain lane change still undoes.
    const cardC = await newCard();
    await call(owner, 'cards.setLane', { cardId: cardC, lane: 'blocked', reason: 'wait' });
    expect(await revert((await latestChange('card', cardC)).id)).toBe('ok');
    expect((await cardRow(cardC))!.lane).toBe('starting');
  });
});
