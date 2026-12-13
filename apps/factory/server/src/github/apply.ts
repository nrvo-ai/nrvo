// The routing table's writes: the worker's github_event and pr_check jobs. runGitHubEvent finds
// the team and repo an event belongs to, loads what route.ts needs to decide, and applyActions
// writes the decision in one transaction, attributed to the system in the change log.

import {
  type BusMessage,
  changes,
  type JobRow,
  jobs,
  newId,
  PermanentError,
  publish,
  type RecordChange,
  scopeTopic,
  snapshot,
  type Topic,
} from '@nrvo/kernel';
import { and, eq, inArray, ne, notExists, notInArray, or, sql } from 'drizzle-orm';
import { type Db, db, type Tx } from '../db.ts';
import { env } from '../env.ts';
import { cards, installations, issueLinks, leads, messages, pulls, repos } from '../schema.ts';
import { github } from './api.ts';
import { upsertRepos } from './repos.ts';
import {
  type Action,
  isTrusted,
  type LeadRef,
  type MessageKind,
  type MessageSource,
  mentionsAgent,
  prRefs,
  type RouteContext,
  routeEvent,
} from './route.ts';

// biome-ignore lint/suspicious/noExplicitAny: webhook payloads are untyped JSON
type Json = any;

/** One applyActions call: its transaction, change-log group and realtime outbox. */
interface Writer {
  tx: Tx;
  op: string;
  clientName: string;
  groupId: string;
  outbox: [Topic, BusMessage][];
  /** The webhook delivery being applied: keys the messages GitHub gives no id of their own. */
  deliveryId: string | null;
}

/** ctx.record for writes no person made: `via: 'system'`, no actor. */
async function record(w: Writer, c: RecordChange): Promise<void> {
  await w.tx.insert(changes).values({
    id: newId('chg'),
    at: sql`clock_timestamp()`,
    actorId: null,
    via: 'system',
    clientName: w.clientName,
    tokenId: null,
    op: w.op,
    entity: c.entity,
    entityId: c.entityId,
    kind: c.kind,
    summary: c.summary.slice(0, 500),
    showId: c.showId,
    teamId: c.teamId ?? null,
    before: c.before ?? null,
    after: c.after ?? null,
    groupId: w.groupId,
  });
}

