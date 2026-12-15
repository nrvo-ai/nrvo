// Routing applied to a team object: cards, messages, lanes, the PR mirror and PR checks. Each
// event is stored in the account object as the webhook stores it, then run through
// GitHubEventFlow's steps with an inline `step` (flows.test.ts runs the real Workflows).

import { env, runInDurableObject } from 'cloudflare:test';
import { type Actor, changes, type Db, type Topic } from '@nrvo/kernel';
import { and, eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Env } from '../env.ts';
import { githubEventSteps } from '../flows/github-event.ts';
import { prCheckSteps } from '../flows/pr-check.ts';
import { cards, installations, issueLinks, leads, messages, pulls, repos } from '../schema.ts';
import {
  account,
  call,
  codeOf,
  idIn,
  inAccount,
  inlineClock,
  inlineStep,
  signUp,
  teamObject,
} from '../test/helpers.ts';
import { useGitHub } from './api.ts';
import { pullIdOf } from './apply.ts';
import { type FakeGitHub, fakeGitHub } from './fake.ts';
import { fx, type Payload } from './fixtures/index.ts';

/**
 * A query builder on the test team's object database: the chain is recorded here and run inside
 * the object when awaited, so the assertions read as they did on Postgres.
 */
function remoteDb(run: <T>(fn: (db: Db) => Promise<T>) => Promise<T>): Db {
  const chain = (calls: [PropertyKey, unknown[]][]): unknown =>
    new Proxy(() => {}, {
      get(_t, prop) {
        if (prop === 'then')
          return (ok: (v: unknown) => unknown, ko: (e: unknown) => unknown) =>
            run(
              (d) =>
                calls.reduce<unknown>(
                  // biome-ignore lint/suspicious/noExplicitAny: replaying a recorded builder chain
                  (q, [m, args]) => (q as any)[m](...args),
                  d,
                ) as Promise<unknown>,
            ).then(ok, ko);
        return (...args: unknown[]) => chain([...calls, [prop, args]]);
      },
    });
  return chain([]) as Db;
}

let seq = 0;
let gh: FakeGitHub;
let teamId: string;
let userId: string;
let person: Actor;
/** The team object's id of GitHub repo 1001 (nrvo-ai/web). */
let REPO: string;
const GITHUB_REPO = '1001';
/** PR checks the event flow started (PR_CHECK_FLOW stubbed: flows.test.ts runs the real one). */
let checks: { id: string; params: { teamId: string; pullId: string } }[];

const db = remoteDb((fn) => runInDurableObject(teamObject(teamId), (o) => fn(o.db)));

const flowEnv = (): Env =>
  ({
    ...env,
    PR_CHECK_FLOW: {
      create: async (o: (typeof checks)[number]) => void checks.push(o),
    } as unknown as Workflow,
  }) as Env;

/** Deliver `body` as GitHub would (stored in the account object), then run its Workflow's steps. */
async function event(name: string, body: Payload, deliveryId = `d${++seq}`): Promise<string> {
  const inst = body.installation?.id;
  await account().recordDelivery(
    deliveryId,
    name,
    JSON.stringify(body),
    inst == null ? null : String(inst),
  );
  return githubEventSteps(flowEnv(), deliveryId, deliveryId, inlineStep, inlineClock);
}

/** Collect what the team object publishes on `topic` until the returned stop is called. */
async function listen(topic: Topic, heard: unknown[]): Promise<() => Promise<void>> {
  const stop = await runInDurableObject(teamObject(teamId), (o) =>
    o.bus.subscribe(topic, (m) => heard.push(m)),
  );
  return () => runInDurableObject(teamObject(teamId), () => stop());
}

const topic = (kind: string, id: string) => `scope:${kind}:${id}` as Topic;

/** Set a Worker setting as the team object sees it (its `this.env`). */
const setTeamSetting = (name: 'GITHUB_APP_SLUG', value: string) =>
  runInDurableObject(teamObject(teamId), (o) => {
    (o as unknown as { env: Record<string, unknown> }).env[name] = value;
  });

