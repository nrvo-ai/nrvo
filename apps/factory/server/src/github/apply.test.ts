// Routing applied to the database: cards, messages, lanes, the PR mirror and pr_check.

import { readFileSync } from 'node:fs';
import { changes, type JobRow, jobs, newId, scopeTopic, subscribe } from '@nrvo/kernel';
import { and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import '../app.ts'; // configures the host (sign-up hooks)
import '../ops/index.ts';
import { db, sqlClient } from '../db.ts';
import { env } from '../env.ts';
import { cards, installations, issueLinks, leads, messages, pulls, repos } from '../schema.ts';
import { call, resetDb, signUp } from '../test/helpers.ts';
import { useGitHub } from './api.ts';
import { runGitHubEvent, runPrCheck } from './apply.ts';
import { type FakeGitHub, fakeGitHub } from './fake.ts';

// biome-ignore lint/suspicious/noExplicitAny: webhook payloads are untyped JSON
type Payload = any;

function fx(name: string, edit: (p: Payload) => void = () => {}): Payload {
  const p = JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), 'utf8'));
  edit(p);
  return p;
}

let seq = 0;
const job = (kind: JobRow['kind'], payload: unknown) =>
  ({ id: `job_${++seq}`, kind, payload }) as unknown as JobRow;
const event = (name: string, body: Payload, deliveryId = `d${++seq}`) =>
  runGitHubEvent(job('github_event', { event: name, deliveryId, body }));

let gh: FakeGitHub;
let teamId: string;
let userId: string;
const REPO = '1001';

/** Installation 42 claimed by team T with nrvo-ai/web; a lead on PR 7 when `withLead`. */
async function setup(withLead = true) {
  await resetDb();
  const actor = await signUp('t@example.com');
  userId = actor.user.id;
  const [team] = await call(actor, 'teams.list', {});
  teamId = team.id;
  await db
    .insert(installations)
    .values({ id: '42', teamId, accountLogin: 'nrvo-ai', accountType: 'Organization' });
  await db.insert(repos).values({ id: REPO, installationId: '42', fullName: 'nrvo-ai/web' });
  if (!withLead) return null;
  const cardId = newId('card');
  const leadId = newId('lead');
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
    keyHash: newId('k'),
    host: 'box',
    tmuxSession: 'login',
  });
  return { cardId, leadId };
}

beforeAll(() => {
  env.github.appSlug = 'factory';
});
beforeEach(() => {
  gh = fakeGitHub();
  useGitHub(gh);
});
afterAll(async () => {
  await sqlClient.end();
});

