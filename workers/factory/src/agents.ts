// Agent keys. One person's agents all sign in as that person, so each orchestrator and each lead
// holds its own app-level key; the key (not the sign-in) says which agent is calling. Only the
// key's SHA-256 is stored. Every failure answers not_found, so a wrong id, key or team looks alike.
// Orchestrators and leads live in their team's object: these checks read only its database.

import { timingSafeEqual } from 'node:crypto';
import { type Actor, newSecret, notFound, type ScopeCtx, sha256 } from '@nrvo/kernel';
import { and, eq, isNull } from 'drizzle-orm';
import { currentObject } from './objects/current.ts';
import { accountObject } from './objects/stubs.ts';
import { cards, leads, orchestrators, repos } from './schema.ts';
import { type CardRow, requireTeam, type TeamInstallation } from './scopes.ts';

export type OrchestratorRow = typeof orchestrators.$inferSelect;
export type LeadRow = typeof leads.$inferSelect;
export type RepoRow = typeof repos.$inferSelect;

/** An op context or a `preparing` one: who asks, with which role, in which database. */
type Scope = ScopeCtx & { preparing?: true };

export function newAgentKey(): { key: string; hash: string } {
  const key = newSecret('fak');
  return { key, hash: sha256(key) };
}

function keyMatches(hash: string, key: string): boolean {
  const a = Buffer.from(hash);
  const b = Buffer.from(sha256(key));
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * The caller's active orchestrator `orchestratorId` when `key` is its key; bumps lastSeenAt
 * (inside the op's transaction only, never from `prepare`).
 */
export async function requireOrchestrator(
  ctx: Scope,
  orchestratorId: string,
  key: string,
): Promise<OrchestratorRow> {
  const [row] = await ctx.db
    .select()
    .from(orchestrators)
    .where(eq(orchestrators.id, orchestratorId));
  if (!row || row.retiredAt || row.userId !== ctx.actor.user.id || !keyMatches(row.keyHash, key))
    throw notFound('Orchestrator');
  await requireTeam(ctx, row.teamId, 'write').catch(() => {
    throw notFound('Orchestrator');
  });
  if (ctx.preparing) return row;
  const lastSeenAt = new Date();
  await ctx.db.update(orchestrators).set({ lastSeenAt }).where(eq(orchestrators.id, row.id));
  return { ...row, lastSeenAt };
}

/**
 * The active lead `leadId` when `key` is its key, with its card and repo; bumps lastSeenAt
 * (inside the op's transaction only). `allowRetired` is for the inbox only, where a removed lead
 * reads its stop message.
 */
export async function requireLead(
  ctx: Scope,
  leadId: string,
  key: string,
  opts: { allowRetired?: boolean } = {},
): Promise<{ lead: LeadRow; card: CardRow; repo: RepoRow }> {
  const [row] = await ctx.db
    .select({ lead: leads, card: cards, repo: repos })
    .from(leads)
    .innerJoin(cards, eq(cards.id, leads.cardId))
    .innerJoin(repos, eq(repos.id, cards.repoId))
    .where(eq(leads.id, leadId));
  if (
    !row ||
    (row.lead.state === 'retired' && !opts.allowRetired) ||
    row.lead.userId !== ctx.actor.user.id ||
    !keyMatches(row.lead.keyHash, key)
  )
    throw notFound('Lead');
  await requireTeam(ctx, row.lead.teamId, 'write').catch(() => {
    throw notFound('Lead');
  });
  if (ctx.preparing) return row;
  const lastSeenAt = new Date();
  await ctx.db.update(leads).set({ lastSeenAt }).where(eq(leads.id, row.lead.id));
  return { ...row, lead: { ...row.lead, lastSeenAt } };
}

export const activeOrchestrators = (teamId: string) =>
  and(eq(orchestrators.teamId, teamId), isNull(orchestrators.retiredAt));

/**
 * What an op's `prepare` authorizes with: the actor, the caller's role and the database of the
 * object the call runs in, outside any transaction (the op's `run` authorizes again inside its
 * own). Reads only: nothing written here would be rolled back.
 */
export const preparing = (actor: Actor): Scope => {
  const { db, role } = currentObject();
  return { actor, db, role, preparing: true };
};

/**
 * The installations team `teamId` claimed, from the account object (an RPC: `prepare` only).
 * `run` checks repos against what `prepare` passed it.
 */
export async function teamInstallations(teamId: string): Promise<TeamInstallation[]> {
  const rows = await accountObject(currentObject().env).installationsOf(teamId);
  return rows.map((i) => ({ id: i.id, suspended: i.suspended }));
}
