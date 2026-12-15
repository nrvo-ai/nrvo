// Cards, the agent-facing half: listing, reading, the orchestrator's claim and the lane moves
// agents may make; people create cards and set lanes from the board. Every card op runs in its
// team's object: homed by the teamId it takes, or by the card id (a scoped id naming the team).

import {
  badRequest,
  type Ctx,
  conflict,
  defineOp,
  newScopedId,
  notFound,
  type ScopeCtx,
  scopeTopic,
  snapshot,
} from '@nrvo/kernel';
import { and, eq, inArray, isNotNull, isNull, or, sql } from 'drizzle-orm';
import { preparing, requireLead, requireOrchestrator, teamInstallations } from '../agents.ts';
import type { BoardCard, CardDetail, CardLane, CardSummary } from '../contract.ts';
import { github } from '../github/api.ts';
import { currentObject } from '../objects/current.ts';
import { cards, issueLinks, leads, messages, orchestrators, pulls, repos } from '../schema.ts';
import {
  type CardRow,
  repoOfTeam,
  requireCard,
  requireTeam,
  type TeamInstallation,
  teamHomeOf,
  teamRef,
} from '../scopes.ts';

const iso = (d: Date | null) => (d ? d.toISOString() : null);

/** Held cards (an outsider's request) stay out of agents' sight until a person approves them. */
/**
 * Held cards stay out of agents' sight. Held rows are legacy (the old hold queue, closed by team
 * migration 0003); nothing sets held any more, so this is a fail-closed guard only.
 */
const hiddenFromAgents = (ctx: ScopeCtx, card: CardRow) => card.held && ctx.actor.via === 'mcp';

const summary = (c: CardRow, repoFullName: string): CardSummary => ({
  id: c.id,
  teamId: c.teamId,
  repoId: c.repoId,
  repoFullName,
  title: c.title,
  source: c.source,
  sourceNumber: c.sourceNumber,
  issueNumber: c.issueNumber,
  lane: c.lane,
  held: c.held,
  prevLane: c.prevLane,
  blockedReason: c.blockedReason,
  orchestratorId: c.orchestratorId,
  leadId: c.leadId,
  createdAt: c.createdAt.toISOString(),
  updatedAt: c.updatedAt.toISOString(),
});

export async function cardDetail(db: Ctx['db'], card: CardRow): Promise<CardDetail> {
  const [repo] = await db
    .select({ fullName: repos.fullName })
    .from(repos)
    .where(eq(repos.id, card.repoId));
  const [lead] = card.leadId ? await db.select().from(leads).where(eq(leads.id, card.leadId)) : [];
  const [pull] =
    lead?.prNumber != null
      ? await db
          .select()
          .from(pulls)
          .where(and(eq(pulls.repoId, card.repoId), eq(pulls.number, lead.prNumber)))
      : [];
  const links = lead
    ? await db
        .select({ n: issueLinks.issueNumber })
        .from(issueLinks)
        .where(eq(issueLinks.leadId, lead.id))
    : [];
  const counts = { held: 0, pending: 0, delivered: 0, answered: 0, dismissed: 0 };
  const rows = await db
    .select({ state: messages.state })
    .from(messages)
    .where(eq(messages.cardId, card.id));
  for (const r of rows) counts[r.state]++;
  return {
    ...summary(card, repo?.fullName ?? ''),
    body: card.body,
    lead: lead
      ? {
          id: lead.id,
          feature: lead.feature,
          label: lead.label,
          branch: lead.branch,
          prNumber: lead.prNumber,
          adopted: lead.adopted,
          host: lead.host,
          tmuxSession: lead.tmuxSession,
          state: lead.state,
          lastSeenAt: iso(lead.lastSeenAt),
        }
      : null,
    pull: pull
      ? {
          number: pull.number,
          state: pull.state,
          draft: pull.draft,
          merged: pull.merged,
          mergeable: pull.mergeable,
          headSha: pull.headSha,
          labels: pull.labels,
          ciConclusion: pull.ciConclusion,
        }
      : null,
    issues: links.map((l) => l.n).sort((a, b) => a - b),
    messages: counts,
  };
}

