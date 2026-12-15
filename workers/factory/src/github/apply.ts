// The routing table's writes, in a team object: the internal ops github.event (one webhook
// delivery, routed and written) and github.prCheck (a lead's PR read again). GitHubEventFlow and
// PrCheckFlow run them through TeamObject as the system (systemActor, recorded with no actor):
// `prepare` makes the slow calls (the account object, GitHub), `run` decides with route.ts and
// writes in the op's one transaction, so the kernel records every change and publishes after
// commit.

import {
  AppError,
  type Ctx,
  type Db,
  defineOp,
  newScopedId,
  type ObjectRef,
  scopeTopic,
  snapshot,
  unavailable,
} from '@nrvo/kernel';
import { and, eq, inArray, ne, notInArray, or, sql } from 'drizzle-orm';
import { type Env, settings } from '../env.ts';
import { currentObject } from '../objects/current.ts';
import { accountObject } from '../objects/stubs.ts';
import { appliedDeliveries, cards, issueLinks, leads, messages, pulls, repos } from '../schema.ts';
import { repoOfTeam, teamRef } from '../scopes.ts';
import { github, type PullSnapshot } from './api.ts';
import { upsertRepos } from './repos.ts';
import {
  type Action,
  isTrusted,
  type LeadRef,
  type MessageKind,
  type MessageSource,
  mentionsAgent,
  NO_CONTEXT,
  prRefs,
  type RouteContext,
  routeEvent,
} from './route.ts';

// biome-ignore lint/suspicious/noExplicitAny: webhook payloads are untyped JSON
type Json = any;

/**
 * A failure retrying cannot fix (the delivery is gone or malformed, the PR names nothing). It
 * crosses RPC as `bad_request`; the Workflows turn that into a NonRetryableError.
 */
export class PermanentError extends AppError {
  constructor(message: string) {
    super('bad_request', message);
    this.name = 'PermanentError';
  }
}

/** A pull's id for PrCheckFlow: `<repo id>#<number>` (repo ids never hold `#`). */
export const pullIdOf = (repoId: string, number: number) => `${repoId}#${number}`;

/** The repo id and number of a pull id; null when it is not one. */
export function parsePullId(pullId: string): { repoId: string; number: number } | null {
  const at = pullId.lastIndexOf('#');
  const number = Number(pullId.slice(at + 1));
  if (at < 1 || !Number.isInteger(number) || number < 1) return null;
  return { repoId: pullId.slice(0, at), number };
}

/** One apply: the op's ctx, the team's object, and what the Workflow must do next. */
interface Writer {
  ctx: Ctx;
  team: ObjectRef;
  /** The webhook delivery being applied: keys the messages GitHub gives no id of their own. */
  deliveryId: string | null;
  /** Pull ids (pullIdOf) to check again after a delay. */
  pullChecks: string[];
  /** The installation event's change to the account's row, for the team's change log. */
  installation: { before: Record<string, unknown> | null; after: Record<string, unknown> } | null;
}

const invalidate = (w: Writer, topic: ReturnType<typeof scopeTopic>, entity: string, id: string) =>
  w.ctx.publish(topic, { type: 'invalidate', entity, id });

/** Stores one message (once per kind and GitHub id); returns its id, or null when it existed. */
async function insertMessage(
  w: Writer,
  m: {
    teamId: string;
    target: 'lead' | 'orchestrator';
    leadId: string | null;
    cardId: string | null;
    kind: MessageKind;
    source: MessageSource;
  },
): Promise<string | null> {
  const [row] = await w.ctx.db
    .insert(messages)
    .values({
      id: newScopedId('msg', w.team),
      teamId: m.teamId,
      target: m.target,
      leadId: m.leadId,
      cardId: m.cardId,
      kind: m.kind,
      state: 'pending',
      ...m.source,
    })
    .onConflictDoNothing()
    .returning();
  if (!row) return null;
  const from = row.authorLogin ? ` from ${row.authorLogin}` : '';
  await w.ctx.record({
    entity: 'message',
    entityId: row.id,
    kind: 'create',
    summary: `${row.kind} on ${row.repoFullName}#${row.number}${from}`,
    showId: null,
    teamId: row.teamId,
    after: snapshot(row),
  });
  invalidate(w, scopeTopic('team', row.teamId), 'message', row.id);
  invalidate(
    w,
    m.leadId ? scopeTopic('lead', m.leadId) : scopeTopic('orchestrator', m.teamId),
    'message',
    row.id,
  );
  return row.id;
}

