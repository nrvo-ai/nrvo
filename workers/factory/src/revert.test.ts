// Undo (changes.revert) of every Factory change entity: what comes back, what refuses, and that
// nothing else is deleted along the way. Team changes live in the team object's change log.

import { env } from 'cloudflare:test';
import { type ChangeRow, changes, type Db, snapshot } from '@nrvo/kernel';
import { and, count, desc, eq, sql } from 'drizzle-orm';
import type { SQLiteTable } from 'drizzle-orm/sqlite-core';
import { beforeEach, describe, expect, it } from 'vitest';
import { githubEventSteps } from './flows/github-event.ts';
import { useGitHub } from './github/api.ts';
import { fakeGitHub } from './github/fake.ts';
import { fx } from './github/fixtures/index.ts';
import { cards, installations, leads, messages, orchestrators, repos } from './schema.ts';
import {
  account,
  call,
  codeOf,
  idIn,
  inAccount,
  inlineClock,
  inlineStep,
  inTeam,
  signUp,
} from './test/helpers.ts';

beforeEach(() => {
  useGitHub(fakeGitHub());
});

let deliveries = 0;
/** A webhook delivery as GitHub sends it, applied by GitHubEventFlow's steps. */
async function deliver(event: string, body: Record<string, unknown>) {
  const id = `rev-${++deliveries}`;
  await account().recordDelivery(id, event, JSON.stringify(body), '77');
  await githubEventSteps(env, id, id, inlineStep, inlineClock);
}

let teamOfTest = '';
/** The team object's database of the test's team. */
const db = <T>(fn: (db: Db) => Promise<T>) => inTeam(teamOfTest, fn);

/** Rows per Factory table, to show an undo deleted nothing it should not have. */
async function counts() {
  const n = (d: Db, table: SQLiteTable) =>
    d
      .select({ n: count() })
      .from(table)
      .then((r) => r[0]!.n);
  return {
    installations: await inAccount((d) => n(d, installations)),
    repos: await db((d) => n(d, repos)),
    cards: await db((d) => n(d, cards)),
    leads: await db((d) => n(d, leads)),
    messages: await db((d) => n(d, messages)),
    orchestrators: await db((d) => n(d, orchestrators)),
  };
}

const latestChange = async (entity: string, entityId: string) => {
  const [c] = await db((d) =>
    d
      .select()
      .from(changes)
      .where(and(eq(changes.entity, entity as never), eq(changes.entityId, entityId)))
      .orderBy(desc(changes.at), desc(changes.seq), desc(sql`rowid`))
      .limit(1),
  );
  return c!;
};

/** A change written outside an op (the install claim, a webhook), into the team's log. */
const logChange = (
  teamId: string,
  c: Partial<ChangeRow> &
    Pick<ChangeRow, 'op' | 'entity' | 'entityId' | 'kind' | 'summary' | 'via'>,
) => {
  const id = idIn(teamId, 'chg');
  return inTeam(teamId, async (d) => {
    await d.insert(changes).values({
      at: new Date(),
      seq: 0,
      actorId: null,
      teamId,
      groupId: idIn(teamId, 'grp'),
      ...c,
      id,
    });
    return id;
  });
};