/** Installation 42 claimed by team T with nrvo-ai/web; a lead on PR 7 when `withLead`. */
async function setup(withLead = true) {
  const actor = await signUp(`t${++seq}@example.com`);
  userId = actor.user.id;
  person = actor;
  const [team] = await call(actor, 'teams.list', {});
  teamId = team.id;
  await setTeamSetting('GITHUB_APP_SLUG', 'factory');
  await inAccount((d) =>
    d
      .insert(installations)
      .values({ id: '42', teamId, accountLogin: 'nrvo-ai', accountType: 'Organization' }),
  );
  REPO = idIn(teamId, 'repo');
  await db
    .insert(repos)
    .values({ id: REPO, githubId: GITHUB_REPO, installationId: '42', fullName: 'nrvo-ai/web' });
  if (!withLead) return null;
  const cardId = idIn(teamId, 'card');
  const leadId = idIn(teamId, 'lead');
  await db.insert(cards).values({
    id: cardId,
    teamId,
    repoId: REPO,
    title: 'Fix the login flow',
    source: 'web',
    lane: 'building',
    leadId,
  });
  await db.insert(leads).values({
    id: leadId,
    teamId,
    userId,
    cardId,
    feature: 'login',
    label: 'lead:login',
    branch: 'lead/login',
    prNumber: 7,
    keyHash: idIn(teamId, 'k'),
    host: 'box',
    tmuxSession: 'login',
  });
  return { cardId, leadId };
}

beforeEach(() => {
  gh = fakeGitHub();
  useGitHub(gh);
  checks = [];
});