async function moveCard(w: Writer, a: Extract<Action, { do: 'lane' }>): Promise<void> {
  const db = w.ctx.db;
  const [before] = await db.select().from(cards).where(eq(cards.id, a.cardId));
  if (!before || before.lane === a.lane) return;
  const [after] = await db
    .update(cards)
    .set(
      a.lane === 'blocked'
        ? {
            lane: 'blocked',
            prevLane: before.lane,
            blockedReason: a.reason ?? null,
            updatedAt: new Date(),
          }
        : { lane: a.lane, prevLane: null, blockedReason: null, updatedAt: new Date() },
    )
    .where(eq(cards.id, a.cardId))
    .returning();
  await w.ctx.record({
    entity: 'card',
    entityId: after!.id,
    kind: 'update',
    summary: `Moved card ${after!.title} to ${a.lane}${a.reason ? ` (${a.reason})` : ''}`,
    showId: null,
    teamId: after!.teamId,
    before: snapshot(before),
    after: snapshot(after),
  });
  invalidate(w, scopeTopic('team', after!.teamId), 'card', after!.id);
}

async function newCard(w: Writer, a: Extract<Action, { do: 'card' }>): Promise<void> {
  const db = w.ctx.db;
  // The same @agent seen again (a redelivery): its request exists, and so does its card.
  if (a.mention.githubId) {
    const [seen] = await db
      .select({ id: messages.id })
      .from(messages)
      .where(and(eq(messages.kind, 'new_request'), eq(messages.githubId, a.mention.githubId)));
    if (seen) return;
  }
  const [card] = await db
    .insert(cards)
    .values({
      id: newScopedId('card', w.team),
      teamId: a.teamId,
      repoId: a.repoId,
      title: a.title.trim() || `${a.mention.repoFullName}#${a.number}`,
      body: a.body,
      source: a.source,
      sourceNumber: a.number,
      issueNumber: a.source === 'issue' ? a.number : null,
      lane: 'requested',
      held: false,
    })
    .returning();
  await w.ctx.record({
    entity: 'card',
    entityId: card!.id,
    kind: 'create',
    summary: `New card ${card!.title} from ${a.mention.repoFullName}#${a.number}`,
    showId: null,
    teamId: card!.teamId,
    after: snapshot(card),
  });
  invalidate(w, scopeTopic('team', card!.teamId), 'card', card!.id);
  const sent = await insertMessage(w, {
    teamId: a.teamId,
    target: 'orchestrator',
    leadId: null,
    cardId: card!.id,
    kind: 'new_request',
    source: a.mention,
  });
  // The same request stored meanwhile: roll back this card; the retry skips it.
  if (!sent) throw new Error('The same request was routed twice at once; retrying.');
}

async function mirrorPull(w: Writer, a: Extract<Action, { do: 'mirrorPull' }>): Promise<void> {
  const db = w.ctx.db;
  const { pull } = a;
  const set = {
    ...(pull.state === undefined ? {} : { state: pull.state }),
    ...(pull.draft === undefined ? {} : { draft: pull.draft }),
    ...(pull.merged === undefined ? {} : { merged: pull.merged }),
    ...(pull.mergeable === undefined ? {} : { mergeable: pull.mergeable }),
    ...(pull.headSha === undefined ? {} : { headSha: pull.headSha }),
    ...(pull.labels === undefined ? {} : { labels: pull.labels }),
    ...(pull.ciConclusion === undefined ? {} : { ciConclusion: pull.ciConclusion }),
    updatedAt: new Date(),
  };
  if (set.state !== undefined && set.headSha !== undefined) {
    // A new head has not been checked yet.
    const fresh =
      pull.ciConclusion === undefined
        ? {
            ciConclusion: sql`case when ${pulls.headSha} = ${set.headSha} then ${pulls.ciConclusion} end`,
          }
        : {};
    await db
      .insert(pulls)
      .values({
        repoId: a.repoId,
        number: pull.number,
        ...set,
        state: set.state,
        headSha: set.headSha,
      })
      .onConflictDoUpdate({ target: [pulls.repoId, pulls.number], set: { ...set, ...fresh } });
  } else {
    await db
      .update(pulls)
      .set(set)
      .where(and(eq(pulls.repoId, a.repoId), eq(pulls.number, pull.number)));
  }
  const [lead] = await db
    .select({ cardId: cards.id, teamId: cards.teamId })
    .from(leads)
    .innerJoin(cards, eq(cards.id, leads.cardId))
    .where(
      and(eq(cards.repoId, a.repoId), eq(leads.prNumber, pull.number), ne(leads.state, 'retired')),
    );
  if (lead) invalidate(w, scopeTopic('team', lead.teamId), 'card', lead.cardId);
}