describe('changes.revert', () => {
  it('restores cards and messages and refuses leads, installations and orchestrators', async () => {
    const owner = await signUp('rev-owner@example.com');
    const member = await signUp('rev-member@example.com');
    const [team] = await call(owner, 'teams.list', {});
    const teamId: string = team.id;
    teamOfTest = teamId;
    await call(owner, 'teams.members', {
      teamId,
      set: [{ email: member.user.email, role: 'member' }],
    });

    // The claim as setup.ts records it: a person's 'create' of the installation, in the team's log.
    await inAccount((d) =>
      d.insert(installations).values({
        id: '77',
        teamId,
        accountLogin: 'acme',
        accountType: 'User',
        claimedBy: owner.user.id,
      }),
    );
    const [inst] = await inAccount((d) =>
      d.select().from(installations).where(eq(installations.id, '77')),
    );
    await logChange(teamId, {
      actorId: owner.user.id,
      via: 'web',
      op: 'installations.claim',
      entity: 'installation',
      entityId: '77',
      kind: 'create',
      summary: 'Claimed GitHub App installation on acme',
      after: snapshot(inst),
    });
    const r77 = idIn(teamId, 'repo');
    await db((d) =>
      d
        .insert(repos)
        .values({ id: r77, githubId: '770', installationId: '77', fullName: 'acme/web' }),
    );

    const orchestrator = await call(member, 'orchestrator.register', { teamId, host: 'box' });
    const newCard = async (extra: Partial<typeof cards.$inferInsert> = {}) => {
      const id = idIn(teamId, 'card');
      await db((d) =>
        d.insert(cards).values({ id, teamId, repoId: r77, title: 't', source: 'web', ...extra }),
      );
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
    // A card that came from issue #1 of acme/web, claimed.
    const claimedCard = await newCard({ source: 'issue', sourceNumber: 1, issueNumber: 1 });
    // A message the system wrote: a member's @agent on that issue, applied by the webhook path.
    await deliver(
      'issue_comment',
      fx('issue_comment', (p) => {
        p.installation = { id: 77, account: { login: 'acme', type: 'User' } };
        p.repository = { id: 770, full_name: 'acme/web', html_url: 'https://github.com/acme/web' };
        p.issue.number = 1;
        p.comment.id = 1;
        p.comment.body = '@agent hi';
      }),
    );
    const [systemMsg] = await db((d) =>
      d.select().from(messages).where(eq(messages.githubId, 'comment:1')),
    );
    expect(systemMsg).toMatchObject({
      kind: 'mention',
      cardId: claimedCard,
      target: 'orchestrator',
    });

    const start = await counts();
    const revert = (who: typeof owner, changeId: string) =>
      codeOf(call(who, 'changes.revert', { changeId }));

    // Installation: never undone, neither the claim nor the system's later updates.
    expect(await revert(owner, (await latestChange('installation', '77')).id)).toBe('conflict');
    // GitHub suspends the App: the webhook path updates the installation and logs it as the system.
    await deliver(
      'installation',
      fx('installation', (p) => {
        p.action = 'suspend';
        p.installation = { id: 77, account: { login: 'acme', type: 'User' } };
      }),
    );
    const suspended = await latestChange('installation', '77');
    expect(suspended).toMatchObject({ via: 'system', actorId: null, kind: 'update' });
    expect(await revert(member, suspended.id)).toBe('forbidden');
    expect(await revert(owner, suspended.id)).toBe('conflict');
    const [stillThere] = await inAccount((d) =>
      d.select().from(installations).where(eq(installations.id, '77')),
    );
    expect(stillThere).toMatchObject({ teamId, suspended: true });

    // Orchestrator: a registration cannot be undone.
    expect(
      await revert(owner, (await latestChange('orchestrator', orchestrator.orchestratorId)).id),
    ).toBe('conflict');

    // Lead: undoing its registration would leave its card pointing at nothing.
    expect(await revert(owner, (await latestChange('lead', lead.leadId)).id)).toBe('conflict');
    expect(await db((d) => d.select().from(leads).where(eq(leads.id, lead.leadId)))).toHaveLength(
      1,
    );

    // Card: the claim is undone, the card is requested again.
    expect(await revert(member, (await latestChange('card', claimedCard)).id)).toBe('ok');
    const [card] = await db((d) => d.select().from(cards).where(eq(cards.id, claimedCard)));
    expect(card).toMatchObject({ lane: 'requested', orchestratorId: null });

    // Message: the system's message goes, but only an owner or admin may undo the system.
    const msgChange = await latestChange('message', systemMsg!.id);
    expect(await revert(member, msgChange.id)).toBe('forbidden');
    expect(await revert(owner, msgChange.id)).toBe('ok');

    expect(await counts()).toEqual({ ...start, messages: start.messages - 1 });
    expect(await db((d) => d.select().from(orchestrators))).toHaveLength(1);
  });
  it('refuses card undos that would break the lead link or delete the card', async () => {
    const owner = await signUp('rev-card-owner@example.com');
    const [team] = await call(owner, 'teams.list', {});
    const teamId: string = team.id;
    teamOfTest = teamId;
    await inAccount((d) =>
      d.insert(installations).values({
        id: '88',
        teamId,
        accountLogin: 'acme2',
        accountType: 'User',
        claimedBy: owner.user.id,
      }),
    );
    const r88 = idIn(teamId, 'repo');
    await db((d) =>
      d
        .insert(repos)
        .values({ id: r88, githubId: '880', installationId: '88', fullName: 'acme2/web' }),
    );
    const orchestrator = await call(owner, 'orchestrator.register', { teamId, host: 'box' });
    const newCard = async () => {
      const id = idIn(teamId, 'card');
      await db((d) =>
        d.insert(cards).values({ id, teamId, repoId: r88, title: 't', source: 'web' }),
      );
      await call(owner, 'cards.claim', { ...orchestrator, cardId: id });
      return id;
    };
    const revert = (changeId: string) => codeOf(call(owner, 'changes.revert', { changeId }));
    const cardRow = async (id: string) =>
      (await db((d) => d.select().from(cards).where(eq(cards.id, id))))[0];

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
    const [leadRow] = await db((d) => d.select().from(leads).where(eq(leads.id, lead.leadId)));
    expect(leadRow!.state).not.toBe('retired');

    // leads.remove: the card change would link a retired lead.
    await call(owner, 'leads.remove', { leadId: lead.leadId, moveCardTo: 'closed' });
    const rmChange = await latestChange('card', cardA);
    expect(rmChange.id).not.toBe(regChange.id);
    const afterRemove = await cardRow(cardA);
    expect(await revert(rmChange.id)).toBe('conflict');
    expect(await cardRow(cardA)).toEqual(afterRemove);

    // A card create: undo would delete the card and its messages.
    const cardB = idIn(teamId, 'card');
    await db((d) =>
      d.insert(cards).values({ id: cardB, teamId, repoId: r88, title: 'b', source: 'web' }),
    );
    const [rowB] = await db((d) => d.select().from(cards).where(eq(cards.id, cardB)));
    const createId = await logChange(teamId, {
      actorId: owner.user.id,
      via: 'web',
      op: 'cards.create',
      entity: 'card',
      entityId: cardB,
      kind: 'create',
      summary: 'Opened card',
      after: snapshot(rowB),
    });
    await db((d) =>
      d.insert(messages).values({
        id: idIn(teamId, 'msg'),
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
      }),
    );
    expect(await revert(createId)).toBe('conflict');
    expect(await cardRow(cardB)).toBeDefined();
    expect(
      await db((d) => d.select().from(messages).where(eq(messages.cardId, cardB))),
    ).toHaveLength(1);

    // A person's plain lane change still undoes.
    const cardC = await newCard();
    await call(owner, 'cards.setLane', { cardId: cardC, lane: 'blocked', reason: 'wait' });
    expect(await revert((await latestChange('card', cardC)).id)).toBe('ok');
    expect((await cardRow(cardC))!.lane).toBe('starting');
  });

  it('an unscoped or unknown change id is not found', async () => {
    const owner = await signUp('rev-unscoped@example.com');
    const [team] = await call(owner, 'teams.list', {});
    const revert = (changeId: string) => codeOf(call(owner, 'changes.revert', { changeId }));
    expect(await revert('chg_7k2m9q4x1c0zab')).toBe('not_found');
    expect(await revert(idIn(team.id, 'chg'))).toBe('not_found');
  });
});
