// Agent keys. One person's agents all sign in as that person, so each orchestrator and each lead
// holds its own app-level key; the key (not the sign-in) says which agent is calling. Only the
// key's SHA-256 is stored. Every failure answers not_found, so a wrong id, key or team looks alike.

import { timingSafeEqual } from 'node:crypto';
import { type Actor, type Ctx, newSecret, notFound, sha256 } from '@nrvo/kernel-pg';
import { and, eq, isNull } from 'drizzle-orm';
import { db } from './db.ts';
import { cards, leads, orchestrators, repos } from './schema.ts';
import { type CardRow, requireTeam } from './scopes.ts';

export type OrchestratorRow = typeof orchestrators.$inferSelect;
export type LeadRow = typeof leads.$inferSelect;
export type RepoRow = typeof repos.$inferSelect;

export function newAgentKey(): { key: string; hash: string } {
  const key = newSecret('fak');
  return { key, hash: sha256(key) };
}

function keyMatches(hash: string, key: string): boolean {
  const a = Buffer.from(hash);
  const b = Buffer.from(sha256(key));
  return a.length === b.length && timingSafeEqual(a, b);
}

/** The caller's active orchestrator `orchestratorId` when `key` is its key; bumps lastSeenAt. */
export async function requireOrchestrator(
  ctx: Ctx,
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
  const lastSeenAt = new Date();
  await ctx.db.update(orchestrators).set({ lastSeenAt }).where(eq(orchestrators.id, row.id));
  return { ...row, lastSeenAt };
}

/**
 * The active lead `leadId` when `key` is its key, with its card and repo; bumps lastSeenAt.
 * `allowRetired` is for the inbox only, where a removed lead reads its stop message.
 */
export async function requireLead(
  ctx: Ctx,
  leadId: string,
  key: string,
  opts: { allowRetired?: boolean } = {},
): Promise<{ lead: LeadRow; card: CardRow; repo: RepoRow }> {
  const [row] = await ctx.db
    .select({ lead: leads, card: cards, repo: repos })
    .from(leads)
    .innerJoin(cards, eq(cards.id, leads.cardId))
    .innerJoin(repos, eq(repos.id, cards.repoId))
    .where(and(eq(leads.id, leadId)));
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
  const lastSeenAt = new Date();
  await ctx.db.update(leads).set({ lastSeenAt }).where(eq(leads.id, row.lead.id));
  return { ...row, lead: { ...row.lead, lastSeenAt } };
}

export const activeOrchestrators = (teamId: string) =>
  and(eq(orchestrators.teamId, teamId), isNull(orchestrators.retiredAt));

/**
 * What an op's `prepare` authorizes with: the actor and the pooled database, outside any
 * transaction (the op's `run` authorizes again inside its own).
 */
export const preparing = (actor: Actor): Ctx => ({ actor, db }) as unknown as Ctx;