async function setLead(w: Writer, a: Extract<Action, { do: 'lead' }>): Promise<void> {
  const db = w.ctx.db;
  const [before] = await db.select().from(leads).where(eq(leads.id, a.leadId));
  if (!before || before.state === a.state || before.state === 'retired') return;
  const [after] = await db
    .update(leads)
    .set({ state: a.state })
    .where(eq(leads.id, a.leadId))
    .returning();
  await w.ctx.record({
    entity: 'lead',
    entityId: after!.id,
    kind: 'update',
    summary: `Lead ${after!.feature} ${a.state === 'parked' ? 'parked' : 'active again'}`,
    showId: null,
    teamId: after!.teamId,
    before: snapshot(before),
    after: snapshot(after),
  });
  invalidate(w, scopeTopic('team', after!.teamId), 'card', after!.cardId);
}

async function link(w: Writer, a: Extract<Action, { do: 'link' }>): Promise<void> {
  const db = w.ctx.db;
  const inserted = await db
    .insert(issueLinks)
    .values({ leadId: a.leadId, repoId: a.repoId, issueNumber: a.issueNumber })
    .onConflictDoNothing()
    .returning();
  if (!inserted.length) return;
  const [lead] = await db
    .select({ cardId: leads.cardId, teamId: leads.teamId })
    .from(leads)
    .where(eq(leads.id, a.leadId));
  if (lead) invalidate(w, scopeTopic('team', lead.teamId), 'card', lead.cardId);
}

/**
 * An installation event, the team's half (the account object updated the installation's row):
 * its added repos come in; a removed repo goes, unless cards keep its history, and then it is
 * detached (no installation), so nothing granted on it works any more (repoIsLive).
 */
async function installation(w: Writer, a: Extract<Action, { do: 'installation' }>): Promise<void> {
  const db = w.ctx.db;
  await upsertRepos(db, w.team, a.installationId, a.repos ?? []);
  if (a.removed?.length) {
    const gone = await db
      .select({ id: repos.id })
      .from(repos)
      .where(and(inArray(repos.githubId, a.removed), eq(repos.installationId, a.installationId)));
    for (const r of gone) {
      const [kept] = await db
        .select({ id: cards.id })
        .from(cards)
        .where(eq(cards.repoId, r.id))
        .limit(1);
      if (kept) await db.update(repos).set({ installationId: '' }).where(eq(repos.id, r.id));
      else await db.delete(repos).where(eq(repos.id, r.id));
    }
  }
  const change = w.installation;
  if (!change) return;
  const what = a.deleted
    ? 'uninstalled'
    : a.suspended === true
      ? 'suspended'
      : a.suspended === false
        ? 'unsuspended'
        : 'updated';
  await w.ctx.record({
    entity: 'installation',
    entityId: a.installationId,
    kind: 'update',
    summary: `GitHub App ${what} on ${a.accountLogin}`,
    showId: null,
    teamId: w.team.id,
    before: change.before,
    after: change.after,
  });
  invalidate(w, scopeTopic('team', w.team.id), 'installation', a.installationId);
}