const invalidate = (w: Writer, topic: Topic, entity: string, id: string) =>
  w.outbox.push([topic, { type: 'invalidate', entity, id }]);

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
  const [row] = await w.tx
    .insert(messages)
    .values({
      id: newId('msg'),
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
  await record(w, {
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
  const [before] = await w.tx.select().from(cards).where(eq(cards.id, a.cardId));
  if (!before || before.lane === a.lane) return;
  const [after] = await w.tx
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
  await record(w, {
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
  // The same @agent seen again (a redelivery): its request exists, and so does its card.
  if (a.mention.githubId) {
    const [seen] = await w.tx
      .select({ id: messages.id })
      .from(messages)
      .where(and(eq(messages.kind, 'new_request'), eq(messages.githubId, a.mention.githubId)));
    if (seen) return;
  }
  const [card] = await w.tx
    .insert(cards)
    .values({
      id: newId('card'),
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
  await record(w, {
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
  // Another worker stored the same request meanwhile: roll back this card; the retry skips it.
  if (!sent) throw new Error('The same request was routed twice at once; retrying.');
}

/** Where releaseCard writes its change log rows and realtime messages. */
export interface ReleaseSink {
  record(c: RecordChange): Promise<unknown>;
  publish(topic: Topic, message: BusMessage): void;
}

/**
 * A held card is let through: it stops being held and its held new_request messages go to the
 * orchestrator. `who` completes the change summaries ("approved by ...").
 */
export async function releaseCard(
  db: Db | Tx,
  cardId: string,
  sink: ReleaseSink,
  who: string,
): Promise<void> {
  const [before] = await db.select().from(cards).where(eq(cards.id, cardId));
  if (!before?.held) return;
  const [after] = await db
    .update(cards)
    .set({ held: false, updatedAt: new Date() })
    .where(eq(cards.id, cardId))
    .returning();
  await sink.record({
    entity: 'card',
    entityId: cardId,
    kind: 'update',
    summary: `Card ${after!.title} approved by ${who}`,
    showId: null,
    teamId: after!.teamId,
    before: snapshot(before),
    after: snapshot(after),
  });
  const note = (topic: Topic, entity: string, id: string) =>
    sink.publish(topic, { type: 'invalidate', entity, id });
  note(scopeTopic('team', after!.teamId), 'card', cardId);
  const held = await db
    .select()
    .from(messages)
    .where(
      and(
        eq(messages.cardId, cardId),
        eq(messages.kind, 'new_request'),
        eq(messages.state, 'held'),
      ),
    );
  for (const m of held) {
    const [freed] = await db
      .update(messages)
      .set({ state: 'pending' })
      .where(and(eq(messages.id, m.id), eq(messages.state, 'held')))
      .returning();
    if (!freed) continue;
    await sink.record({
      entity: 'message',
      entityId: m.id,
      kind: 'update',
      summary: `Released the held request on ${m.repoFullName}#${m.number} (${who})`,
      showId: null,
      teamId: m.teamId,
      before: snapshot(m),
      after: snapshot(freed),
    });
    note(scopeTopic('team', m.teamId), 'message', m.id);
    note(scopeTopic('orchestrator', m.teamId), 'message', m.id);
  }
}

async function mirrorPull(w: Writer, a: Extract<Action, { do: 'mirrorPull' }>): Promise<void> {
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
    await w.tx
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
    await w.tx
      .update(pulls)
      .set(set)
      .where(and(eq(pulls.repoId, a.repoId), eq(pulls.number, pull.number)));
  }
  const [lead] = await w.tx
    .select({ cardId: cards.id, teamId: cards.teamId })
    .from(leads)
    .innerJoin(cards, eq(cards.id, leads.cardId))
    .where(
      and(eq(cards.repoId, a.repoId), eq(leads.prNumber, pull.number), ne(leads.state, 'retired')),
    );
  if (lead) invalidate(w, scopeTopic('team', lead.teamId), 'card', lead.cardId);
}

async function setLead(w: Writer, a: Extract<Action, { do: 'lead' }>): Promise<void> {
  const [before] = await w.tx.select().from(leads).where(eq(leads.id, a.leadId));
  if (!before || before.state === a.state || before.state === 'retired') return;
  const [after] = await w.tx
    .update(leads)
    .set({ state: a.state })
    .where(eq(leads.id, a.leadId))
    .returning();
  await record(w, {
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
  const inserted = await w.tx
    .insert(issueLinks)
    .values({ leadId: a.leadId, repoId: a.repoId, issueNumber: a.issueNumber })
    .onConflictDoNothing()
    .returning();
  if (!inserted.length) return;
  const [lead] = await w.tx
    .select({ cardId: leads.cardId, teamId: leads.teamId })
    .from(leads)
    .where(eq(leads.id, a.leadId));
  if (lead) invalidate(w, scopeTopic('team', lead.teamId), 'card', lead.cardId);
}

async function installation(w: Writer, a: Extract<Action, { do: 'installation' }>): Promise<void> {
  const [before] = await w.tx
    .select()
    .from(installations)
    .where(eq(installations.id, a.installationId));
  const suspended = a.deleted ? true : a.suspended;
  const update = {
    accountLogin: a.accountLogin,
    accountType: a.accountType,
    ...(suspended === undefined ? {} : { suspended }),
  };
  const [after] = await w.tx
    .insert(installations)
    .values({ id: a.installationId, teamId: null, ...update })
    .onConflictDoUpdate({ target: installations.id, set: update })
    .returning();
  await upsertRepos(w.tx, a.installationId, a.repos ?? []);
  // A repo taken out of the installation goes, unless cards keep its history.
  if (a.removed?.length)
    await w.tx
      .delete(repos)
      .where(
        and(
          inArray(repos.id, a.removed),
          eq(repos.installationId, a.installationId),
          notExists(w.tx.select({ id: cards.id }).from(cards).where(eq(cards.repoId, repos.id))),
        ),
      );
  // The change log is per team: an unclaimed installation's changes have nowhere to go.
  if (!after!.teamId) return;
  const what = a.deleted
    ? 'uninstalled'
    : a.suspended === true
      ? 'suspended'
      : a.suspended === false
        ? 'unsuspended'
        : 'updated';
  await record(w, {
    entity: 'installation',
    entityId: after!.id,
    kind: 'update',
    summary: `GitHub App ${what} on ${after!.accountLogin}`,
    showId: null,
    teamId: after!.teamId,
    before: snapshot(before),
    after: snapshot(after),
  });
  invalidate(w, scopeTopic('team', after!.teamId), 'installation', after!.id);
}

async function queuePullCheck(w: Writer, a: Extract<Action, { do: 'pullCheck' }>): Promise<void> {
  const [waiting] = await w.tx
    .select({ id: jobs.id })
    .from(jobs)
    .where(
      and(
        eq(jobs.kind, 'pr_check'),
        eq(jobs.status, 'queued'),
        sql`${jobs.payload} = ${JSON.stringify({ repoId: a.repoId, number: a.number })}::jsonb`,
      ),
    );
  if (waiting) return;
  await w.tx.insert(jobs).values({
    id: newId('job'),
    kind: 'pr_check',
    showId: null,
    payload: { repoId: a.repoId, number: a.number },
    actorId: null,
  });
}

type WriteCtx = { installationId: string; op?: string; deliveryId?: string };

/** Run `fn` in one transaction with a system Writer, then send its realtime messages. */
async function withWriter(db: Db, ctx: WriteCtx, fn: (w: Writer) => Promise<void>): Promise<void> {
  const outbox: [Topic, BusMessage][] = [];
  await db.transaction(async (tx) =>
    fn({
      tx,
      op: ctx.op ?? 'github.event',
      clientName: `GitHub installation ${ctx.installationId}`,
      groupId: newId('grp'),
      outbox,
      deliveryId: ctx.deliveryId ?? null,
    }),
  );
  const sent = new Set<string>();
  for (const [topic, message] of outbox) {
    const key = `${topic} ${JSON.stringify(message)}`;
    if (sent.has(key)) continue;
    sent.add(key);
    publish(topic, message);
  }
}

async function applyAll(w: Writer, actions: Action[]): Promise<void> {
  for (const a of actions) {
    switch (a.do) {
      case 'message': {
        const lead = 'lead' in a.to ? a.to.lead : null;
        const orchestrator = 'orchestrator' in a.to ? a.to.orchestrator : null;
        const target = lead ? 'lead' : 'orchestrator';
        // Events without an id of their own (merged, closed, ...) are keyed by their delivery, so
        // a job run again after it committed sends nothing twice.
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
      case 'pullCheck':
        await queuePullCheck(w, a);
        break;
    }
  }
}

/** Write `actions` in one transaction, then send the realtime messages. */
export async function applyActions(db: Db, actions: Action[], ctx: WriteCtx): Promise<void> {
  if (!actions.length) return;
  await withWriter(db, ctx, (w) => applyAll(w, actions));
}

/** The app's own login; empty (matches no one) when no slug is set, and then GitHub is not set up. */
const appBotLogin = () => (env.github.appSlug ? `${env.github.appSlug}[bot]` : '');

/** Installation events need no lookups. */
const NO_CONTEXT: RouteContext = {
  appBotLogin: '',
  leadForPr: () => null,
  leadForIssue: () => null,
  prForHeadSha: () => null,
  openLeadPrs: () => [],
  pullHeadRepo: () => null,
  openCard: () => null,
};

/** The lookups route.ts makes, loaded for one event on one repo of one team. */
async function loadContext(
  teamId: string,
  installationId: string,
  repo: { id: string; fullName: string },
  event: string,
  body: Json,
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

  // Adopting a PR from a comment: only the PR itself says whether its branch is in a fork.
  let headRepo: { number: number; fullName: string } | null = null;
  if (
    event === 'issue_comment' &&
    body.action === 'created' &&
    body.issue?.pull_request &&
    !byPr.has(n) &&
    !openCard('pr', n) &&
    mentionsAgent(String(body.comment?.body ?? ''))
  ) {
    const pull = await github().getPull(installationId, repo.fullName, n);
    headRepo = { number: n, fullName: pull.headRepoFullName };
  }

  return {
    appBotLogin: appBotLogin(),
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

/** Where each routed event names what someone wrote, with its author and author_association. */
const AUTHORED: Record<string, { action: string; item: 'comment' | 'issue' | 'review' }> = {
  issue_comment: { action: 'created', item: 'comment' },
  issues: { action: 'opened', item: 'issue' },
  pull_request_review: { action: 'submitted', item: 'review' },
  pull_request_review_comment: { action: 'created', item: 'comment' },
};

/**
 * GitHub reports an organization member whose membership is private as CONTRIBUTOR, NONE or a
 * first-timer on a public repo, so their requests would be dropped as untrusted. For an untrusted
 * person (not a bot) on an organization's installation, ask GitHub whether they are a member,
 * and route a member as MEMBER. The payload is copied, never changed. A lookup GitHub can't
 * answer throws, so the job is retried rather than the request dropped by mistake.
 */
async function withPrivateMembers(
  event: string,
  body: Json,
  inst: { id: string; accountLogin: string; accountType: string },
): Promise<Json> {
  const authored = AUTHORED[event];
  if (!authored || body.action !== authored.action || inst.accountType !== 'Organization')
    return body;
  const item = body[authored.item];
  const login = item?.user?.login;
  if (typeof login !== 'string' || !login || item.user.type !== 'User') return body;
  if (isTrusted(String(item.author_association ?? ''))) return body;
  if (!(await github().isOrgMember(inst.id, inst.accountLogin, login))) return body;
  return { ...body, [authored.item]: { ...item, author_association: 'MEMBER' } };
}

/** The login of an authored item's author who is not trusted (null when trusted or not authored). */
function untrustedAuthor(event: string, body: Json): string | null {
  const authored = AUTHORED[event];
  if (!authored || body.action !== authored.action) return null;
  const item = body[authored.item];
  if (isTrusted(String(item?.author_association ?? ''))) return null;
  return String(item?.user?.login ?? '');
}

/** The github_event job: one webhook delivery, routed and written. */
export async function runGitHubEvent(job: JobRow): Promise<string> {
  const { event, body, deliveryId } = (job.payload ?? {}) as {
    event?: string;
    body?: Json;
    deliveryId?: string;
  };
  if (!event || !body) throw new PermanentError('The job carries no GitHub event.');
  const installationId = body.installation?.id == null ? '' : String(body.installation.id);
  if (!installationId) return `skipped: ${event} names no installation`;
  if (event === 'installation' || event === 'installation_repositories') {
    await applyActions(db, routeEvent(event, body, null, NO_CONTEXT), { installationId });
    return `${event}.${body.action}: installation ${installationId} recorded`;
  }
  const [inst] = await db.select().from(installations).where(eq(installations.id, installationId));
  if (!inst?.teamId) return 'skipped: unclaimed installation';
  if (inst.suspended) return 'skipped: suspended installation';
  if (body.repository?.id == null) return `skipped: ${event} names no repository`;
  const repo = { id: String(body.repository.id), fullName: String(body.repository.full_name) };
  // Events name the repo as it is now: learn new repos and renames.
  const [known] = await db.select().from(repos).where(eq(repos.id, repo.id));
  if (known?.fullName !== repo.fullName || known?.installationId !== installationId)
    await db.transaction((tx) => upsertRepos(tx, installationId, [repo]));
  const routed = await withPrivateMembers(event, body, inst);
  // Only owners, members and collaborators reach Factory: anyone else's text is not stored.
  const untrusted = untrustedAuthor(event, routed);
  if (untrusted !== null) return `skipped: author ${untrusted} not trusted`;
  const ctx = await loadContext(inst.teamId, installationId, repo, event, routed);
  const actions = routeEvent(event, routed, inst.teamId, ctx);
  await applyActions(db, actions, { installationId, deliveryId });
  return `${event}${body.action ? `.${body.action}` : ''}: ${actions.map((a) => a.do).join(', ') || 'nothing to do'}`;
}

/** The pr_check job: read a lead's PR again, mirror it, and tell the lead when it conflicts. */
export async function runPrCheck(job: JobRow): Promise<string> {
  const { repoId, number } = (job.payload ?? {}) as { repoId?: string; number?: number };
  if (!repoId || typeof number !== 'number')
    throw new PermanentError('The job names no pull request.');
  const [found] = await db
    .select({ repo: repos, inst: installations })
    .from(repos)
    .innerJoin(installations, eq(installations.id, repos.installationId))
    .where(eq(repos.id, repoId));
  if (!found?.inst.teamId) return 'skipped: unclaimed installation';
  const { repo, inst } = found;
  const pull = await github().getPull(inst.id, repo.fullName, number);
  // GitHub works mergeability out after a push: ask again later (the job is retried).
  if (pull.state === 'open' && pull.mergeable === null)
    throw new Error(`GitHub has not worked out whether #${number} merges yet.`);
  const [lead] = await db
    .select({ leadId: leads.id, cardId: leads.cardId, teamId: leads.teamId })
    .from(leads)
    .innerJoin(cards, eq(cards.id, leads.cardId))
    .where(and(eq(cards.repoId, repoId), eq(leads.prNumber, number), eq(leads.state, 'active')));
  let conflicts = false;
  await withWriter(db, { installationId: inst.id, op: 'github.pr_check' }, async (w) => {
    // Decide under the mirror row's lock, so two checks of one PR cannot both tell the lead.
    const created = await w.tx
      .insert(pulls)
      .values({
        repoId,
        number,
        state: pull.state,
        draft: pull.draft,
        merged: pull.merged,
        mergeable: pull.mergeable,
        headSha: pull.headSha,
        labels: pull.labels,
      })
      .onConflictDoNothing()
      .returning({ number: pulls.number });
    const [prev] = created.length
      ? [undefined]
      : await w.tx
          .select({ mergeable: pulls.mergeable })
          .from(pulls)
          .where(and(eq(pulls.repoId, repoId), eq(pulls.number, number)))
          .for('update');
    const actions: Action[] = [{ do: 'mirrorPull', repoId, pull }];
    conflicts = Boolean(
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
    await applyAll(w, actions);
  });
  return `#${number}: mergeable ${pull.mergeable}${conflicts ? ', told the lead' : ''}`;
}
