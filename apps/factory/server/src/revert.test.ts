// Undo (changes.revert) of every Factory change entity: what comes back, what refuses, and that
// nothing else is deleted along the way.

import { changes, newId, snapshot } from '@nrvo/kernel';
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
});
