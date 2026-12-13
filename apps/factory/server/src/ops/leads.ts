// Leads: the per-feature agents. An orchestrator registers one against a card it claimed; the lead
// attaches its draft PR, asks for repo-scoped GitHub tokens and leaves once the card is done.
// People retire a lead from the board (leads.remove).

import {
  badRequest,
  type Ctx,
  conflict,
  defineOp,
  forbidden,
  newId,
  notFound,
  scopeTopic,
  snapshot,
} from '@nrvo/kernel';
import { and, eq, isNull, ne, sql } from 'drizzle-orm';
import {
  type LeadRow,
  newAgentKey,
  preparing,
  type RepoRow,
  requireLead,
  requireOrchestrator,
} from '../agents.ts';
import { DEFAULT_PERMISSIONS, github } from '../github/api.ts';
import {
  couldNotConfirmMessage,
  notProtectedMessage,
  repoProtection,
} from '../github/protection.ts';
import { cards, issueLinks, leads, messages, repos } from '../schema.ts';
import { type CardRow, repoIsLive, requireCard, requireTeam } from '../scopes.ts';

const FEATURE = /^[a-z0-9][a-z0-9-]{0,40}$/;
type Scope = Pick<Ctx, 'actor' | 'db'>;
type LeadAgent = { leadId: string; key: string };

/** The lead without its key hash: what the change log keeps. */
const publicLead = (row: LeadRow) => {
  const { keyHash: _k, ...rest } = row;
  return snapshot(rest);
};

/** Agents never touch a held card; a lead that is not active (parked) is gone to its caller. */
async function activeLead(ctx: Scope, agent: LeadAgent) {
  const found = await requireLead(ctx as Ctx, agent.leadId, agent.key);
  if (found.lead.state !== 'active' || found.card.held) throw notFound('Lead');
  return found;
}

/** An active lead whose repo its team still holds through a live installation (token, PR). */
async function workingLead(ctx: Scope, agent: LeadAgent) {
  const found = await activeLead(ctx, agent);
  if (!(await repoIsLive(ctx.db, found.repo.id, found.lead.teamId))) throw notFound('Lead');
  return found;
}

