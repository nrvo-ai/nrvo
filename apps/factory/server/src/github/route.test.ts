// The routing table, one test per row, on trimmed real payloads. Pure: no database.

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { isAuthored } from './apply.ts';
import {
  type Action,
  isTrusted,
  type LeadRef,
  type MessageSource,
  mentionsAgent,
  prRefs,
  type RouteContext,
  routeEvent,
} from './route.ts';

const TEAM = 'team_T';
const REPO = '1001';
const FULL = 'nrvo-ai/web';
const LEAD: LeadRef = { leadId: 'lead_1', cardId: 'card_1', teamId: TEAM, state: 'active' };
const LABEL = 'lead:login';

// biome-ignore lint/suspicious/noExplicitAny: webhook payloads are untyped JSON
type Payload = any;

/** A fixture, deep-copied and changed by `edit`. */
function fx(name: string, edit: (p: Payload) => void = () => {}): Payload {
  const p = JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), 'utf8'));
  edit(p);
  return p;
}

/** One lead on PR 7 of nrvo-ai/web; issue 20 is linked to it already. */
function context(over: Partial<RouteContext> & { lead?: LeadRef } = {}): RouteContext {
  const lead = over.lead ?? LEAD;
  return {
    appBotLogin: 'factory[bot]',
    leadForPr: (repoId, n) => (repoId === REPO && n === 7 ? lead : null),
    leadForIssue: (repoId, n, labels, body) =>
      repoId === REPO &&
      lead.state === 'active' &&
      (n === 20 || labels.includes(LABEL) || prRefs(body).includes(7))
        ? lead
        : null,
    prForHeadSha: (repoId, sha) => (repoId === REPO && sha === 'aaaaaaa1111111' ? 7 : null),
    openLeadPrs: (repoId) => (repoId === REPO ? [7] : []),
    pullHeadRepo: () => null,
    openCard: () => null,
    ...over,
  };
}

const route = (event: string, payload: Payload, ctx = context(), teamId: string | null = TEAM) =>
  routeEvent(event, payload, teamId, ctx);

const src = (over: Partial<MessageSource>): MessageSource => ({
  repoFullName: FULL,
  number: 7,
  githubId: null,
  url: 'https://github.com/nrvo-ai/web/pull/7',
  authorLogin: 'bob',
  authorAssociation: '',
  body: '',
  ...over,
});

const onPr = (p: Payload) => {
  p.issue.number = 7;
  p.issue.pull_request = { url: 'https://api.github.com/repos/nrvo-ai/web/pulls/7' };
};

const kinds = (actions: Action[]) => actions.map((a) => a.do);

describe('mentionsAgent and isTrusted', () => {
  it('matches @agent as a whole word, any case', () => {
    expect(mentionsAgent('@agent fix')).toBe(true);
    expect(mentionsAgent('hey @Agent, please')).toBe(true);
    expect(mentionsAgent('@agents')).toBe(false);
    expect(mentionsAgent('me@agent.com')).toBe(false);
    expect(mentionsAgent('@@agent')).toBe(false);
    expect(mentionsAgent('@agent-x')).toBe(false);
    expect(mentionsAgent('@agent_x')).toBe(false);
    expect(mentionsAgent('thanks @agent,')).toBe(true);
    expect(mentionsAgent('over to @agent.')).toBe(true);
  });
  it('trusts owners, members and collaborators only', () => {
    for (const a of ['OWNER', 'MEMBER', 'COLLABORATOR']) expect(isTrusted(a)).toBe(true);
    for (const a of ['CONTRIBUTOR', 'FIRST_TIME_CONTRIBUTOR', 'NONE', ''])
      expect(isTrusted(a)).toBe(false);
  });
});