async function recordMove(ctx: Ctx, before: CardRow, after: CardRow, text: string) {
  await ctx.record({
    entity: 'card',
    entityId: after.id,
    kind: 'update',
    summary: text,
    showId: after.teamId,
    teamId: after.teamId,
    before: snapshot(before),
    after: snapshot(after),
  });
  ctx.publish(scopeTopic('team', after.teamId), {
    type: 'invalidate',
    entity: 'card',
    id: after.id,
  });
}

defineOp({
  name: 'cards.list',
  description:
    'A team’s cards (teamId from teams_list), newest change first, each with its lead label, pull request and when its oldest unanswered message arrived; `lanes` narrows to those lanes (requested, starting, building, in_review, merged, blocked, closed).',
  kind: 'read',
  surfaces: ['web', 'mcp'],
  home: ({ teamId }) => teamRef(teamId),
  async run(ctx, { teamId, lanes }) {
    await requireTeam(ctx, teamId, 'read');
    const waiting = ctx.db
      .select({
        cardId: messages.cardId,
        since: sql<Date>`min(${messages.createdAt})`.as('since'),
      })
      .from(messages)
      .where(and(eq(messages.teamId, teamId), inArray(messages.state, ['pending', 'delivered'])))
      .groupBy(messages.cardId)
      .as('waiting');
    const rows = await ctx.db
      .select({
        card: cards,
        repoFullName: repos.fullName,
        leadLabel: leads.label,
        leadLastSeenAt: leads.lastSeenAt,
        leadPr: leads.prNumber,
        waitingSince: waiting.since,
      })
      .from(cards)
      .innerJoin(repos, eq(repos.id, cards.repoId))
      .leftJoin(leads, eq(leads.id, cards.leadId))
      .leftJoin(waiting, eq(waiting.cardId, cards.id))
      .where(
        and(
          eq(cards.teamId, teamId),
          lanes?.length ? inArray(cards.lane, lanes) : undefined,
          ctx.actor.via === 'mcp' ? eq(cards.held, false) : undefined,
        ),
      )
      .orderBy(cards.updatedAt);
    return rows.reverse().map(
      (r): BoardCard => ({
        ...summary(r.card, r.repoFullName),
        leadLabel: r.leadLabel,
        leadLastSeenAt: iso(r.leadLastSeenAt),
        prNumber: r.leadPr ?? (r.card.source === 'pr' ? r.card.sourceNumber : null),
        // A raw aggregate comes back as the stored integer (ms), not a Date.
        waitingSince: r.waitingSince != null ? new Date(r.waitingSince).toISOString() : null,
      }),
    );
  },
});

defineOp({
  name: 'cards.get',
  description:
    'One card (cardId from cards_list) with its lead, pull request, linked issues and message counts by state.',
  kind: 'read',
  surfaces: ['web', 'mcp'],
  home: ({ cardId }) => teamHomeOf(cardId),
  async run(ctx, { cardId }) {
    const card = await requireCard(ctx, cardId, 'read');
    if (hiddenFromAgents(ctx, card)) throw notFound('Card');
    return cardDetail(ctx.db, card);
  },
});

defineOp({
  name: 'cards.claim',
  description:
    'Orchestrator: take a requested card (cardId from cards_list) and start working it; the card moves to starting. Also re-claims a starting card with no lead whose orchestrator was retired (a stranded card). Answers conflict when another claim won.',
  kind: 'write',
  surfaces: ['web', 'mcp'],
  home: ({ cardId }) => teamHomeOf(cardId),
  async run(ctx, { orchestratorId, key, cardId }) {
    const orchestrator = await requireOrchestrator(ctx, orchestratorId, key);
    const before = await requireCard(ctx, cardId, 'write');
    if (before.teamId !== orchestrator.teamId) throw notFound('Card');
    if (before.held) throw conflict('This card waits for a person to approve it.');
    const [after] = await ctx.db
      .update(cards)
      .set({ lane: 'starting', orchestratorId: orchestrator.id, updatedAt: new Date() })
      .where(
        and(
          eq(cards.id, cardId),
          eq(cards.held, false),
          or(
            eq(cards.lane, 'requested'),
            and(
              eq(cards.lane, 'starting'),
              isNull(cards.leadId),
              inArray(
                cards.orchestratorId,
                ctx.db
                  .select({ id: orchestrators.id })
                  .from(orchestrators)
                  .where(isNotNull(orchestrators.retiredAt)),
              ),
            ),
          ),
        ),
      )
      .returning();
    if (!after)
      throw conflict(
        'This card cannot be claimed: another claim won, or it moved on or has a lead.',
      );
    await recordMove(ctx, before, after, `Claimed card ${after.title}`);
    return cardDetail(ctx.db, after);
  },
});