async function applyAll(w: Writer, actions: Action[]): Promise<void> {
  for (const a of actions) {
    switch (a.do) {
      case 'message': {
        const lead = 'lead' in a.to ? a.to.lead : null;
        const orchestrator = 'orchestrator' in a.to ? a.to.orchestrator : null;
        const target = lead ? 'lead' : 'orchestrator';
        // Events without an id of their own (merged, closed, ...) are keyed by their delivery, so
        // a delivery applied again sends nothing twice.
        const githubId =
          a.source.githubId ??
          (w.deliveryId ? `delivery:${w.deliveryId}:${a.kind}:${target}` : null);
        await insertMessage(w, {
          teamId: lead?.teamId ?? orchestrator!.teamId,
          target,
          leadId: lead?.leadId ?? null,
          cardId: lead?.cardId ?? orchestrator?.cardId ?? null,
          kind: a.kind,
          source: { ...a.source, githubId },
        });
        break;
      }
      case 'card':
        await newCard(w, a);
        break;
      case 'mirrorPull':
        await mirrorPull(w, a);
        break;
      case 'lane':
        await moveCard(w, a);
        break;
      case 'lead':
        await setLead(w, a);
        break;
      case 'link':
        await link(w, a);
        break;
      case 'installation':
        await installation(w, a);
        break;
      case 'pullCheck': {
        const id = pullIdOf(a.repoId, a.number);
        if (!w.pullChecks.includes(id)) w.pullChecks.push(id);
        break;
      }
    }
  }
}

/** The app's own login; empty (matches no one) when no slug is set, and then GitHub is not set up. */
const appBotLogin = (env: Env) => {
  const slug = settings(env).github.appSlug;
  return slug ? `${slug}[bot]` : '';
};

/** The repo an event names, as the team object knows it (id '' when it does not yet). */
type RepoRef = { id: string; fullName: string };

/**
 * The lookups route.ts makes, loaded for one event on one repo of the team. `headRepo` is the PR
 * head's repository when `prepare` asked GitHub for it (needsHeadRepo).
 */
async function loadContext(
  db: Db,
  env: Env,
  teamId: string,
  repo: RepoRef,
  event: string,
  body: Json,
  headRepo: { number: number; fullName: string } | null,
): Promise<RouteContext> {
  const rows = await db
    .select({
      leadId: leads.id,
      cardId: leads.cardId,
      teamId: leads.teamId,
      state: leads.state,
      label: leads.label,
      prNumber: leads.prNumber,
    })
    .from(leads)
    .innerJoin(cards, eq(cards.id, leads.cardId))
    .where(and(eq(leads.teamId, teamId), eq(cards.repoId, repo.id), ne(leads.state, 'retired')));
  const ref = (r: (typeof rows)[number]): LeadRef => ({
    leadId: r.leadId,
    cardId: r.cardId,
    teamId: r.teamId,
    state: r.state === 'parked' ? 'parked' : 'active',
  });
  const active = rows.filter((r) => r.state === 'active');
  const byPr = new Map<number, LeadRef>();
  // An active lead wins over a parked one on the same PR.
  for (const r of [...rows.filter((r) => r.state !== 'active'), ...active])
    if (r.prNumber != null) byPr.set(r.prNumber, ref(r));
  const links = await db
    .select({ leadId: issueLinks.leadId, issueNumber: issueLinks.issueNumber })
    .from(issueLinks)
    .where(eq(issueLinks.repoId, repo.id));

  let headShaPr: { sha: string; number: number } | null = null;
  if (event === 'check_suite' && body.check_suite?.head_sha) {
    const sha = String(body.check_suite.head_sha);
    const [p] = await db
      .select({ number: pulls.number })
      .from(pulls)
      .where(and(eq(pulls.repoId, repo.id), eq(pulls.headSha, sha)));
    if (p) headShaPr = { sha, number: p.number };
  }

  // The cards (not merged or closed) the event's issue or PR already has.
  const n = Number(body.issue?.number ?? body.pull_request?.number);
  const open = Number.isInteger(n)
    ? await db
        .select({
          cardId: cards.id,
          source: cards.source,
          sourceNumber: cards.sourceNumber,
          issueNumber: cards.issueNumber,
        })
        .from(cards)
        .where(
          and(
            eq(cards.teamId, teamId),
            eq(cards.repoId, repo.id),
            notInArray(cards.lane, ['merged', 'closed']),
            or(eq(cards.issueNumber, n), and(eq(cards.source, 'pr'), eq(cards.sourceNumber, n))),
          ),
        )
        .orderBy(cards.createdAt)
    : [];
  const openCard = (on: 'issue' | 'pr', number: number) => {
    const c = open.find((c) =>
      on === 'issue' ? c.issueNumber === number : c.source === 'pr' && c.sourceNumber === number,
    );
    return c ? { cardId: c.cardId } : null;
  };

  return {
    appBotLogin: appBotLogin(env),
    leadForPr: (repoId, number) => (repoId === repo.id ? (byPr.get(number) ?? null) : null),
    leadForIssue(repoId, number, labels, text) {
      if (repoId !== repo.id) return null;
      const linked = links.find((l) => l.issueNumber === number);
      const refs = prRefs(text);
      const hit = active.find(
        (r) =>
          r.leadId === linked?.leadId ||
          labels.includes(r.label) ||
          (r.prNumber != null && refs.includes(r.prNumber)),
      );
      return hit ? ref(hit) : null;
    },
    prForHeadSha: (repoId, sha) =>
      repoId === repo.id && headShaPr?.sha === sha ? headShaPr.number : null,
    openLeadPrs: (repoId) =>
      repoId === repo.id ? active.flatMap((r) => (r.prNumber == null ? [] : [r.prNumber])) : [],
    pullHeadRepo: (repoId, number) =>
      repoId === repo.id && headRepo?.number === number ? headRepo.fullName : null,
    openCard: (repoId, on, number) => (repoId === repo.id ? openCard(on, number) : null),
  };
}

