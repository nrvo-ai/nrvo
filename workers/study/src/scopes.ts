// Study's tenancy on Workers: teams (one hidden personal team per user, plus shared ones) and
// spaces. Team owners and admins manage a team's spaces; members read and write them. Missing
// access answers not_found, as everywhere.
//
// In the account object, a caller's role in a team is read from team_members (requireTeam). In a
// space object, it is the role the router read for this call (`ctx.role`), never cached here, and
// it says nothing about any other space (requireSpace).

import { teamMembers } from '@nrvo/host';
import {
  type AccessLevel,
  atLeast,
  forbidden,
  notFound,
  registerScopeKind,
  requireScope,
  type ScopeCtx,
  type TeamRole,
} from '@nrvo/kernel';
import { and, eq } from 'drizzle-orm';
import { currentObject } from './objects/current.ts';
import { type SpaceRow, spaces } from './schema/space.ts';

export type { TeamRole };

export const accessOf = (role: TeamRole | null): AccessLevel | null =>
  role === 'owner' || role === 'admin' ? 'manage' : role ? 'write' : null;

/** The caller's role in team `teamId` (account object only); a superadmin acts as admin. */
export async function teamRole(ctx: ScopeCtx, teamId: string): Promise<TeamRole | null> {
  const [row] = await ctx.db
    .select({ role: teamMembers.role })
    .from(teamMembers)
    .where(and(eq(teamMembers.teamId, teamId), eq(teamMembers.userId, ctx.actor.user.id)));
  if (row) return row.role;
  return ctx.actor.user.isSuperadmin ? 'admin' : null;
}

/** The caller's role in a team they may use at level `need` (account object only). */
export async function requireTeam(
  ctx: ScopeCtx,
  teamId: string,
  need: AccessLevel,
): Promise<TeamRole> {
  if (ctx.actor.device) throw forbidden();
  const role = await teamRole(ctx, teamId);
  const have = accessOf(role);
  if (!have) throw notFound('Team');
  if (!atLeast(have, need)) throw forbidden('This needs the admin role.');
  return role!;
}

// A space object holds one space: the scope exists when the call reached that space's object and
// its row is there.
registerScopeKind<SpaceRow>('space', {
  label: 'Space',
  async resolve(ctx, id) {
    if (currentObject().self?.id !== id) return null;
    const [space] = await ctx.db.select().from(spaces).where(eq(spaces.id, id));
    return space
      ? { teamId: space.teamId, parent: { kind: 'team', id: space.teamId }, row: space }
      : null;
  },
  async access(ctx) {
    if (ctx.actor.device) return null;
    return accessOf(ctx.role);
  },
  denied: (need) =>
    need === 'manage' ? 'Only the space’s team owners and admins can do this.' : 'No access.',
});

// A team object holds one team's shared wiki: the scope exists when the call reached that team's
// object. Every member reads and writes the team wiki (Postgres Study's requireTeamMember); the
// router already answered not_found to anyone with no role in the team.
registerScopeKind('team', {
  label: 'Team',
  async resolve(_ctx, id) {
    const self = currentObject().self;
    return self?.kind === 'team' && self.id === id
      ? { teamId: id, parent: null, row: { id } }
      : null;
  },
  async access(ctx) {
    if (ctx.actor.device) return null;
    return ctx.role ? 'write' : null;
  },
  denied: () => 'No access.',
});

/** The caller may read and write team `teamId`'s shared wiki (team objects only). */
export async function requireTeamWiki(ctx: ScopeCtx, teamId: string): Promise<void> {
  await requireScope(ctx, { kind: 'team', id: teamId }, 'write');
}

/** The space this object holds, if the caller may use it at level `need` (space objects only). */
export async function requireSpace(
  ctx: ScopeCtx,
  spaceId: string,
  need: AccessLevel,
): Promise<{ space: SpaceRow; access: AccessLevel }> {
  const { info, access } = await requireScope<SpaceRow>(ctx, { kind: 'space', id: spaceId }, need);
  return { space: info.row, access };
}
