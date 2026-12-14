// Factory's tenancy: teams (one hidden personal team per user, plus shared ones) and cards. Team
// owners and admins manage (`manage`: approve held messages, claim installations, retire leads);
// members read and write (create cards, run orchestrators). Missing access answers not_found.

import {
  type AccessLevel,
  type Ctx,
  forbidden,
  notFound,
  registerScopeKind,
  requireScope,
  type ScopeCtx,
  teamMembers,
  teams,
} from '@nrvo/kernel-pg';
import { and, eq } from 'drizzle-orm';
import type { Db } from './db.ts';
import { cards, installations, repos } from './schema.ts';

export type TeamRole = 'owner' | 'admin' | 'member';
export type CardRow = typeof cards.$inferSelect;

export async function teamRole(ctx: ScopeCtx, teamId: string): Promise<TeamRole | null> {
  const [row] = await ctx.db
    .select({ role: teamMembers.role })
    .from(teamMembers)
    .where(and(eq(teamMembers.teamId, teamId), eq(teamMembers.userId, ctx.actor.user.id)));
  if (row) return row.role;
  return ctx.actor.user.isSuperadmin ? 'admin' : null;
}

export const accessOf = (role: TeamRole | null): AccessLevel | null =>
  role === 'owner' || role === 'admin' ? 'manage' : role ? 'write' : null;

registerScopeKind<{ id: string }>('team', {
  label: 'Team',
  async resolve(ctx, id) {
    const [team] = await ctx.db.select({ id: teams.id }).from(teams).where(eq(teams.id, id));
    return team ? { teamId: team.id, parent: null, row: team } : null;
  },
  async access(ctx, { row }) {
    if (ctx.actor.device) return null;
    return accessOf(await teamRole(ctx, row.id));
  },
  denied: (need) => `This needs the ${need === 'manage' ? 'admin' : 'member'} role.`,
});

registerScopeKind<CardRow>('card', {
  label: 'Card',
  async resolve(ctx, id) {
    const [card] = await ctx.db.select().from(cards).where(eq(cards.id, id));
    return card
      ? { teamId: card.teamId, parent: { kind: 'team', id: card.teamId }, row: card }
      : null;
  },
  async access(ctx, { row }) {
    if (ctx.actor.device) return null;
    return accessOf(await teamRole(ctx, row.teamId));
  },
  denied: (need) =>
    need === 'manage' ? 'Only the team’s owners and admins can do this.' : 'No access.',
});

/** The caller's role in a team they may use at level `need`; otherwise not_found or forbidden. */
export async function requireTeam(
  ctx: ScopeCtx,
  teamId: string,
  need: AccessLevel,
): Promise<{ teamId: string; role: TeamRole }> {
  if (ctx.actor.device) throw forbidden();
  const role = await teamRole(ctx, teamId);
  const have = accessOf(role);
  if (!have) throw notFound('Team');
  const rank = { read: 1, write: 2, manage: 3 } as const;
  if (rank[have] < rank[need]) throw forbidden('This needs the admin role.');
  return { teamId, role: role! };
}

/** A card the actor may access (missing access answers not_found). */
export async function requireCard(
  ctx: ScopeCtx,
  cardId: string,
  need: AccessLevel,
): Promise<CardRow> {
  const { info } = await requireScope<CardRow>(ctx as Ctx, { kind: 'card', id: cardId }, need);
  return info.row;
}

/** The team that claimed the installation a repo belongs to (null: unknown repo or unclaimed). */
export async function teamOfRepo(db: Db | Ctx['db'], repoId: string): Promise<string | null> {
  const [row] = await (db as Db)
    .select({ teamId: installations.teamId })
    .from(repos)
    .innerJoin(installations, eq(installations.id, repos.installationId))
    .where(eq(repos.id, repoId));
  return row?.teamId ?? null;
}

/**
 * Whether a repo still belongs to an installation `teamId` claimed and GitHub has not suspended.
 * A reinstall can move a repo to another team's installation: what was granted on it stops.
 */
export async function repoIsLive(db: Db | Ctx['db'], repoId: string, teamId: string) {
  const [row] = await (db as Db)
    .select({ teamId: installations.teamId, suspended: installations.suspended })
    .from(repos)
    .innerJoin(installations, eq(installations.id, repos.installationId))
    .where(eq(repos.id, repoId));
  return Boolean(row && row.teamId === teamId && !row.suspended);
}