/**
 * Adopting a PR from a comment: only the PR itself says whether its branch is in a fork. The PR
 * number to ask GitHub about, when routing will need it (no lead or card has the PR yet).
 */
function needsHeadRepo(
  ctx: RouteContext,
  repoId: string,
  event: string,
  body: Json,
): number | null {
  const n = Number(body.issue?.number);
  if (
    event === 'issue_comment' &&
    body.action === 'created' &&
    body.issue?.pull_request &&
    Number.isInteger(n) &&
    !ctx.leadForPr(repoId, n) &&
    !ctx.openCard(repoId, 'pr', n) &&
    mentionsAgent(String(body.comment?.body ?? ''))
  )
    return n;
  return null;
}

/**
 * Where each routed event names what someone wrote, with its author and author_association: the
 * actions whose text (or, for an edited issue, its lead link) must come from a trusted author.
 */
export const AUTHORED: Record<
  string,
  { actions: readonly string[]; item: 'comment' | 'issue' | 'review' }
> = {
  issue_comment: { actions: ['created'], item: 'comment' },
  issues: { actions: ['opened', 'edited'], item: 'issue' },
  pull_request_review: { actions: ['submitted'], item: 'review' },
  pull_request_review_comment: { actions: ['created'], item: 'comment' },
};

/** Whether an event's action is one AUTHORED gates on its author. */
export function isAuthored(event: string, action: unknown): boolean {
  return AUTHORED[event]?.actions.includes(String(action)) ?? false;
}

/**
 * GitHub reports an organization member whose membership is private as CONTRIBUTOR, NONE or a
 * first-timer on a public repo, so their requests would be dropped as untrusted. For an untrusted
 * person (not a bot) on an organization's installation, ask GitHub whether they are a member,
 * and route a member as MEMBER. The payload is copied, never changed. A lookup GitHub can't
 * answer throws, so the apply is retried rather than the request dropped by mistake.
 */
async function withPrivateMembers(
  env: Env,
  event: string,
  body: Json,
  inst: { id: string; accountLogin: string; accountType: string },
): Promise<Json> {
  const authored = AUTHORED[event];
  if (!authored || !isAuthored(event, body.action) || inst.accountType !== 'Organization')
    return body;
  const item = body[authored.item];
  const login = item?.user?.login;
  if (typeof login !== 'string' || !login || item.user.type !== 'User') return body;
  if (isTrusted(String(item.author_association ?? ''))) return body;
  if (!(await github(env).isOrgMember(inst.id, inst.accountLogin, login))) return body;
  return { ...body, [authored.item]: { ...item, author_association: 'MEMBER' } };
}

/** The login of an authored item's author who is not trusted (null when trusted or not authored). */
function untrustedAuthor(event: string, body: Json): string | null {
  const authored = AUTHORED[event];
  if (!authored || !isAuthored(event, body.action)) return null;
  const item = body[authored.item];
  if (isTrusted(String(item?.author_association ?? ''))) return null;
  return String(item?.user?.login ?? '');
}

/** The payload with `repository.id` set to the team object's repo id (what routing compares). */
const withRepoId = (body: Json, repoId: string): Json => ({
  ...body,
  repository: { ...body.repository, id: repoId },
});