describe('applying routed events', () => {
  it('routing the same event twice creates one message', async () => {
    const lead = (await setup())!;
    const comment = fx('issue_comment', (p) => {
      p.issue.number = 7;
      p.issue.pull_request = { url: 'x' };
    });
    const heard: unknown[] = [];
    const stop = subscribe(scopeTopic('lead', lead.leadId), (m) => heard.push(m));
    await event('issue_comment', comment);
    await event('issue_comment', comment);
    stop();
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
    const stop = subscribe(scopeTopic('orchestrator', teamId), (m) => heard.push(m));
    await event('issues', fx('issues'));
    await event('issues', fx('issues'));
    stop();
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
    const stop = subscribe(scopeTopic('team', teamId), (m) => heard.push(m));
    const result = await event(
      'issues',
      fx('issues', (p) => {
        p.issue.author_association = 'NONE';
      }),
    );
    stop();
    expect(result).toBe('skipped: author alice not trusted');
    expect(await db.select().from(cards)).toEqual([]);
    expect(await db.select().from(messages)).toEqual([]);
    expect(await db.select().from(changes)).toEqual([]);
    expect(heard).toEqual([]);
  });

  it('a skipped outsider’s delivery keeps no text in its job row', async () => {
    await setup(false);
    const id = newId('job');
    const body = fx('issues', (p) => {
      p.issue.author_association = 'NONE';
    });
    const [row] = await db
      .insert(jobs)
      .values({
        id,
        kind: 'github_event',
        showId: null,
        payload: { event: 'issues', deliveryId: 'd-out', body },
        actorId: null,
      })
      .returning();
    expect(await runGitHubEvent(row!)).toBe('skipped: author alice not trusted');
    const [after] = await db.select().from(jobs).where(eq(jobs.id, id));
    expect(after!.payload).toEqual({ event: 'issues', deliveryId: 'd-out' });
    expect(JSON.stringify(after)).not.toContain(body.issue.body);
    expect(JSON.stringify(after)).not.toContain(body.issue.title);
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
    for (const name of ['pull_request_review', 'pull_request_review_comment']) {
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
    expect(all).toMatchObject([
      { lane: 'requested', held: false, title: 'Login button does nothing' },
    ]);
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

  it('a private org member reported as CONTRIBUTOR is checked with GitHub and not held', async () => {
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

  it('a comment by a private org member on a lead PR reaches the lead unheld', async () => {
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
    const trusted = await db.select().from(cards);
    expect(
      await event(
        'issues',
        fx('issues', (p) => {
          p.issue.id = 2003;
          p.issue.number = 14;
          p.issue.author_association = 'NONE';
          p.issue.user = { login: 'some-bot[bot]', id: 9, type: 'Bot' };
        }),
      ),
    ).toBe('skipped: author some-bot[bot] not trusted');
    await db.update(installations).set({ accountType: 'User' }).where(eq(installations.id, '42'));
    expect(
      await event(
        'issues',
        fx('issues', (p) => {
          p.issue.id = 2004;
          p.issue.number = 15;
          p.issue.author_association = 'NONE';
        }),
      ),
    ).toBe('skipped: author alice not trusted');
    expect(gh.calls.filter((c) => c.method === 'isOrgMember')).toEqual([]);
    // The member's issue made its card; the two untrusted ones stored nothing.
    expect(await db.select().from(cards)).toEqual(trusted);
    expect(trusted).toHaveLength(1);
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
    await event(
      'pull_request',
      fx('pull_request', (p) => {
        p.action = 'synchronize';
        p.pull_request.state = 'open';
        p.pull_request.merged = false;
      }),
    );
    const queued = await db.select().from(jobs).where(eq(jobs.kind, 'pr_check'));
    expect(queued.map((j) => j.payload)).toEqual([{ repoId: REPO, number: 7 }]);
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
    const check = () => runPrCheck(job('pr_check', { repoId: REPO, number: 7 }));
    await check();
    await check();
    const sent = await db.select().from(messages);
    expect(sent).toMatchObject([{ kind: 'conflict', leadId: lead.leadId, state: 'pending' }]);
    const [pull] = await db
      .select()
      .from(pulls)
      .where(and(eq(pulls.repoId, REPO), eq(pulls.number, 7)));
    expect(pull!.mergeable).toBe(false);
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
    const check = () => runPrCheck(job('pr_check', { repoId: REPO, number: 7 }));
    await Promise.all([check(), check(), check()]);
    expect(await db.select().from(messages)).toMatchObject([{ kind: 'conflict' }]);
  });

  it('an unclaimed installation is skipped, but its installation events are kept', async () => {
    await resetDb();
    expect(await event('installation', fx('installation'))).toMatch(/installation/i);
    expect(await db.select().from(installations)).toMatchObject([
      { id: '42', teamId: null, accountLogin: 'nrvo-ai', accountType: 'Organization' },
    ]);
    expect(await db.select().from(repos)).toMatchObject([
      { id: REPO, installationId: '42', fullName: 'nrvo-ai/web' },
    ]);
    expect(await event('issues', fx('issues'))).toBe('skipped: unclaimed installation');
    expect(await db.select().from(cards)).toHaveLength(0);
    await event('installation_repositories', fx('installation_repositories'));
    expect((await db.select().from(repos)).map((r) => r.fullName).sort()).toEqual([
      'nrvo-ai/api',
      'nrvo-ai/web',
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
    const cardId = newId('card');
    const leadId = newId('lead');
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
      keyHash: newId('k'),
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
    env.github.appSlug = 'factory-dev';
    try {
      await event(
        'issue_comment',
        fx('issue_comment', (p) => {
          p.issue.number = 7;
          p.issue.pull_request = { url: 'x' };
          p.comment.user = { login: 'factory-dev[bot]', type: 'Bot' };
        }),
      );
      expect(await db.select().from(messages)).toEqual([]);
    } finally {
      env.github.appSlug = 'factory';
    }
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
    expect(await db.select().from(repos)).toMatchObject([
      { id: '1009', installationId: '42', fullName: 'nrvo-ai/web' },
    ]);
    expect(await db.select().from(cards)).toMatchObject([{ repoId: '1009' }]);
  });

  it("another team's stale row of the same name is renamed, never deleted", async () => {
    await setup(false);
    const other = await signUp('other-team@example.com');
    const [otherTeam] = await call(other, 'teams.list', {});
    await db.delete(repos);
    await db
      .insert(installations)
      .values({ id: '43', teamId: otherTeam.id, accountLogin: 'old', accountType: 'User' });
    await db.insert(repos).values([
      { id: '999', installationId: '43', fullName: 'nrvo-ai/web' },
      { id: '998', installationId: '43', fullName: 'nrvo-ai/api' },
    ]);
    // By an event on the repo.
    await event('issues', fx('issues'));
    // By the installation adding a repo.
    await event('installation_repositories', fx('installation_repositories'));
    const rows = await db.select().from(repos).orderBy(repos.id);
    expect(rows.map((r) => [r.id, r.installationId, r.fullName])).toEqual([
      ['1001', '42', 'nrvo-ai/web'],
      ['1002', '42', 'nrvo-ai/api'],
      ['998', '43', 'nrvo-ai/api#998'],
      ['999', '43', 'nrvo-ai/web#999'],
    ]);
  });
});