async function recordCard(ctx: Ctx, before: CardRow, after: CardRow, summary: string) {
  await ctx.record({
    entity: 'card',
    entityId: after.id,
    kind: 'update',
    summary,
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

async function recordLead(ctx: Ctx, before: LeadRow | null, after: LeadRow, summary: string) {
  await ctx.record({
    entity: 'lead',
    entityId: after.id,
    kind: before ? 'update' : 'create',
    summary,
    showId: after.teamId,
    teamId: after.teamId,
    before: before ? publicLead(before) : null,
    after: publicLead(after),
  });
  ctx.publish(scopeTopic('team', after.teamId), {
    type: 'invalidate',
    entity: 'lead',
    id: after.id,
  });
}

const labelOf = (feature: string) => `lead:${feature}`;

async function registerContext(
  ctx: Scope,
  input: {
    orchestrator: { orchestratorId: string; key: string };
    cardId: string;
    feature: string;
    prNumber?: number | undefined;
  },
) {
  if (!FEATURE.test(input.feature))
    throw badRequest('The feature must be lowercase letters, digits and dashes (at most 41).');
  const orchestrator = await requireOrchestrator(
    ctx as Ctx,
    input.orchestrator.orchestratorId,
    input.orchestrator.key,
  );
  const card = await requireCard(ctx, input.cardId, 'write');
  if (card.teamId !== orchestrator.teamId || card.held) throw notFound('Card');
  if (card.lane !== 'starting' || card.orchestratorId !== orchestrator.id)
    throw badRequest('Register a lead only for a card this orchestrator claimed (lane starting).');
  if (card.leadId) throw conflict('This card already has a lead.');
  if (input.prNumber != null && (card.source !== 'pr' || card.sourceNumber !== input.prNumber))
    throw badRequest('Adopting a pull request needs the card that is that pull request.');
  const [repo] = await ctx.db.select().from(repos).where(eq(repos.id, card.repoId));
  if (!repo || !(await repoIsLive(ctx.db, repo.id, card.teamId))) throw notFound('Repository');
  return { orchestrator, card, repo };
}

defineOp({
  name: 'leads.register',
  description:
    'Orchestrator: register the lead agent for a card it claimed (cardId, lane starting). feature names the work (lowercase, digits, dashes) and becomes the GitHub label lead:<feature>. With prNumber the lead adopts that existing pull request (the card must be that pull request). Returns leadId and a key, shown once: the lead sends both on every lead call.',
  kind: 'write',
  surfaces: ['web', 'mcp'],
  async prepare(actor, input) {
    const { repo } = await registerContext(preparing(actor), input);
    const label = labelOf(input.feature);
    await github().ensureLabel(repo.installationId, repo.fullName, label);
    if (input.prNumber != null)
      await github().addLabels(repo.installationId, repo.fullName, input.prNumber, [label]);
    return null;
  },
  async run(ctx, input) {
    const { orchestrator, card, repo } = await registerContext(ctx, input);
    const label = labelOf(input.feature);
    // One registration per label and repo at a time.
    await ctx.db.execute(
      sql`select pg_advisory_xact_lock(hashtext(${`lead:${repo.id}:${label}`}))`,
    );
    const [taken] = await ctx.db
      .select({ id: leads.id })
      .from(leads)
      .innerJoin(cards, eq(cards.id, leads.cardId))
      .where(and(eq(cards.repoId, repo.id), eq(leads.label, label), ne(leads.state, 'retired')));
    if (taken) throw conflict(`The label ${label} is already in use in ${repo.fullName}.`);
    const { key, hash } = newAgentKey();
    const id = newId('lead');
    const now = new Date();
    const [lead] = await ctx.db
      .insert(leads)
      .values({
        id,
        teamId: card.teamId,
        userId: ctx.actor.user.id,
        cardId: card.id,
        feature: input.feature,
        label,
        branch: input.branch,
        prNumber: input.prNumber ?? null,
        adopted: input.prNumber != null,
        keyHash: hash,
        host: input.host,
        tmuxSession: input.tmuxSession,
        lastSeenAt: now,
      })
      .returning();
    // Adopting an existing pull request skips straight to building, as attachPr would.
    const [after] = await ctx.db
      .update(cards)
      .set({
        leadId: id,
        orchestratorId: orchestrator.id,
        ...(input.prNumber != null ? { lane: 'building' as const } : {}),
        updatedAt: now,
      })
      .where(
        and(
          eq(cards.id, card.id),
          eq(cards.lane, 'starting'),
          isNull(cards.leadId),
          eq(cards.orchestratorId, orchestrator.id),
        ),
      )
      .returning();
    // The transaction rolls back the lead insert.
    if (!after) throw conflict('This card was taken or moved meanwhile; read it again.');
    if (card.issueNumber != null)
      await ctx.db
        .insert(issueLinks)
        .values({ leadId: id, repoId: repo.id, issueNumber: card.issueNumber })
        .onConflictDoNothing();
    await recordLead(ctx, null, lead!, `Registered lead ${label}`);
    await recordCard(ctx, card, after, `Lead ${label} took card ${card.title}`);
    return { leadId: id, key, label };
  },
});

async function attachContext(ctx: Scope, lead: LeadAgent) {
  const found = await workingLead(ctx, lead);
  if (found.card.lane !== 'starting')
    throw badRequest('A pull request attaches while the card is starting.');
  return found;
}

defineOp({
  name: 'leads.attachPr',
  description:
    'Lead: attach the draft pull request (prNumber) to the card; the card moves from starting to building and the PR gets the lead label.',
  kind: 'write',
  surfaces: ['web', 'mcp'],
  async prepare(actor, { lead, prNumber }) {
    const { lead: row, repo } = await attachContext(preparing(actor), lead);
    await github().addLabels(repo.installationId, repo.fullName, prNumber, [row.label]);
    return null;
  },
  async run(ctx, { lead, prNumber }) {
    const { lead: before, card } = await attachContext(ctx, lead);
    const now = new Date();
    const [after] = await ctx.db
      .update(leads)
      .set({ prNumber })
      .where(eq(leads.id, before.id))
      .returning();
    const [moved] = await ctx.db
      .update(cards)
      .set({ lane: 'building', prevLane: null, blockedReason: null, updatedAt: now })
      .where(and(eq(cards.id, card.id), eq(cards.lane, 'starting')))
      .returning();
    if (!moved) throw conflict('The card moved meanwhile; read it again.');
    await recordLead(ctx, before, after!, `Attached pull request #${prNumber}`);
    await recordCard(ctx, card, moved, `Card ${card.title} is building`);
    return { ok: true as const };
  },
});

defineOp({
  name: 'leads.heartbeat',
  description: 'Lead: tell the service this lead is alive (leadId and key from leads_register).',
  kind: 'write',
  surfaces: ['web', 'mcp'],
  async run(ctx, { lead }) {
    await activeLead(ctx, lead);
    return { ok: true as const };
  },
});

defineOp({
  name: 'leads.deregister',
  description:
    'Lead: leave once the card is merged or closed. The lead stops working and its label is free again.',
  kind: 'write',
  surfaces: ['web', 'mcp'],
  async run(ctx, { lead }) {
    const { lead: before, card } = await requireLead(ctx, lead.leadId, lead.key);
    if (card.lane !== 'merged' && card.lane !== 'closed')
      throw badRequest('A lead may leave once its card is merged or closed.');
    const [after] = await ctx.db
      .update(leads)
      .set({ state: 'retired' })
      .where(eq(leads.id, before.id))
      .returning();
    await recordLead(ctx, before, after!, `Lead ${before.label} left`);
    return { ok: true as const };
  },
});

defineOp({
  name: 'leads.remove',
  description:
    'A person removes a lead from the board: the lead is retired and told to stop, and its card goes back to requested or is closed.',
  kind: 'write',
  surfaces: ['web'],
  async run(ctx, { leadId, moveCardTo }) {
    const [row] = await ctx.db
      .select({ lead: leads, card: cards, repo: repos })
      .from(leads)
      .innerJoin(cards, eq(cards.id, leads.cardId))
      .innerJoin(repos, eq(repos.id, cards.repoId))
      .where(eq(leads.id, leadId));
    if (!row || row.lead.state === 'retired') throw notFound('Lead');
    await requireTeam(ctx, row.lead.teamId, 'manage').catch((e) => {
      throw e.code === 'forbidden' ? notFound('Lead') : e;
    });
    const { lead, card, repo } = row;
    if (moveCardTo === 'requested' && (card.lane === 'merged' || card.lane === 'closed'))
      throw badRequest(`A ${card.lane} card cannot go back to requested; close it instead.`);
    const [after] = await ctx.db
      .update(leads)
      .set({ state: 'retired' })
      .where(eq(leads.id, lead.id))
      .returning();
    const [msg] = await ctx.db
      .insert(messages)
      .values({
        id: newId('msg'),
        teamId: lead.teamId,
        target: 'lead',
        leadId: lead.id,
        cardId: card.id,
        kind: 'stop',
        state: 'pending',
        repoFullName: repo.fullName,
        number: card.sourceNumber ?? card.issueNumber ?? lead.prNumber ?? 0,
        url: '',
        authorLogin: ctx.actor.user.name,
        authorAssociation: 'MEMBER',
        body: 'A person removed this lead from the board. Stop working.',
      })
      .returning();
    const [moved] = await ctx.db
      .update(cards)
      .set({
        lane: moveCardTo,
        leadId: null,
        orchestratorId: moveCardTo === 'requested' ? null : card.orchestratorId,
        prevLane: null,
        blockedReason: null,
        updatedAt: new Date(),
      })
      .where(eq(cards.id, card.id))
      .returning();
    await recordLead(ctx, lead, after!, `Removed lead ${lead.label}`);
    await ctx.record({
      entity: 'message',
      entityId: msg!.id,
      kind: 'create',
      summary: `Told lead ${lead.label} to stop`,
      showId: lead.teamId,
      teamId: lead.teamId,
      before: null,
      after: snapshot(msg),
    });
    await recordCard(
      ctx,
      card,
      moved!,
      `Card ${card.title} is ${moveCardTo} after its lead was removed`,
    );
    ctx.publish(scopeTopic('lead', lead.id), {
      type: 'invalidate',
      entity: 'message',
      id: msg!.id,
    });
    if (moveCardTo === 'requested') {
      // So a waiting orchestrator notices the requeued card.
      const [request] = await ctx.db
        .insert(messages)
        .values({
          id: newId('msg'),
          teamId: lead.teamId,
          target: 'orchestrator',
          cardId: card.id,
          kind: 'new_request',
          state: 'pending',
          repoFullName: repo.fullName,
          number: card.sourceNumber ?? card.issueNumber ?? 0,
          url: '',
          authorLogin: ctx.actor.user.name,
          authorAssociation: 'MEMBER',
          body: `${card.title}\n\n${card.body}`.trim(),
        })
        .returning();
      await ctx.record({
        entity: 'message',
        entityId: request!.id,
        kind: 'create',
        summary: `Requeued request: ${card.title}`,
        showId: lead.teamId,
        teamId: lead.teamId,
        before: null,
        after: snapshot(request),
      });
      ctx.publish(scopeTopic('orchestrator', lead.teamId), {
        type: 'invalidate',
        entity: 'message',
        id: request!.id,
      });
    }
    return { ok: true as const };
  },
});

defineOp({
  name: 'github.token',
  description:
    'Lead: a GitHub token for this lead’s repository only (leadId and key from leads_register), valid about an hour. Use it for git and the GitHub API; ask again when it expires. Never write it to a file or a log.',
  kind: 'read',
  surfaces: ['mcp'],
  async prepare(actor, { lead }) {
    const { repo } = await workingLead(preparing(actor), lead);
    return tokenFor(repo);
  },
  async run(ctx, { lead }, prepared) {
    const { repo } = await workingLead(ctx, lead);
    if (repo.fullName !== prepared.repoFullName) throw notFound('Lead');
    return prepared;
  },
});

async function tokenFor(repo: RepoRow) {
  const protection = await repoProtection(repo);
  if (!protection.protected)
    throw forbidden(
      protection.unknown
        ? couldNotConfirmMessage(repo.fullName, protection.reason)
        : notProtectedMessage(repo.fullName, protection.reason),
    );
  const { token, expiresAt } = await github().installationToken(
    repo.installationId,
    repo.fullName,
    DEFAULT_PERMISSIONS,
  );
  return { token, expiresAt, repoFullName: repo.fullName };
}