const isInstallationEvent = (event: string) =>
  event === 'installation' || event === 'installation_repositories';

type EventPrepared =
  | { kind: 'done' }
  | { kind: 'skip'; summary: string }
  | { kind: 'installation'; event: string; body: Json }
  | {
      kind: 'event';
      event: string;
      body: Json;
      installationId: string;
      headRepo: { number: number; fullName: string } | null;
    };

type EventResult = { summary: string; pullChecks: string[] };

async function appliedResult(db: Db, deliveryId: string): Promise<EventResult | null> {
  const [row] = await db
    .select({ result: appliedDeliveries.result })
    .from(appliedDeliveries)
    .where(eq(appliedDeliveries.deliveryId, deliveryId));
  return row ? (row.result as EventResult) : null;
}

defineOp({
  name: 'github.event',
  description:
    'Internal (GitHubEventFlow only): apply one stored GitHub webhook delivery to this team: cards, messages, the PR mirror, lanes, leads, issue links and the installation’s repos. Once per delivery.',
  kind: 'write',
  surfaces: ['internal'],
  home: ({ teamId }) => teamRef(teamId),
  async prepare(_actor, { teamId, deliveryId }): Promise<EventPrepared> {
    const { env, db } = currentObject();
    if (await appliedResult(db, deliveryId)) return { kind: 'done' };
    const account = accountObject(env);
    const d = await account.delivery(deliveryId);
    if (!d) throw new PermanentError(`Delivery ${deliveryId} is not stored.`);
    let body: Json;
    try {
      body = JSON.parse(d.payload);
    } catch {
      throw new PermanentError(`Delivery ${deliveryId} is not JSON.`);
    }
    const event = d.event;
    if (!event || !body || typeof body !== 'object')
      throw new PermanentError('The delivery carries no GitHub event.');
    const installationId = body.installation?.id == null ? '' : String(body.installation.id);
    if (!installationId)
      return { kind: 'skip', summary: `skipped: ${event} names no installation` };
    if (isInstallationEvent(event)) return { kind: 'installation', event, body };
    // The installation must (still) be this team's, and working.
    const inst = (await account.installationsOf(teamId)).find((i) => i.id === installationId);
    if (!inst) return { kind: 'skip', summary: 'skipped: unclaimed installation' };
    if (inst.suspended) return { kind: 'skip', summary: 'skipped: suspended installation' };
    if (body.repository?.id == null)
      return { kind: 'skip', summary: `skipped: ${event} names no repository` };
    const routed = await withPrivateMembers(env, event, body, inst);
    // Only owners, members and collaborators reach Factory: anyone else's text is not applied, and
    // the Workflow forgets the stored payload once this step is done.
    const untrusted = untrustedAuthor(event, routed);
    if (untrusted !== null)
      return { kind: 'skip', summary: `skipped: author ${untrusted} not trusted` };
    // Whether routing will need the PR's head repository, which only GitHub knows.
    const fullName = String(body.repository.full_name);
    const [known] = await db
      .select({ id: repos.id })
      .from(repos)
      .where(eq(repos.githubId, String(body.repository.id)));
    const repo = { id: known?.id ?? '', fullName };
    const peek = await loadContext(db, env, teamId, repo, event, routed, null);
    const n = needsHeadRepo(peek, repo.id, event, withRepoId(routed, repo.id));
    const headRepo =
      n == null
        ? null
        : {
            number: n,
            fullName: (await github(env).getPull(installationId, fullName, n)).headRepoFullName,
          };
    return { kind: 'event', event, body: routed, installationId, headRepo };
  },
  async run(ctx, { teamId, deliveryId, installation: change }, p) {
    // A retried step whose apply committed: the same answer, nothing written twice.
    const done = await appliedResult(ctx.db, deliveryId);
    if (done) return done;
    if (p.kind === 'done') throw new Error(`Delivery ${deliveryId} was applied and then lost.`);
    const team = teamRef(teamId);
    const w: Writer = { ctx, team, deliveryId, pullChecks: [], installation: change };
    let summary: string;
    if (p.kind === 'skip') summary = p.summary;
    else if (p.kind === 'installation') {
      await applyAll(w, routeEvent(p.event, p.body, null, NO_CONTEXT));
      summary = `${p.event}.${p.body.action}: installation ${p.body.installation.id} recorded`;
    } else {
      const { event, body, installationId } = p;
      const githubId = String(body.repository.id);
      const fullName = String(body.repository.full_name);
      // Events name the repo as it is now: learn new repos, renames and moves.
      const [known] = await ctx.db.select().from(repos).where(eq(repos.githubId, githubId));
      if (known?.fullName !== fullName || known?.installationId !== installationId)
        await upsertRepos(ctx.db, team, installationId, [{ id: githubId, fullName }]);
      const [repo] = await ctx.db.select().from(repos).where(eq(repos.githubId, githubId));
      const routed = withRepoId(body, repo!.id);
      const rc = await loadContext(
        ctx.db,
        currentObject().env,
        teamId,
        repo!,
        event,
        routed,
        p.headRepo,
      );
      const actions = routeEvent(event, routed, teamId, rc);
      await applyAll(w, actions);
      summary = `${event}${body.action ? `.${body.action}` : ''}: ${actions.map((a) => a.do).join(', ') || 'nothing to do'}`;
    }
    const result: EventResult = { summary, pullChecks: w.pullChecks };
    await ctx.db.insert(appliedDeliveries).values({ deliveryId, result });
    return result;
  },
});

