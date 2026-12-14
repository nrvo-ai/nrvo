// The routing table (spec, "Message routing"): which GitHub event becomes which card, message,
// PR mirror row or lane move. Pure: it reads the payload and the lookups in RouteContext (loaded
// by apply.ts before the call) and returns actions; apply.ts writes them. A `repoId` is whatever
// the payload's `repository.id` holds: apply.ts puts the team object's repo id there.

import type { MESSAGE_KINDS } from '../schema.ts';
import type { PullSnapshot } from './api.ts';

export type MessageKind = (typeof MESSAGE_KINDS)[number];

/** A lead that is not retired; `state` says whether it is working (active) or parked. */
export type LeadRef = {
  leadId: string;
  cardId: string;
  teamId: string;
  state: 'active' | 'parked';
};

export interface RouteContext {
  /** The app's own login, e.g. 'factory[bot]' (`${appSlug}[bot]`): its comments are ignored. */
  appBotLogin: string;
  /** The (active or parked) lead whose PR is `number`. */
  leadForPr(repoId: string, number: number): LeadRef | null;
  /** The active lead an issue belongs to: linked already, by its `lead:<feature>` label or a #<pr> reference. */
  leadForIssue(repoId: string, number: number, labels: string[], body: string): LeadRef | null;
  /** The PR whose mirrored head is `sha`. */
  prForHeadSha(repoId: string, sha: string): number | null;
  /** The open PRs of the repo's active leads. */
  openLeadPrs(repoId: string): number[];
  /** The `owner/name` a PR's head branch lives in, when it was looked up (null: unknown). */
  pullHeadRepo(repoId: string, number: number): string | null;
  /** The card (not merged or closed) an issue or adopted PR already has. */
  openCard(repoId: string, on: 'issue' | 'pr', number: number): OpenCard | null;
}

export type OpenCard = { cardId: string; held: boolean };

/** Installation events need no lookups. */
export const NO_CONTEXT: RouteContext = {
  appBotLogin: '',
  leadForPr: () => null,
  leadForIssue: () => null,
  prForHeadSha: () => null,
  openLeadPrs: () => [],
  pullHeadRepo: () => null,
  openCard: () => null,
};

export type MessageSource = {
  repoFullName: string;
  number: number;
  githubId: string | null;
  url: string;
  authorLogin: string;
  authorAssociation: string;
  body: string;
};

export type Action =
  | {
      do: 'message';
      to: { lead: LeadRef } | { orchestrator: { teamId: string; cardId?: string } };
      kind: MessageKind;
      held: boolean;
      source: MessageSource;
    }
  | {
      do: 'card';
      teamId: string;
      repoId: string;
      source: 'issue' | 'pr';
      number: number;
      title: string;
      body: string;
      /** Whether the new_request message to the orchestrator waits for a person's approval. */
      held: boolean;
      mention: MessageSource;
    }
  | {
      do: 'mirrorPull';
      repoId: string;
      pull: Partial<PullSnapshot> & { number: number; ciConclusion?: string | null };
    }
  | { do: 'lane'; cardId: string; lane: 'merged' | 'blocked' | 'building'; reason?: string }
  | { do: 'lead'; leadId: string; state: 'parked' | 'active' }
  | { do: 'link'; leadId: string; repoId: string; issueNumber: number }
  /** A trusted person spoke up on a held card: the card and its held request go to the agents. */
  | { do: 'release'; cardId: string }
  | {
      do: 'installation';
      installationId: string;
      accountLogin: string;
      accountType: 'User' | 'Organization';
      repos?: { id: string; fullName: string }[];
      removed?: string[];
      deleted?: boolean;
      suspended?: boolean;
    }
  | { do: 'pullCheck'; repoId: string; number: number };

/** Kinds that report what happened to the PR rather than what someone wrote: never held. */
const NEVER_HELD: ReadonlySet<MessageKind> = new Set([
  'merged',
  'closed',
  'reopened',
  'ci_failed',
  'conflict',
]);

const TRUSTED = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);

/** Senders with write access skip the hold. */
export function isTrusted(association: string): boolean {
  return TRUSTED.has(association);
}