describe('routeEvent', () => {
  it('comment, review or review comment on a lead’s PR goes to that lead', () => {
    const comment = fx('issue_comment', (p) => {
      onPr(p);
      p.comment.body = 'looks off to me';
    });
    expect(route('issue_comment', comment)).toEqual([
      {
        do: 'message',
        to: { lead: LEAD },
        kind: 'comment',
        source: src({
          githubId: 'comment:3001',
          url: 'https://github.com/nrvo-ai/web/issues/12#issuecomment-3001',
          authorLogin: 'alice',
          authorAssociation: 'MEMBER',
          body: 'looks off to me',
        }),
      },
    ]);
    expect(route('pull_request_review', fx('pull_request_review'))).toEqual([
      {
        do: 'message',
        to: { lead: LEAD },
        kind: 'review',
        source: src({
          githubId: 'review:5001',
          url: 'https://github.com/nrvo-ai/web/pull/7#pullrequestreview-5001',
          authorAssociation: 'COLLABORATOR',
          body: 'Please rename the helper.',
        }),
      },
    ]);
    expect(route('pull_request_review_comment', fx('pull_request_review_comment'))).toEqual([
      {
        do: 'message',
        to: { lead: LEAD },
        kind: 'review_comment',
        source: src({
          githubId: 'review_comment:6001',
          url: 'https://github.com/nrvo-ai/web/pull/7#discussion_r6001',
          authorAssociation: 'COLLABORATOR',
          body: 'This line leaks the token.',
        }),
      },
    ]);
  });

  it('@agent comment, or a new issue body, on an issue linked to a lead is a mention', () => {
    const comment = fx('issue_comment', (p) => {
      p.issue.number = 20;
    });
    expect(route('issue_comment', comment)).toEqual([
      {
        do: 'message',
        to: { lead: LEAD },
        kind: 'mention',
        source: src({
          number: 20,
          githubId: 'comment:3001',
          url: 'https://github.com/nrvo-ai/web/issues/12#issuecomment-3001',
          authorLogin: 'alice',
          authorAssociation: 'MEMBER',
          body: '@agent please fix this',
        }),
      },
    ]);
    const opened = fx('issues', (p) => {
      p.issue.labels = [{ name: LABEL }];
    });
    expect(route('issues', opened)).toEqual([
      { do: 'link', leadId: 'lead_1', repoId: REPO, issueNumber: 13 },
      {
        do: 'message',
        to: { lead: LEAD },
        kind: 'mention',
        source: src({
          number: 13,
          githubId: 'issue:2002',
          url: 'https://github.com/nrvo-ai/web/issues/13',
          authorLogin: 'alice',
          authorAssociation: 'MEMBER',
          body: '@agent add a dark mode toggle to the header.',
        }),
      },
    ]);
  });

  it('@agent on an issue with no lead becomes a card', () => {
    const mention = src({
      number: 12,
      githubId: 'comment:3001',
      url: 'https://github.com/nrvo-ai/web/issues/12#issuecomment-3001',
      authorLogin: 'alice',
      authorAssociation: 'MEMBER',
      body: '@agent please fix this',
    });
    expect(route('issue_comment', fx('issue_comment'))).toEqual([
      {
        do: 'card',
        teamId: TEAM,
        repoId: REPO,
        source: 'issue',
        number: 12,
        title: 'Login button does nothing',
        body: 'Clicking it on Safari has no effect.',
        mention,
      },
    ]);
    const [card] = route('issues', fx('issues'));
    expect(card).toMatchObject({
      do: 'card',
      source: 'issue',
      number: 13,
      title: 'Add dark mode',
      mention: { githubId: 'issue:2002', number: 13 },
    });
  });

  it('@agent on an issue or PR that has a card already tells the orchestrator on that card', () => {
    const mention = (n: number) =>
      src({
        number: n,
        githubId: 'comment:3001',
        url: 'https://github.com/nrvo-ai/web/issues/12#issuecomment-3001',
        authorLogin: 'alice',
        authorAssociation: 'MEMBER',
        body: '@agent please fix this',
      });
    const open = context({
      openCard: (repoId, on, n) =>
        repoId === REPO && ((on === 'issue' && n === 12) || (on === 'pr' && n === 9))
          ? { cardId: 'card_9' }
          : null,
    });
    const toCard = (n: number) => ({
      do: 'message',
      to: { orchestrator: { teamId: TEAM, cardId: 'card_9' } },
      kind: 'mention',
      source: mention(n),
    });
    expect(route('issue_comment', fx('issue_comment'), open)).toEqual([toCard(12)]);
    const onPr9 = fx('issue_comment', (p) => {
      onPr(p);
      p.issue.number = 9;
    });
    expect(route('issue_comment', onPr9, open)).toEqual([toCard(9)]);
  });

  it('a plain comment on an issue with no lead goes nowhere', () => {
    const plain = fx('issue_comment', (p) => {
      p.comment.body = 'same here';
    });
    expect(route('issue_comment', plain)).toEqual([]);
  });

  it('a lead label or a #<pr> reference links an issue to the lead', () => {
    const labeled = fx('issues', (p) => {
      p.action = 'labeled';
      p.label = { name: LABEL };
      p.issue.labels = [{ name: LABEL }];
    });
    expect(route('issues', labeled)).toEqual([
      { do: 'link', leadId: 'lead_1', repoId: REPO, issueNumber: 13 },
    ]);
    const otherLabel = fx('issues', (p) => {
      p.action = 'labeled';
      p.label = { name: 'lead:other' };
    });
    expect(route('issues', otherLabel)).toEqual([]);
    const edited = fx('issues', (p) => {
      p.action = 'edited';
      p.issue.body = 'Blocked until #7 lands.';
    });
    expect(route('issues', edited)).toEqual([
      { do: 'link', leadId: 'lead_1', repoId: REPO, issueNumber: 13 },
    ]);
    const openedRef = fx('issues', (p) => {
      p.issue.body = 'Closes #7';
    });
    expect(route('issues', openedRef)).toEqual([
      { do: 'link', leadId: 'lead_1', repoId: REPO, issueNumber: 13 },
    ]);
  });

  it('@agent on a PR with no lead adopts it', () => {
    const comment = fx('issue_comment', (p) => {
      onPr(p);
      p.issue.number = 9;
      p.issue.title = 'Tweak footer';
      p.issue.body = 'My PR';
    });
    const ctx = context({ pullHeadRepo: () => FULL });
    expect(route('issue_comment', comment, ctx)).toEqual([
      {
        do: 'card',
        teamId: TEAM,
        repoId: REPO,
        source: 'pr',
        number: 9,
        title: 'Tweak footer',
        body: 'My PR',
        mention: src({
          number: 9,
          githubId: 'comment:3001',
          url: 'https://github.com/nrvo-ai/web/issues/12#issuecomment-3001',
          authorLogin: 'alice',
          authorAssociation: 'MEMBER',
          body: '@agent please fix this',
        }),
      },
    ]);
    const review = fx('pull_request_review', (p) => {
      p.pull_request.number = 9;
      p.review.body = '@agent address these';
    });
    expect(route('pull_request_review', review)).toMatchObject([
      { do: 'card', source: 'pr', number: 9, mention: { githubId: 'review:5001' } },
    ]);
  });

  it('a fork PR is not adopted', () => {
    const comment = fx('issue_comment', (p) => {
      onPr(p);
      p.issue.number = 9;
    });
    const ctx = context({ pullHeadRepo: () => 'mallory/web' });
    expect(route('issue_comment', comment, ctx)).toEqual([
      {
        do: 'message',
        to: { orchestrator: { teamId: TEAM } },
        kind: 'new_request',
        source: src({
          number: 9,
          githubId: 'comment:3001',
          url: 'https://github.com/nrvo-ai/web/issues/12#issuecomment-3001',
          authorLogin: 'alice',
          authorAssociation: 'MEMBER',
          body: '[fork] @agent please fix this',
        }),
      },
    ]);
    const review = fx('pull_request_review', (p) => {
      p.pull_request.number = 9;
      p.pull_request.head.repo.full_name = 'mallory/web';
      p.review.body = '@agent address these';
    });
    expect(route('pull_request_review', review)).toMatchObject([
      { do: 'message', kind: 'new_request', source: { body: '[fork] @agent address these' } },
    ]);
  });

  it('CI finished red on a lead’s PR tells the lead', () => {
    const ci = {
      do: 'message',
      to: { lead: LEAD },
      kind: 'ci_failed',
      source: src({
        githubId: 'suite:7001:7',
        url: 'https://github.com/nrvo-ai/web/pull/7/checks',
        authorLogin: 'github-actions',
        body: 'GitHub Actions: failure',
      }),
    };
    const mirror = { do: 'mirrorPull', repoId: REPO, pull: { number: 7, ciConclusion: 'failure' } };
    expect(route('check_suite', fx('check_suite'))).toEqual([mirror, ci]);
    // GitHub leaves pull_requests empty at times: the head sha finds the PR.
    const bySha = fx('check_suite', (p) => {
      p.check_suite.pull_requests = [];
    });
    expect(route('check_suite', bySha)).toEqual([mirror, ci]);
    const green = fx('check_suite', (p) => {
      p.check_suite.conclusion = 'success';
    });
    expect(route('check_suite', green)).toEqual([
      { do: 'mirrorPull', repoId: REPO, pull: { number: 7, ciConclusion: 'success' } },
    ]);
  });

  const mirrored = (over: Record<string, unknown> = {}) => ({
    do: 'mirrorPull',
    repoId: REPO,
    pull: {
      number: 7,
      state: 'closed',
      draft: true,
      merged: true,
      headSha: 'aaaaaaa1111111',
      headRepoFullName: FULL,
      headRef: 'lead/login',
      labels: [LABEL],
      ...over,
    },
  });
  const lifecycle = (kind: string, to: unknown = { lead: LEAD }) => ({
    do: 'message',
    to,
    kind,
    source: src({ githubId: null, authorLogin: 'bob', body: `Pull request #7 was ${kind}.` }),
  });

  it('merged PR tells the lead and moves the card to merged', () => {
    expect(route('pull_request', fx('pull_request'))).toEqual([
      mirrored(),
      lifecycle('merged'),
      { do: 'lane', cardId: 'card_1', lane: 'merged' },
    ]);
  });

  it('PR closed unmerged tells the lead and the orchestrator, blocks the card, parks the lead', () => {
    const closed = fx('pull_request', (p) => {
      p.pull_request.merged = false;
    });
    expect(route('pull_request', closed)).toEqual([
      mirrored({ merged: false }),
      lifecycle('closed'),
      lifecycle('closed', { orchestrator: { teamId: TEAM, cardId: 'card_1' } }),
      { do: 'lane', cardId: 'card_1', lane: 'blocked', reason: 'PR closed unmerged' },
      { do: 'lead', leadId: 'lead_1', state: 'parked' },
    ]);
  });

  it('PR reopened on a parked lead reactivates the lead and the card', () => {
    const reopened = fx('pull_request', (p) => {
      p.action = 'reopened';
      p.pull_request.state = 'open';
      p.pull_request.merged = false;
    });
    const parked = context({ lead: { ...LEAD, state: 'parked' } });
    expect(route('pull_request', reopened, parked)).toEqual([
      mirrored({ state: 'open', merged: false }),
      { do: 'lead', leadId: 'lead_1', state: 'active' },
      { do: 'lane', cardId: 'card_1', lane: 'building' },
      lifecycle('reopened', { lead: { ...LEAD, state: 'parked' } }),
    ]);
    // An active lead's PR reopening changes nothing but the mirror.
    expect(kinds(route('pull_request', reopened))).toEqual(['mirrorPull']);
  });

  it('a push to the PR or its base checks the lead’s PR again', () => {
    const sync = fx('pull_request', (p) => {
      p.action = 'synchronize';
      p.pull_request.state = 'open';
      p.pull_request.merged = false;
      p.pull_request.mergeable = false;
    });
    expect(route('pull_request', sync)).toEqual([
      mirrored({ state: 'open', merged: false, mergeable: false }),
      { do: 'pullCheck', repoId: REPO, number: 7 },
    ]);
    const push = {
      ref: 'refs/heads/main',
      after: 'ccccccc3333333',
      repository: fx('pull_request').repository,
      installation: { id: 42 },
      sender: { login: 'alice', type: 'User' },
    };
    expect(route('push', push)).toEqual([{ do: 'pullCheck', repoId: REPO, number: 7 }]);
    expect(route('push', { ...push, ref: 'refs/heads/feature' })).toEqual([]);
  });

  it('every pull_request event mirrors the PR', () => {
    const opened = fx('pull_request', (p) => {
      p.action = 'opened';
      p.number = 30;
      p.pull_request.number = 30;
      p.pull_request.state = 'open';
      p.pull_request.merged = false;
    });
    expect(route('pull_request', opened)).toEqual([
      mirrored({ number: 30, state: 'open', merged: false }),
    ]);
  });

  it('ignores the app’s own comments', () => {
    const own = fx('issue_comment', (p) => {
      p.comment.user = { login: 'factory[bot]', type: 'Bot' };
      p.comment.body = '@agent I opened #7 for this';
    });
    expect(route('issue_comment', own)).toEqual([]);
    const onLeadPr = fx('issue_comment', (p) => {
      onPr(p);
      p.comment.user = { login: 'factory[bot]', type: 'Bot' };
    });
    expect(route('issue_comment', onLeadPr)).toEqual([]);
    const ownIssue = fx('issues', (p) => {
      p.issue.user = { login: 'factory[bot]', type: 'Bot' };
    });
    expect(route('issues', ownIssue)).toEqual([]);
  });

  it('ignores @agent in quotes and code', () => {
    for (const body of ['> @agent do it', '`@agent`', '```\n@agent\n```']) {
      const comment = fx('issue_comment', (p) => {
        p.comment.body = body;
      });
      expect(route('issue_comment', comment)).toEqual([]);
      const linked = fx('issue_comment', (p) => {
        p.issue.number = 20;
        p.comment.body = body;
      });
      expect(route('issue_comment', linked)).toEqual([]);
      const opened = fx('issues', (p) => {
        p.issue.body = body;
      });
      expect(route('issues', opened)).toEqual([]);
    }
  });

  it('an unclaimed installation routes nothing but installation events', () => {
    expect(route('issue_comment', fx('issue_comment'), context(), null)).toEqual([]);
    expect(route('pull_request', fx('pull_request'), context(), null)).toEqual([]);
    expect(route('installation', fx('installation'), context(), null)).toEqual([
      {
        do: 'installation',
        installationId: '42',
        accountLogin: 'nrvo-ai',
        accountType: 'Organization',
        repos: [{ id: '1001', fullName: 'nrvo-ai/web' }],
      },
    ]);
    expect(
      route('installation_repositories', fx('installation_repositories'), context(), null),
    ).toEqual([
      {
        do: 'installation',
        installationId: '42',
        accountLogin: 'nrvo-ai',
        accountType: 'Organization',
        repos: [{ id: '1002', fullName: 'nrvo-ai/api' }],
        removed: [],
      },
    ]);
    const deleted = fx('installation', (p) => {
      p.action = 'deleted';
    });
    expect(route('installation', deleted, context(), null)).toMatchObject([
      { do: 'installation', installationId: '42', deleted: true },
    ]);
  });
});