describe('applying routed events', () => {
  it('routing the same event twice creates one message', async () => {
    const lead = (await setup())!;
    const comment = fx('issue_comment', (p) => {
      p.issue.number = 7;
      p.issue.pull_request = { url: 'x' };
    });
    const heard: unknown[] = [];
    const stop = await listen(topic('lead', lead.leadId), heard);
    await event('issue_comment', comment);
    await event('issue_comment', comment);
    await stop();
    const rows = await db.select().from(messages);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      teamId,
      target: 'lead',
      leadId: lead.leadId,
      cardId: lead.cardId,
      kind: 'comment',
      state: 'pending',
      githubId: 'comment:3001',
      authorLogin: 'alice',
      body: '@agent please fix this',
    });
    expect(heard).toEqual([{ type: 'invalidate', entity: 'message', id: rows[0]!.id }]);
    const logged = await db.select().from(changes).where(eq(changes.entity, 'message'));
    expect(logged).toHaveLength(1);
    expect(logged[0]).toMatchObject({ via: 'system', actorId: null, teamId });
  });

  it('a new @agent issue becomes a requested card in the right team', async () => {
    await setup(false);
    const heard: unknown[] = [];
    const stop = await listen(topic('orchestrator', teamId), heard);
    await event('issues', fx('issues'));
    await event('issues', fx('issues'));
    await stop();
    const all = await db.select().from(cards);
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({
      teamId,
      repoId: REPO,
      lane: 'requested',
      source: 'issue',
      sourceNumber: 13,
      issueNumber: 13,
      title: 'Add dark mode',
    });
    const rows = await db.select().from(messages);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      target: 'orchestrator',
      leadId: null,
      cardId: all[0]!.id,
      kind: 'new_request',
      state: 'pending',
      githubId: 'issue:2002',
    });
    expect(heard).toEqual([{ type: 'invalidate', entity: 'message', id: rows[0]!.id }]);
  });

  it('an outsider’s @agent issue makes no card and stores nothing', async () => {
    await setup(false);
    const heard: unknown[] = [];
    const stop = await listen(topic('team', teamId), heard);
    const result = await event(
      'issues',
      fx('issues', (p) => {
        p.issue.author_association = 'NONE';
      }),
      'd-out',
    );
    await stop();
    expect(result).toBe('skipped: author alice not trusted');
    expect(await db.select().from(cards)).toEqual([]);
    expect(await db.select().from(messages)).toEqual([]);
    expect(await db.select().from(changes)).toEqual([]);
    expect(heard).toEqual([]);
    // The stored payload is forgotten with the delivery, as for every applied delivery.
    expect(await account().delivery('d-out')).toBeNull();
  });

  it('an outsider editing their issue to name a lead does not link it', async () => {
    await setup();
    const result = await event(
      'issues',
      fx('issues', (p) => {
        p.action = 'edited';
        p.issue.author_association = 'NONE';
        p.issue.labels = [{ name: 'lead:login' }];
        p.issue.body = 'Fixes #7';
      }),
    );
    expect(result).toBe('skipped: author alice not trusted');
    expect(await db.select().from(issueLinks)).toEqual([]);
    expect(await db.select().from(messages)).toEqual([]);
  });

  it('an outsider’s review or review comment on a lead PR is dropped', async () => {
    await setup();
    for (const name of ['pull_request_review', 'pull_request_review_comment'] as const) {
      const item = name === 'pull_request_review' ? 'review' : 'comment';
      const result = await event(
        name,
        fx(name, (p) => {
          p[item].user = { login: 'mallory', id: 666, type: 'User' };
          p[item].author_association = 'NONE';
        }),
      );
      expect(result).toBe('skipped: author mallory not trusted');
    }
    expect(await db.select().from(messages)).toEqual([]);
    expect(await db.select().from(changes)).toEqual([]);
  });

  it('a member’s @agent comment on an outsider’s issue makes a card', async () => {
    await setup(false);
    await event(
      'issue_comment',
      fx('issue_comment', (p) => {
        p.issue.user = { login: 'mallory', id: 666, type: 'User' };
        p.issue.author_association = 'NONE';
      }),
    );
    const all = await db.select().from(cards);
    expect(all).toMatchObject([{ lane: 'requested', held: false }]);
    const sent = await db.select().from(messages);
    expect(sent).toMatchObject([
      { kind: 'new_request', state: 'pending', authorLogin: 'alice', cardId: all[0]!.id },
    ]);
  });

  it('an outsider’s comment on a lead PR is dropped; its CI failure still reaches the lead', async () => {
    const lead = (await setup())!;
    const result = await event(
      'issue_comment',
      fx('issue_comment', (p) => {
        p.issue.number = 7;
        p.issue.pull_request = { url: 'x' };
        p.comment.user = { login: 'mallory', id: 666, type: 'User' };
        p.comment.author_association = 'NONE';
      }),
    );
    expect(result).toBe('skipped: author mallory not trusted');
    expect(await db.select().from(messages)).toEqual([]);
    await event('check_suite', fx('check_suite'));
    const sent = await db.select().from(messages);
    expect(sent).toMatchObject([
      { kind: 'ci_failed', state: 'pending', target: 'lead', leadId: lead.leadId, number: 7 },
    ]);
  });

  it('a private org member reported as CONTRIBUTOR is checked with GitHub and let through', async () => {
    await setup(false);
    // GitHub reports a member whose membership is private as CONTRIBUTOR (or NONE) on a public
    // repo. The App reads the org's members (Members: read) and finds alice there.
    gh.orgMembers.add('nrvo-ai:alice');
    await event(
      'issues',
      fx('issues', (p) => {
        p.issue.author_association = 'CONTRIBUTOR';
      }),
    );
    const [card] = await db.select().from(cards);
    expect(card).toMatchObject({ held: false, lane: 'requested' });
    const [msg] = await db.select().from(messages);
    expect(msg).toMatchObject({ kind: 'new_request', state: 'pending' });
    expect(gh.calls.filter((c) => c.method === 'isOrgMember')).toEqual([
      { method: 'isOrgMember', args: ['42', 'nrvo-ai', 'alice'] },
    ]);
  });

  it('a comment by a private org member on a lead PR reaches the lead', async () => {
    const lead = (await setup())!;
    gh.orgMembers.add('nrvo-ai:alice');
    await event(
      'issue_comment',
      fx('issue_comment', (p) => {
        p.issue.number = 7;
        p.issue.pull_request = { url: 'x' };
        p.comment.author_association = 'NONE';
      }),
    );
    const [msg] = await db.select().from(messages);
    expect(msg).toMatchObject({ leadId: lead.leadId, kind: 'comment', state: 'pending' });
  });

  it('a non-member reported as CONTRIBUTOR is dropped', async () => {
    await setup(false);
    const result = await event(
      'issues',
      fx('issues', (p) => {
        p.issue.author_association = 'CONTRIBUTOR';
      }),
    );
    expect(result).toBe('skipped: author alice not trusted');
    expect(await db.select().from(cards)).toEqual([]);
    expect(await db.select().from(messages)).toEqual([]);
    expect(gh.calls.filter((c) => c.method === 'isOrgMember')).toHaveLength(1);
  });

  it('trusted associations, bots and user-owned installations are not looked up', async () => {
    await setup(false);
    await event('issues', fx('issues'));
    await event(
      'issues',
      fx('issues', (p) => {
        p.issue.id = 2003;
        p.issue.number = 14;
        p.issue.author_association = 'NONE';
        p.issue.user = { login: 'some-bot[bot]', id: 9, type: 'Bot' };
      }),
    );
    await inAccount((d) =>
      d.update(installations).set({ accountType: 'User' }).where(eq(installations.id, '42')),
    );
    await event(
      'issues',
      fx('issues', (p) => {
        p.issue.id = 2004;
        p.issue.number = 15;
        p.issue.author_association = 'NONE';
      }),
    );
    expect(gh.calls.filter((c) => c.method === 'isOrgMember')).toEqual([]);
    // The member's issue made its card; the two untrusted ones stored nothing.
    expect(await db.select().from(cards)).toHaveLength(1);
    expect(await db.select().from(messages)).toMatchObject([{ githubId: 'issue:2002' }]);
  });

  it('a membership lookup GitHub cannot answer fails the job, so it is retried', async () => {
    await setup(false);
    gh.orgMembersDown = true;
    await expect(
      event(
        'issues',
        fx('issues', (p) => {
          p.issue.author_association = 'CONTRIBUTOR';
        }),
      ),
    ).rejects.toThrow(/GitHub could not be reached/);
    expect(await db.select().from(cards)).toEqual([]);
  });

  it('two @agent comments on one issue make one card', async () => {
    await setup(false);
    await event('issue_comment', fx('issue_comment'));
    await event(
      'issue_comment',
      fx('issue_comment', (p) => {
        p.comment.id = 3002;
        p.comment.body = '@agent also check Firefox';
      }),
    );
    const all = await db.select().from(cards);
    expect(all).toHaveLength(1);
    const sent = await db.select().from(messages).orderBy(messages.createdAt);
    expect(sent.map((m) => [m.kind, m.target, m.cardId])).toEqual([
      ['new_request', 'orchestrator', all[0]!.id],
      ['mention', 'orchestrator', all[0]!.id],
    ]);
  });

  it('the same pull_request delivery run twice sends one merged message', async () => {
    await setup();
    await event('pull_request', fx('pull_request'), 'd-merged');
    await event('pull_request', fx('pull_request'), 'd-merged');
    const sent = await db.select().from(messages);
    expect(sent).toMatchObject([{ kind: 'merged' }]);
  });

  it('merged PR moves the card to merged', async () => {
    const lead = (await setup())!;
    await event('pull_request', fx('pull_request'));
    const [card] = await db.select().from(cards).where(eq(cards.id, lead.cardId));
    expect(card).toMatchObject({ lane: 'merged' });
    const [msg] = await db.select().from(messages);
    expect(msg).toMatchObject({ kind: 'merged', state: 'pending', leadId: lead.leadId });
    const [pull] = await db.select().from(pulls);
    expect(pull).toMatchObject({ repoId: REPO, number: 7, state: 'closed', merged: true });
    const moves = await db.select().from(changes).where(eq(changes.entity, 'card'));
    expect(moves).toMatchObject([{ via: 'system', kind: 'update', entityId: lead.cardId }]);
  });

  it('PR closed unmerged blocks the card and parks the lead; reopening undoes both', async () => {
    const lead = (await setup())!;
    const closed = fx('pull_request', (p) => {
      p.pull_request.merged = false;
    });
    await event('pull_request', closed);
    let [card] = await db.select().from(cards).where(eq(cards.id, lead.cardId));
    expect(card).toMatchObject({
      lane: 'blocked',
      prevLane: 'building',
      blockedReason: 'PR closed unmerged',
    });
    const [row] = await db.select().from(leads).where(eq(leads.id, lead.leadId));
    expect(row!.state).toBe('parked');
    const sent = await db.select().from(messages);
    expect(sent.map((m) => [m.target, m.kind, m.cardId]).sort()).toEqual([
      ['lead', 'closed', lead.cardId],
      ['orchestrator', 'closed', lead.cardId],
    ]);
    await event(
      'pull_request',
      fx('pull_request', (p) => {
        p.action = 'reopened';
        p.pull_request.state = 'open';
        p.pull_request.merged = false;
      }),
    );
    [card] = await db.select().from(cards).where(eq(cards.id, lead.cardId));
    expect(card).toMatchObject({ lane: 'building', prevLane: null, blockedReason: null });
    const [again] = await db.select().from(leads).where(eq(leads.id, lead.leadId));
    expect(again!.state).toBe('active');
  });

  it('a lead label links the issue', async () => {
    const lead = (await setup())!;
    await event(
      'issues',
      fx('issues', (p) => {
        p.action = 'labeled';
        p.label = { name: 'lead:login' };
      }),
    );
    expect(await db.select().from(issueLinks)).toMatchObject([
      { leadId: lead.leadId, repoId: REPO, issueNumber: 13 },
    ]);
    // Linked now: an @agent comment on it goes to the lead, not to a new card.
    await event(
      'issue_comment',
      fx('issue_comment', (p) => {
        p.issue.number = 13;
      }),
    );
    expect(await db.select().from(cards)).toHaveLength(1);
    expect(await db.select().from(messages)).toMatchObject([
      { kind: 'mention', leadId: lead.leadId },
    ]);
  });

  it('@agent on a PR asks GitHub whether its branch is in a fork', async () => {
    await setup();
    const pull = (n: number, head: string) =>
      gh.pulls.set(`nrvo-ai/web#${n}`, {
        number: n,
        state: 'open',
        draft: false,
        merged: false,
        mergeable: true,
        headSha: 'f00',
        headRepoFullName: head,
        headRef: 'patch',
        labels: [],
      });
    pull(9, 'nrvo-ai/web');
    pull(10, 'mallory/web');
    const on = (n: number) =>
      fx('issue_comment', (p) => {
        p.issue.number = n;
        p.issue.pull_request = { url: 'x' };
        p.comment.id = 3000 + n;
      });
    await event('issue_comment', on(9));
    await event('issue_comment', on(10));
    const adopted = await db.select().from(cards).where(eq(cards.source, 'pr'));
    expect(adopted).toMatchObject([{ sourceNumber: 9, issueNumber: null, lane: 'requested' }]);
    const fork = await db.select().from(messages).where(eq(messages.number, 10));
    expect(fork).toMatchObject([
      {
        target: 'orchestrator',
        kind: 'new_request',
        cardId: null,
        body: '[fork] @agent please fix this',
      },
    ]);
  });

  it('a synchronize queues a pr_check', async () => {
    await setup();
    const out = await event(
      'pull_request',
      fx('pull_request', (p) => {
        p.action = 'synchronize';
        p.pull_request.state = 'open';
        p.pull_request.merged = false;
      }),
      'd-sync',
    );
    expect(out).toMatch(/pullCheck/);
    expect(checks.map((c) => c.params)).toEqual([{ teamId, pullId: pullIdOf(REPO, 7) }]);
    // Started under an id of the delivery's, so a retried step starts no second check.
    expect(checks.map((c) => c.id)).toEqual(['d-sync-check-0']);
  });

  it('pr_check sends conflict once', async () => {
    const lead = (await setup())!;
    gh.pulls.set('nrvo-ai/web#7', {
      number: 7,
      state: 'open',
      draft: true,
      merged: false,
      mergeable: false,
      headSha: 'aaaaaaa1111111',
      headRepoFullName: 'nrvo-ai/web',
      headRef: 'lead/login',
      labels: ['lead:login'],
    });
    const check = () => prCheckSteps(env, { teamId, pullId: pullIdOf(REPO, 7) }, inlineStep);
    await check();
    await check();
    const sent = await db.select().from(messages);
    expect(sent).toMatchObject([{ kind: 'conflict', leadId: lead.leadId, state: 'pending' }]);
    const [pull] = await db
      .select()
      .from(pulls)
      .where(and(eq(pulls.repoId, REPO), eq(pulls.number, 7)));
    expect(pull!.mergeable).toBe(false);
    const logged = await db.select().from(changes).where(eq(changes.entity, 'message'));
    expect(logged).toMatchObject([
      { via: 'system', actorId: null, op: 'github.prCheck', clientName: 'GitHub installation 42' },
    ]);
  });

  it('two pr_checks at once send one conflict', async () => {
    await setup();
    gh.pulls.set('nrvo-ai/web#7', {
      number: 7,
      state: 'open',
      draft: true,
      merged: false,
      mergeable: false,
      headSha: 'aaaaaaa1111111',
      headRepoFullName: 'nrvo-ai/web',
      headRef: 'lead/login',
      labels: ['lead:login'],
    });
    const check = () => prCheckSteps(env, { teamId, pullId: pullIdOf(REPO, 7) }, inlineStep);
    await Promise.all([check(), check(), check()]);
    expect(await db.select().from(messages)).toMatchObject([{ kind: 'conflict' }]);
  });

  it('an unclaimed installation is skipped, but its installation events are kept', async () => {
    expect(await event('installation', fx('installation'))).toMatch(/installation/i);
    expect(await inAccount((d) => d.select().from(installations))).toMatchObject([
      { id: '42', teamId: null, accountLogin: 'nrvo-ai', accountType: 'Organization' },
    ]);
    // Its repos have no team to live in yet: the claim lists them from GitHub.
    expect(await event('issues', fx('issues'))).toBe('skipped: unclaimed installation');
    await event('installation_repositories', fx('installation_repositories'));
    expect(await inAccount((d) => d.select().from(installations))).toMatchObject([
      { id: '42', teamId: null },
    ]);
  });

  it('installation events of a claimed installation bring its repos to the team', async () => {
    await setup(false);
    await event('installation_repositories', fx('installation_repositories'));
    expect((await db.select().from(repos)).map((r) => r.fullName).sort()).toEqual([
      'nrvo-ai/api',
      'nrvo-ai/web',
    ]);
    const logged = await db.select().from(changes).where(eq(changes.entity, 'installation'));
    expect(logged).toMatchObject([
      {
        via: 'system',
        actorId: null,
        op: 'github.event',
        kind: 'update',
        entityId: '42',
        summary: 'GitHub App updated on nrvo-ai',
      },
    ]);
  });

  it('an issue and a comment with the same GitHub id both become cards', async () => {
    await setup(false);
    await event(
      'issues',
      fx('issues', (p) => (p.issue.id = 3001)),
    );
    await event('issue_comment', fx('issue_comment'));
    const all = await db.select().from(cards);
    expect(all.map((c) => c.sourceNumber).sort()).toEqual([12, 13]);
    const sent = await db.select().from(messages);
    expect(sent.map((m) => m.githubId).sort()).toEqual(['comment:3001', 'issue:3001']);
  });

  it('a failed suite covering two lead PRs tells both leads', async () => {
    const first = (await setup())!;
    const cardId = idIn(teamId, 'card');
    const leadId = idIn(teamId, 'lead');
    await db.insert(cards).values({
      id: cardId,
      teamId,
      repoId: REPO,
      title: 'Second',
      source: 'web',
      lane: 'building',
      leadId,
    });
    await db.insert(leads).values({
      id: leadId,
      teamId,
      userId,
      cardId,
      feature: 'second',
      label: 'lead:second',
      branch: 'lead/second',
      prNumber: 8,
      keyHash: idIn(teamId, 'k'),
      host: 'box',
      tmuxSession: 'second',
    });
    await event(
      'check_suite',
      fx('check_suite', (p) => {
        p.check_suite.pull_requests.push({ number: 8 });
      }),
    );
    const sent = await db.select().from(messages).where(eq(messages.kind, 'ci_failed'));
    expect(sent.map((m) => [m.leadId, m.githubId]).sort()).toEqual(
      [
        [first.leadId, 'suite:7001:7'],
        [leadId, 'suite:7001:8'],
      ].sort(),
    );
  });

  it("the app's own comment is ignored under its configured slug", async () => {
    await setup();
    await setTeamSetting('GITHUB_APP_SLUG', 'factory-dev');
    await event(
      'issue_comment',
      fx('issue_comment', (p) => {
        p.issue.number = 7;
        p.issue.pull_request = { url: 'x' };
        p.comment.user = { login: 'factory-dev[bot]', type: 'Bot' };
      }),
    );
    expect(await db.select().from(messages)).toEqual([]);
  });

  it('a repo recreated under the same name is processed by webhook', async () => {
    await setup(false);
    // Deleted on GitHub and made again: a new id, the old name.
    expect(
      await event(
        'issues',
        fx('issues', (p) => {
          p.repository.id = 1009;
        }),
      ),
    ).toMatch(/card/);
    const rows = await db.select().from(repos);
    expect(rows).toMatchObject([
      { githubId: '1009', installationId: '42', fullName: 'nrvo-ai/web' },
    ]);
    expect(await db.select().from(cards)).toMatchObject([{ repoId: rows[0]!.id }]);
  });

  it("another installation's stale row of the same name is renamed, never deleted", async () => {
    await setup(false);
    await db.delete(repos);
    await inAccount((d) =>
      d
        .insert(installations)
        .values({ id: '43', teamId, accountLogin: 'old', accountType: 'User' }),
    );
    await db.insert(repos).values([
      { id: idIn(teamId, 'repo'), githubId: '999', installationId: '43', fullName: 'nrvo-ai/web' },
      { id: idIn(teamId, 'repo'), githubId: '998', installationId: '43', fullName: 'nrvo-ai/api' },
    ]);
    // By an event on the repo.
    await event('issues', fx('issues'));
    // By the installation adding a repo.
    await event('installation_repositories', fx('installation_repositories'));
    const rows = await db.select().from(repos).orderBy(repos.githubId);
    expect(rows.map((r) => [r.githubId, r.installationId, r.fullName])).toEqual([
      ['1001', '42', 'nrvo-ai/web'],
      ['1002', '42', 'nrvo-ai/api'],
      ['998', '43', 'nrvo-ai/api#998'],
      ['999', '43', 'nrvo-ai/web#999'],
    ]);
  });

  describe('revocation through the webhook path', () => {
    /** A lead on a claimed card of nrvo-ai/web, and how to ask for its GitHub token. */
    async function workingLead() {
      await setup(false);
      const agent: Actor = { ...person, via: 'mcp', clientName: 'Test Agent' };
      const orchestrator = await call(person, 'orchestrator.register', { teamId, host: 'box' });
      const cardId = idIn(teamId, 'card');
      await db
        .insert(cards)
        .values({ id: cardId, teamId, repoId: REPO, title: 't', source: 'web' });
      await call(person, 'cards.claim', { ...orchestrator, cardId });
      const lead = await call(person, 'leads.register', {
        orchestrator,
        cardId,
        feature: 'csv',
        branch: 'feat/csv',
        host: 'box',
        tmuxSession: 'lead-1',
      });
      return () =>
        codeOf(
          call(agent, 'github.token', { lead: { leadId: lead.leadId, key: lead.key } }, 'mcp'),
        );
    }

    it('a repo taken out of the installation stops working, and keeps its cards', async () => {
      const token = await workingLead();
      expect(await token()).toBe('ok');
      await event(
        'installation_repositories',
        fx('installation_repositories', (p) => {
          p.action = 'removed';
          p.repositories_added = [];
          p.repositories_removed = [{ id: 1001, full_name: 'nrvo-ai/web' }];
        }),
      );
      expect(await token()).toBe('not_found');
      // Cards keep the repo's history: the row stays, detached from any installation.
      expect(await db.select().from(repos)).toMatchObject([
        { id: REPO, githubId: GITHUB_REPO, installationId: '' },
      ]);
      expect(await db.select().from(cards)).toHaveLength(1);
    });

    it('an uninstalled App stops every repo of the installation', async () => {
      const token = await workingLead();
      expect(await token()).toBe('ok');
      await event(
        'installation',
        fx('installation', (p) => {
          p.action = 'deleted';
        }),
      );
      expect(await inAccount((d) => d.select().from(installations))).toMatchObject([
        { id: '42', teamId, suspended: true },
      ]);
      expect(await token()).toBe('not_found');
      const logged = await db.select().from(changes).where(eq(changes.entity, 'installation'));
      expect(logged).toMatchObject([
        { summary: 'GitHub App uninstalled on nrvo-ai', via: 'system' },
      ]);
    });

    it('a repo moved to another installation of the team follows it', async () => {
      const token = await workingLead();
      await inAccount((d) =>
        d
          .insert(installations)
          .values({ id: '43', teamId, accountLogin: 'nrvo-ai', accountType: 'Organization' }),
      );
      await event(
        'issues',
        fx('issues', (p) => {
          p.installation.id = 43;
        }),
      );
      expect(await db.select().from(repos)).toMatchObject([{ id: REPO, installationId: '43' }]);
      expect(await token()).toBe('ok');
      // Installation 43 suspended: the repo stops with it.
      await inAccount((d) =>
        d.update(installations).set({ suspended: true }).where(eq(installations.id, '43')),
      );
      expect(await token()).toBe('not_found');
    });
  });
});