defineOp({
  name: 'github.prCheck',
  description:
    'Internal (PrCheckFlow only): read a lead’s pull request again, mirror it, and tell the lead once when it conflicts with its base branch.',
  kind: 'write',
  surfaces: ['internal'],
  home: ({ teamId }) => teamRef(teamId),
  async prepare(_actor, { teamId, pullId }) {
    const { env, db } = currentObject();
    const ref = parsePullId(pullId);
    if (!ref) throw new PermanentError('The check names no pull request.');
    const [repo] = await db.select().from(repos).where(eq(repos.id, ref.repoId));
    if (!repo) throw new PermanentError('The check names an unknown repository.');
    const installs = await accountObject(env).installationsOf(teamId);
    if (!repoOfTeam(installs, repo))
      return { kind: 'skip' as const, summary: 'skipped: unclaimed installation' };
    const pull = await github(env).getPull(repo.installationId, repo.fullName, ref.number);
    // GitHub works mergeability out after a push: ask again later (the step is retried).
    if (pull.state === 'open' && pull.mergeable === null)
      throw unavailable(`GitHub has not worked out whether #${ref.number} merges yet.`);
    return { kind: 'check' as const, repo, pull: pull as PullSnapshot, number: ref.number };
  },
  async run(ctx, { teamId }, p) {
    if (p.kind === 'skip') return { summary: p.summary };
    const { repo, pull, number } = p;
    const repoId = repo.id;
    const [lead] = await ctx.db
      .select({ leadId: leads.id, cardId: leads.cardId, teamId: leads.teamId })
      .from(leads)
      .innerJoin(cards, eq(cards.id, leads.cardId))
      .where(and(eq(cards.repoId, repoId), eq(leads.prNumber, number), eq(leads.state, 'active')));
    // Checks of one PR take turns (the object's op queue): decide from the mirror as it stands.
    const [prev] = await ctx.db
      .select({ mergeable: pulls.mergeable })
      .from(pulls)
      .where(and(eq(pulls.repoId, repoId), eq(pulls.number, number)));
    const actions: Action[] = [{ do: 'mirrorPull', repoId, pull }];
    const conflicts = Boolean(
      lead && pull.state === 'open' && pull.mergeable === false && prev?.mergeable !== false,
    );
    if (conflicts)
      actions.push({
        do: 'message',
        to: { lead: { ...lead!, state: 'active' } },
        kind: 'conflict',
        source: {
          repoFullName: repo.fullName,
          number,
          githubId: `conflict:${repoId}#${number}@${pull.headSha}`,
          url: `https://github.com/${repo.fullName}/pull/${number}`,
          authorLogin: '',
          authorAssociation: '',
          body: `Pull request #${number} conflicts with its base branch.`,
        },
      });
    const w: Writer = {
      ctx,
      team: teamRef(teamId),
      deliveryId: null,
      pullChecks: [],
      installation: null,
    };
    await applyAll(w, actions);
    return {
      summary: `#${number}: mergeable ${pull.mergeable}${conflicts ? ', told the lead' : ''}`,
    };
  },
});