describe('every route that carries someone’s text is gated on its author', () => {
  /** Events whose message, card or link comes from GitHub itself or needs triage rights. */
  const LIFECYCLE = new Set(['pull_request', 'check_suite', 'issues.labeled']);
  const ACTIONS: Record<string, string[]> = {
    issues: ['opened', 'edited', 'labeled', 'unlabeled', 'closed', 'reopened', 'deleted'],
    issue_comment: ['created', 'edited', 'deleted'],
    pull_request_review: ['submitted', 'edited', 'dismissed'],
    pull_request_review_comment: ['created', 'edited', 'deleted'],
    pull_request: ['opened', 'edited', 'closed', 'reopened', 'synchronize', 'labeled'],
    check_suite: ['completed', 'requested', 'rerequested'],
  };
  // Shapes that reach every branch: on the lead's PR or not, an @agent body naming the lead.
  const SHAPES: Record<string, ((p: Payload) => void)[]> = {
    issues: [
      () => {},
      (p) => {
        p.issue.labels = [{ name: LABEL }];
        p.label = { name: LABEL };
      },
      (p) => {
        p.issue.number = 20;
      },
    ],
    issue_comment: [() => {}, onPr, (p) => (p.issue.number = 20)],
    pull_request_review: [
      () => {},
      (p) => {
        p.pull_request.number = 9;
        p.review.body = '@agent take this';
      },
    ],
    pull_request_review_comment: [
      () => {},
      (p) => {
        p.pull_request.number = 9;
        p.comment.body = '@agent take this';
      },
    ],
    pull_request: [
      () => {},
      (p) => {
        p.pull_request.merged = false;
      },
    ],
    check_suite: [() => {}],
  };
  const parked = context({ lead: { ...LEAD, state: 'parked' } });

  for (const [event, actions] of Object.entries(ACTIONS))
    for (const action of actions)
      it(`${event}.${action}`, () => {
        for (const shape of SHAPES[event]!)
          for (const ctx of [context(), parked]) {
            const p = fx(event, shape);
            p.action = action;
            const carries = route(event, p, ctx).some((a) =>
              ['message', 'card', 'link'].includes(a.do),
            );
            if (!carries) continue;
            expect(
              isAuthored(event, action) ||
                LIFECYCLE.has(event) ||
                LIFECYCLE.has(`${event}.${action}`),
              `${event}.${action} routes text but is neither authored nor lifecycle`,
            ).toBe(true);
          }
      });

  it('the guard can fail: issues.edited links, so it must stay authored', () => {
    const p = fx('issues', (x) => {
      x.action = 'edited';
      x.issue.labels = [{ name: LABEL }];
    });
    expect(kinds(route('issues', p))).toContain('link');
    expect(isAuthored('issues', 'edited')).toBe(true);
  });
});
