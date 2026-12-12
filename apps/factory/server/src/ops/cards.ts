// Cards, the agent-facing half: listing, reading, the orchestrator's claim and the lane moves
// agents may make. People create and decide cards in the web app (later tasks).

import type { Ctx } from '@nrvo/kernel';
import { badRequest, conflict, defineOp, notFound, scopeTopic, snapshot } from '@nrvo/kernel';
import { and, eq, inArray } from 'drizzle-orm';
import { requireLead, requireOrchestrator } from '../agents.ts';
import type { CardDetail, CardLane, CardSummary } from '../contract.ts';
import { cards, issueLinks, leads, messages, pulls, repos } from '../schema.ts';
import { type CardRow, requireCard, requireTeam } from '../scopes.ts';

const iso = (d: Date | null) => (d ? d.toISOString() : null);

/** Held cards (an outsider's request) stay out of agents' sight until a person approves them. */
const hiddenFromAgents = (ctx: Ctx, card: CardRow) => card.held && ctx.actor.via === 'mcp';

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
    'A team’s cards (teamId from teams_list), newest change first; `lanes` narrows to those lanes (requested, starting, building, in_review, merged, blocked, closed).',
  kind: 'read',
  surfaces: ['web', 'mcp'],
  async run(ctx, { teamId, lanes }) {
    await requireTeam(ctx, teamId, 'read');
    const rows = await ctx.db
      .select({ card: cards, repoFullName: repos.fullName })
      .from(cards)
      .innerJoin(repos, eq(repos.id, cards.repoId))
      .where(
        and(
          eq(cards.teamId, teamId),
          lanes?.length ? inArray(cards.lane, lanes) : undefined,
          ctx.actor.via === 'mcp' ? eq(cards.held, false) : undefined,
        ),
      )
      .orderBy(cards.updatedAt);
    return rows.reverse().map((r) => summary(r.card, r.repoFullName));
  },
});

defineOp({
  name: 'cards.get',
  description:
    'One card (cardId from cards_list) with its lead, pull request, linked issues and message counts by state.',
  kind: 'read',
  surfaces: ['web', 'mcp'],
  async run(ctx, { cardId }) {
    const card = await requireCard(ctx, cardId, 'read');
    if (hiddenFromAgents(ctx, card)) throw notFound('Card');
    return cardDetail(ctx.db, card);
  },
});

defineOp({
  name: 'cards.claim',
  description:
    'Orchestrator: take a requested card (cardId from cards_list) and start working it; the card moves to starting. Answers conflict when another claim won.',
  kind: 'write',
  surfaces: ['web', 'mcp'],
  async run(ctx, { orchestratorId, key, cardId }) {
    const orchestrator = await requireOrchestrator(ctx, orchestratorId, key);
    const before = await requireCard(ctx, cardId, 'write');
    if (before.teamId !== orchestrator.teamId) throw notFound('Card');
    if (before.held) throw conflict('This card waits for a person to approve it.');
    const [after] = await ctx.db
      .update(cards)
      .set({ lane: 'starting', orchestratorId: orchestrator.id, updatedAt: new Date() })
      .where(and(eq(cards.id, cardId), eq(cards.lane, 'requested'), eq(cards.held, false)))
      .returning();
    if (!after) throw conflict('This card is no longer requested.');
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