/** True when `markdown` says `@agent` outside code and quotes. */
export function mentionsAgent(markdown: string): boolean {
  const prose = markdown
    .replace(/^ {0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?(^ {0,3}\1[^\n]*$|(?![\s\S]))/gm, '')
    .replace(/(`+)[\s\S]*?\1/g, '')
    .split('\n')
    .filter((line) => !/^\s*>/.test(line))
    .join('\n');
  // Ends where a GitHub login could not go on (logins may contain hyphens: @agent-smith).
  return /(^|[^\w@])@agent(?![\w-])/i.test(prose);
}

/** The issue and PR numbers `#<n>` in `text` (also GitHub's `closes #<n>` form). */
export function prRefs(text: string): number[] {
  return [...text.matchAll(/(?:^|[^\w&/])#(\d+)\b/g)].map((m) => Number(m[1]));
}

// biome-ignore lint/suspicious/noExplicitAny: webhook payloads are untyped JSON
type Json = any;

const str = (v: unknown) => (v == null ? '' : String(v));

function message(
  to: Extract<Action, { do: 'message' }>['to'],
  kind: MessageKind,
  source: MessageSource,
): Action {
  return {
    do: 'message',
    to,
    kind,
    held: !NEVER_HELD.has(kind) && !isTrusted(source.authorAssociation),
    source,
  };
}

/** Written by the app itself (its own comments and issues): ignored, so it cannot loop. */
function byApp(user: Json, viaApp: Json, ctx: RouteContext): boolean {
  if (user?.login === ctx.appBotLogin) return true;
  return user?.type === 'Bot' && viaApp?.slug != null && `${viaApp.slug}[bot]` === ctx.appBotLogin;
}

function installationAction(event: string, p: Json): Action[] {
  const inst = p.installation;
  if (!inst?.id) return [];
  const base = {
    do: 'installation' as const,
    installationId: str(inst.id),
    accountLogin: str(inst.account?.login),
    accountType: inst.account?.type === 'Organization' ? 'Organization' : 'User',
  } as const;
  const repoList = (list: Json[] | undefined) =>
    (list ?? []).map((r) => ({ id: str(r.id), fullName: str(r.full_name) }));
  if (event === 'installation_repositories')
    return [
      {
        ...base,
        repos: repoList(p.repositories_added),
        removed: (p.repositories_removed ?? []).map((r: Json) => str(r.id)),
      },
    ];
  switch (p.action) {
    case 'created':
      return [{ ...base, repos: repoList(p.repositories) }];
    case 'deleted':
      return [{ ...base, deleted: true }];
    case 'suspend':
      return [{ ...base, suspended: true }];
    case 'unsuspend':
      return [{ ...base, suspended: false }];
    default:
      return [base];
  }
}

/**
 * `@agent` where a card exists already (no lead yet): the orchestrator hears it on that card. A
 * trusted person speaking up on a held card approves it.
 */
function toCard(teamId: string, card: OpenCard, mention: MessageSource): Action[] {
  const release: Action[] =
    card.held && isTrusted(mention.authorAssociation)
      ? [{ do: 'release', cardId: card.cardId }]
      : [];
  return [
    ...release,
    message({ orchestrator: { teamId, cardId: card.cardId } }, 'mention', mention),
  ];
}

/**
 * `@agent` on a PR no lead works: a card that adopts it, unless its branch lives in a fork
 * (Factory cannot push there): then the orchestrator is told, to answer that it cannot adopt.
 */
function adopt(
  teamId: string,
  repoId: string,
  pr: { number: number; title: string; body: string; headRepo: () => string | null },
  mention: MessageSource,
  ctx: RouteContext,
): Action[] {
  const card = ctx.openCard(repoId, 'pr', pr.number);
  if (card) return toCard(teamId, card, mention);
  const headRepo = pr.headRepo();
  if (headRepo && headRepo !== mention.repoFullName)
    return [
      message({ orchestrator: { teamId } }, 'new_request', {
        ...mention,
        body: `[fork] ${mention.body}`,
      }),
    ];
  return [
    {
      do: 'card',
      teamId,
      repoId,
      source: 'pr',
      number: pr.number,
      title: pr.title,
      body: pr.body,
      held: !isTrusted(mention.authorAssociation),
      mention,
    },
  ];
}

export function routeEvent(
  event: string,
  payload: Json,
  teamId: string | null,
  ctx: RouteContext,
): Action[] {
  if (event === 'installation' || event === 'installation_repositories')
    return installationAction(event, payload);
  if (!teamId) return [];
  const p = payload;
  const repoId = str(p.repository?.id);
  const repoFullName = str(p.repository?.full_name);
  if (!repoId) return [];

  switch (event) {
    case 'issue_comment': {
      if (p.action !== 'created') return [];
      const { issue, comment } = p;
      if (byApp(comment.user, comment.performed_via_github_app, ctx)) return [];
      const source: MessageSource = {
        repoFullName,
        number: issue.number,
        githubId: `comment:${str(comment.id)}`,
        url: str(comment.html_url),
        authorLogin: str(comment.user?.login),
        authorAssociation: str(comment.author_association),
        body: str(comment.body),
      };
      if (issue.pull_request) {
        const lead = ctx.leadForPr(repoId, issue.number);
        if (lead) return [message({ lead }, 'comment', source)];
        if (!mentionsAgent(source.body)) return [];
        return adopt(
          teamId,
          repoId,
          {
            number: issue.number,
            title: str(issue.title),
            body: str(issue.body),
            headRepo: () => ctx.pullHeadRepo(repoId, issue.number),
          },
          source,
          ctx,
        );
      }
      if (!mentionsAgent(source.body)) return [];
      const labels = (issue.labels ?? []).map((l: Json) => str(l.name));
      const lead = ctx.leadForIssue(repoId, issue.number, labels, str(issue.body));
      if (lead) return [message({ lead }, 'mention', source)];
      const card = ctx.openCard(repoId, 'issue', issue.number);
      if (card) return toCard(teamId, card, source);
      return [
        {
          do: 'card',
          teamId,
          repoId,
          source: 'issue',
          number: issue.number,
          title: str(issue.title),
          body: str(issue.body),
          held: !isTrusted(source.authorAssociation),
          mention: source,
        },
      ];
    }

    case 'issues': {
      const { issue } = p;
      const labels = (issue.labels ?? []).map((l: Json) => str(l.name));
      const body = str(issue.body);
      if (p.action === 'labeled') {
        const lead = ctx.leadForIssue(repoId, issue.number, [str(p.label?.name)], '');
        return lead ? [{ do: 'link', leadId: lead.leadId, repoId, issueNumber: issue.number }] : [];
      }
      if (p.action !== 'opened' && p.action !== 'edited') return [];
      if (byApp(issue.user, issue.performed_via_github_app, ctx)) return [];
      const lead = ctx.leadForIssue(repoId, issue.number, labels, body);
      const out: Action[] = lead
        ? [{ do: 'link', leadId: lead.leadId, repoId, issueNumber: issue.number }]
        : [];
      if (p.action !== 'opened' || !mentionsAgent(body)) return out;
      const source: MessageSource = {
        repoFullName,
        number: issue.number,
        githubId: `issue:${str(issue.id)}`,
        url: str(issue.html_url),
        authorLogin: str(issue.user?.login),
        authorAssociation: str(issue.author_association),
        body,
      };
      if (lead) return [...out, message({ lead }, 'mention', source)];
      return [
        {
          do: 'card',
          teamId,
          repoId,
          source: 'issue',
          number: issue.number,
          title: str(issue.title),
          body,
          held: !isTrusted(source.authorAssociation),
          mention: source,
        },
      ];
    }

    case 'pull_request_review':
    case 'pull_request_review_comment': {
      const review = event === 'pull_request_review';
      if (p.action !== (review ? 'submitted' : 'created')) return [];
      const item = review ? p.review : p.comment;
      if (byApp(item.user, item.performed_via_github_app, ctx)) return [];
      const pr = p.pull_request;
      const source: MessageSource = {
        repoFullName,
        number: pr.number,
        githubId: `${review ? 'review' : 'review_comment'}:${str(item.id)}`,
        url: str(item.html_url),
        authorLogin: str(item.user?.login),
        authorAssociation: str(item.author_association),
        body: str(item.body),
      };
      const lead = ctx.leadForPr(repoId, pr.number);
      if (lead) return [message({ lead }, review ? 'review' : 'review_comment', source)];
      if (!mentionsAgent(source.body)) return [];
      return adopt(
        teamId,
        repoId,
        {
          number: pr.number,
          title: str(pr.title),
          body: str(pr.body),
          headRepo: () => pr.head?.repo?.full_name ?? ctx.pullHeadRepo(repoId, pr.number),
        },
        source,
        ctx,
      );
    }

    case 'check_suite': {
      const suite = p.check_suite;
      if (p.action !== 'completed' || !suite) return [];
      let numbers: number[] = (suite.pull_requests ?? []).map((r: Json) => Number(r.number));
      if (numbers.length === 0) {
        const n = ctx.prForHeadSha(repoId, str(suite.head_sha));
        numbers = n == null ? [] : [n];
      }
      const out: Action[] = [];
      for (const number of numbers) {
        const lead = ctx.leadForPr(repoId, number);
        if (!lead) continue;
        out.push({
          do: 'mirrorPull',
          repoId,
          pull: { number, ciConclusion: suite.conclusion ?? null },
        });
        if (suite.conclusion !== 'failure') continue;
        out.push(
          message({ lead }, 'ci_failed', {
            repoFullName,
            number,
            githubId: `suite:${str(suite.id)}:${number}`,
            url: `${str(p.repository?.html_url)}/pull/${number}/checks`,
            authorLogin: str(suite.app?.slug),
            authorAssociation: '',
            body: `${str(suite.app?.name) || 'CI'}: failure`,
          }),
        );
      }
      return out;
    }

    case 'pull_request': {
      const pr = p.pull_request;
      const pull: Extract<Action, { do: 'mirrorPull' }>['pull'] = {
        number: pr.number,
        state: pr.state === 'open' ? 'open' : 'closed',
        draft: Boolean(pr.draft),
        merged: Boolean(pr.merged),
        // GitHub computes mergeability later (null): keep the last known value then.
        ...(pr.mergeable == null ? {} : { mergeable: Boolean(pr.mergeable) }),
        headSha: str(pr.head?.sha),
        headRepoFullName: str(pr.head?.repo?.full_name),
        headRef: str(pr.head?.ref),
        labels: (pr.labels ?? []).map((l: Json) => str(l.name)),
      };
      const out: Action[] = [{ do: 'mirrorPull', repoId, pull }];
      const lead = ctx.leadForPr(repoId, pr.number);
      if (!lead) return out;
      const lifecycle = (
        kind: MessageKind,
        to: Extract<Action, { do: 'message' }>['to'] = { lead },
      ) =>
        message(to, kind, {
          repoFullName,
          number: pr.number,
          githubId: null,
          url: str(pr.html_url),
          authorLogin: str(p.sender?.login),
          authorAssociation: '',
          body: `Pull request #${pr.number} was ${kind}.`,
        });
      switch (p.action) {
        case 'closed':
          if (pr.merged)
            return [
              ...out,
              lifecycle('merged'),
              { do: 'lane', cardId: lead.cardId, lane: 'merged' },
            ];
          return [
            ...out,
            lifecycle('closed'),
            lifecycle('closed', { orchestrator: { teamId, cardId: lead.cardId } }),
            { do: 'lane', cardId: lead.cardId, lane: 'blocked', reason: 'PR closed unmerged' },
            { do: 'lead', leadId: lead.leadId, state: 'parked' },
          ];
        case 'reopened':
          if (lead.state !== 'parked') return out;
          return [
            ...out,
            { do: 'lead', leadId: lead.leadId, state: 'active' },
            { do: 'lane', cardId: lead.cardId, lane: 'building' },
            lifecycle('reopened'),
          ];
        case 'synchronize':
          return lead.state === 'active' && pull.state === 'open'
            ? [...out, { do: 'pullCheck', repoId, number: pr.number }]
            : out;
        default:
          return out;
      }
    }

    case 'push': {
      const base = p.repository?.default_branch;
      if (!base || p.ref !== `refs/heads/${base}`) return [];
      return ctx.openLeadPrs(repoId).map((number) => ({ do: 'pullCheck', repoId, number }));
    }

    default:
      return [];
  }
}