/** Where an agent may move a card from `card.lane`. */
function allowedTargets(card: CardRow): CardLane[] {
  switch (card.lane) {
    case 'building':
      return ['in_review', 'blocked'];
    case 'in_review':
      return ['building', 'blocked'];
    case 'blocked':
      return card.prevLane ? [card.prevLane] : [];
    case 'starting':
      return ['blocked'];
    default:
      return [];
  }
}

defineOp({
  name: 'cards.move',
  description:
    'Move a card between lanes as an agent (orchestrator or lead key): building <-> in_review, either to blocked (reason required), blocked back to where it was, starting to blocked. Merging and closing follow GitHub.',
  kind: 'write',
  surfaces: ['web', 'mcp'],
  home: ({ cardId }) => teamHomeOf(cardId),
  async run(ctx, { agent, cardId, lane, reason }) {
    let card: CardRow;
    if ('leadId' in agent) {
      const found = await requireLead(ctx, agent.leadId, agent.key);
      if (found.card.id !== cardId) throw notFound('Card');
      card = found.card;
    } else {
      const orchestrator = await requireOrchestrator(ctx, agent.orchestratorId, agent.key);
      card = await requireCard(ctx, cardId, 'write');
      if (card.teamId !== orchestrator.teamId) throw notFound('Card');
    }
    // Always an agent's call (it holds a key), however it arrived: a held card is not its to move.
    if (card.held) throw notFound('Card');
    if (!allowedTargets(card).includes(lane))
      throw badRequest(`A card in ${card.lane} cannot be moved to ${lane} by an agent.`);
    if (lane === 'blocked' && !reason) throw badRequest('Say why the card is blocked (reason).');
    const [after] = await ctx.db
      .update(cards)
      .set(
        lane === 'blocked'
          ? { lane, prevLane: card.lane, blockedReason: reason, updatedAt: new Date() }
          : { lane, prevLane: null, blockedReason: null, updatedAt: new Date() },
      )
      .where(and(eq(cards.id, cardId), eq(cards.lane, card.lane)))
      .returning();
    if (!after) throw conflict('The card moved meanwhile; read it again.');
    await recordMove(ctx, card, after, `Moved card ${after.title} to ${lane}`);
    return cardDetail(ctx.db, after);
  },
});

defineOp({
  name: 'cards.setLane',
  description:
    'A team owner or admin moves a card to another lane from the board (out of blocked, back to requested, closed). Requeueing a card a lead still works needs the lead retired first.',
  kind: 'write',
  surfaces: ['web'],
  home: ({ cardId }) => teamHomeOf(cardId),
  async run(ctx, { cardId, lane, reason }) {
    const card = await requireCard(ctx, cardId, 'manage');
    if (lane === 'requested' && card.leadId)
      throw badRequest('Retire the card’s lead before sending it back to requested.');
    if (card.lane === lane) return cardDetail(ctx.db, card);
    const [after] = await ctx.db
      .update(cards)
      .set(
        lane === 'blocked'
          ? {
              lane,
              prevLane: card.lane,
              blockedReason: reason ?? 'Blocked by a person',
              updatedAt: new Date(),
            }
          : {
              lane,
              prevLane: null,
              blockedReason: null,
              ...(lane === 'requested' ? { orchestratorId: null } : {}),
              updatedAt: new Date(),
            },
      )
      .where(and(eq(cards.id, cardId), eq(cards.lane, card.lane)))
      .returning();
    if (!after) throw conflict('The card moved meanwhile; read it again.');
    await recordMove(
      ctx,
      card,
      after,
      `Moved card ${after.title} to ${lane}${reason ? ` (${reason})` : ''}`,
    );
    if (lane === 'requested' && !after.held) {
      // So a waiting orchestrator notices the requeued card.
      const [repo] = await ctx.db.select().from(repos).where(eq(repos.id, after.repoId));
      const [msg] = await ctx.db
        .insert(messages)
        .values({
          id: newScopedId('msg', teamRef(after.teamId)),
          teamId: after.teamId,
          target: 'orchestrator',
          cardId: after.id,
          kind: 'new_request',
          state: 'pending',
          repoFullName: repo?.fullName ?? '',
          number: after.sourceNumber ?? after.issueNumber ?? 0,
          url: '',
          authorLogin: ctx.actor.user.name,
          authorAssociation: 'MEMBER',
          body: `${after.title}\n\n${after.body}`.trim(),
        })
        .returning();
      await ctx.record({
        entity: 'message',
        entityId: msg!.id,
        kind: 'create',
        summary: `Requeued request: ${after.title}`,
        showId: after.teamId,
        teamId: after.teamId,
        before: null,
        after: snapshot(msg),
      });
      ctx.publish(scopeTopic('orchestrator', after.teamId), {
        type: 'invalidate',
        entity: 'message',
        id: msg!.id,
      });
    }
    return cardDetail(ctx.db, after);
  },
});

const BOARD_FOOTER = '\n\n— opened from the Factory board';

/** The repo a team may open issues in: it belongs to an installation the team claimed. */
async function teamRepo(database: Ctx['db'], installs: TeamInstallation[], repoId: string) {
  const [repo] = await database.select().from(repos).where(eq(repos.id, repoId));
  if (!repo || !repoOfTeam(installs, repo)) throw notFound('Repository');
  return repo;
}

defineOp({
  name: 'cards.create',
  description:
    'A person opens a new card from the board: a GitHub issue is created in the repository and the card waits in requested for the orchestrator.',
  kind: 'write',
  surfaces: ['web'],
  home: ({ teamId }) => teamRef(teamId),
  async prepare(actor, { teamId, repoId, title, body }) {
    const scope = preparing(actor);
    await requireTeam(scope, teamId, 'write');
    const installs = await teamInstallations(teamId);
    const repo = await teamRepo(scope.db, installs, repoId);
    const issue = await github(currentObject().env).createIssue(
      repo.installationId,
      repo.fullName,
      { title, body: `${body}${BOARD_FOOTER}` },
    );
    return { issue, installs };
  },
  async run(ctx, { teamId, repoId, title, body }, { issue, installs }) {
    await requireTeam(ctx, teamId, 'write');
    const repo = await teamRepo(ctx.db, installs, repoId);
    const id = newScopedId('card', teamRef(teamId));
    const [card] = await ctx.db
      .insert(cards)
      .values({
        id,
        teamId,
        repoId,
        title,
        body,
        source: 'web',
        issueNumber: issue.number,
        lane: 'requested',
        createdBy: ctx.actor.user.id,
      })
      .returning();
    await ctx.record({
      entity: 'card',
      entityId: id,
      kind: 'create',
      summary: `Opened card ${title}`,
      showId: teamId,
      teamId,
      before: null,
      after: snapshot(card),
    });
    const [msg] = await ctx.db
      .insert(messages)
      .values({
        id: newScopedId('msg', teamRef(teamId)),
        teamId,
        target: 'orchestrator',
        cardId: id,
        kind: 'new_request',
        state: 'pending',
        repoFullName: repo.fullName,
        number: issue.number,
        url: issue.url,
        authorLogin: ctx.actor.user.name,
        authorAssociation: 'MEMBER',
        body: `${title}\n\n${body}`.trim(),
      })
      .returning();
    await ctx.record({
      entity: 'message',
      entityId: msg!.id,
      kind: 'create',
      summary: `New request: ${title}`,
      showId: teamId,
      teamId,
      before: null,
      after: snapshot(msg),
    });
    ctx.publish(scopeTopic('team', teamId), { type: 'invalidate', entity: 'card', id });
    ctx.publish(scopeTopic('orchestrator', teamId), {
      type: 'invalidate',
      entity: 'message',
      id: msg!.id,
    });
    return cardDetail(ctx.db, card!);
  },
});
