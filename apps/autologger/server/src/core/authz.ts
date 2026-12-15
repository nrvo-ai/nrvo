// Authorization. All checks are explicit calls from op implementations.
//
//   team owner/admin  → 'manage' on every show of the team
//   team member       → 'write' or 'read' on shows they hold a grant for, nothing else
//   superadmin        → 'manage' everywhere
//   companion device  → limited to its own show, never above 'write'
//
// Missing access answers not_found so ids of other teams' data are not confirmed.
//
// These are AutoLogger's scope kinds (team, show, session), registered with the kernel so modules
// can authorize with requireScope; requireShow and requireSession are thin wrappers over it.

import type { ShowAccess, TeamRole } from '@autologger/contract';
import {
  type AccessLevel,
  type Actor,
  type Ctx,
  canReadScope,
  forbidden,
  notFound,
  registerScopeKind,
  requireScope,
  type ScopeCtx,
} from '@nrvo/kernel-pg';
import { and, eq, inArray, or, type SQL, sql } from 'drizzle-orm';
import { db, schema } from '../db/client.ts';

const { teamMembers, teams, shows, showGrants, sessions } = schema;

const ROLE_RANK: Record<TeamRole, number> = { member: 1, admin: 2, owner: 3 };

export async function teamRole(ctx: ScopeCtx, teamId: string): Promise<TeamRole | null> {
  const [row] = await ctx.db
    .select({ role: teamMembers.role })
    .from(teamMembers)
    .where(and(eq(teamMembers.teamId, teamId), eq(teamMembers.userId, ctx.actor.user.id)));
  if (row) return row.role;
  return ctx.actor.user.isSuperadmin ? 'admin' : null;
}

export async function requireTeamRole(ctx: Ctx, teamId: string, min: TeamRole): Promise<TeamRole> {
  if (ctx.actor.device) throw forbidden();
  const role = await teamRole(ctx, teamId);
  if (!role) throw notFound('Team');
  if (ROLE_RANK[role] < ROLE_RANK[min]) throw forbidden(`This needs the ${min} role.`);
  return role;
}

export type ShowRow = typeof shows.$inferSelect;
export type SessionRow = typeof sessions.$inferSelect;

export async function showAccess(ctx: ScopeCtx, show: ShowRow): Promise<ShowAccess | null> {
  let access: ShowAccess | null = null;
  if (ctx.actor.user.isSuperadmin) access = 'manage';
  else {
    const [m] = await ctx.db
      .select({ role: teamMembers.role })
      .from(teamMembers)
      .where(and(eq(teamMembers.teamId, show.teamId), eq(teamMembers.userId, ctx.actor.user.id)));
    if (m && (m.role === 'owner' || m.role === 'admin')) access = 'manage';
    else if (m) {
      const [g] = await ctx.db
        .select({ canWrite: showGrants.canWrite })
        .from(showGrants)
        .where(and(eq(showGrants.showId, show.id), eq(showGrants.userId, ctx.actor.user.id)));
      if (g) access = g.canWrite ? 'write' : 'read';
    }
  }
  if (ctx.actor.device) {
    if (ctx.actor.device.showId !== show.id) return null;
    if (access === 'manage') access = 'write';
  }
  return access;
}

const showDenied = (need: AccessLevel) =>
  need === 'manage'
    ? 'Only team owners and admins can do this.'
    : 'You have read-only access to this show.';

registerScopeKind<ShowRow>('show', {
  label: 'Show',
  async resolve(ctx, id) {
    const [show] = await ctx.db.select().from(shows).where(eq(shows.id, id));
    return show
      ? { teamId: show.teamId, parent: { kind: 'team', id: show.teamId }, row: show }
      : null;
  },
  access: (ctx, { row }) => showAccess(ctx, row),
  denied: showDenied,
});

registerScopeKind<{ session: SessionRow; show: ShowRow }>('session', {
  label: 'Session',
  async resolve(ctx, id) {
    const [row] = await ctx.db
      .select({ session: sessions, show: shows })
      .from(sessions)
      .innerJoin(shows, eq(shows.id, sessions.showId))
      .where(eq(sessions.id, id));
    return row ? { teamId: row.show.teamId, parent: { kind: 'show', id: row.show.id }, row } : null;
  },
  access: (ctx, { row }) => showAccess(ctx, row.show),
  denied: showDenied,
});

registerScopeKind<{ id: string }>('team', {
  label: 'Team',
  async resolve(ctx, id) {
    const [team] = await ctx.db.select({ id: teams.id }).from(teams).where(eq(teams.id, id));
    return team ? { teamId: team.id, parent: null, row: team } : null;
  },
  // Owners and admins manage the team's data; members read and write team-level content (the
  // team wiki). Devices never act on a team.
  async access(ctx, { row }) {
    if (ctx.actor.device) return null;
    const role = await teamRole(ctx, row.id);
    return role === 'owner' || role === 'admin' ? 'manage' : role ? 'write' : null;
  },
  denied: (need) => `This needs the ${need === 'manage' ? 'admin' : 'member'} role.`,
});

export async function requireShow(
  ctx: Ctx,
  showId: string,
  need: ShowAccess,
): Promise<{ show: ShowRow; access: ShowAccess }> {
  const { info, access } = await requireScope<ShowRow>(ctx, { kind: 'show', id: showId }, need);
  return { show: info.row, access };
}

export async function requireSession(
  ctx: Ctx,
  sessionId: string,
  need: ShowAccess,
  /**
   * Row-lock the session for the rest of the transaction: 'share' for writes that read its clock
   * (event times), 'update' for writes that change it, so the two serialise.
   */
  lock?: 'share' | 'update',
): Promise<{ session: SessionRow; show: ShowRow; access: ShowAccess }> {
  const query = ctx.db.select().from(sessions).where(eq(sessions.id, sessionId));
  const [session] = lock ? await query.for(lock) : await query;
  if (!session) throw notFound('Session');
  try {
    const { show, access } = await requireShow(ctx, session.showId, need);
    return { session, show, access };
  } catch (e) {
    if ((e as { code?: string }).code === 'not_found') throw notFound('Session');
    throw e;
  }
}

/**
 * Access check outside an op (WebSocket handshakes and re-checks): true when the actor can read
 * the session. The checks above only use ctx.actor and ctx.db, so no op context is needed.
 */
export async function canReadSession(actor: Actor, sessionId: string): Promise<boolean> {
  return (await sessionAccess(actor, sessionId)) !== null;
}

/** The actor's access to a session's show outside an op, or null when they cannot read it. */
export async function sessionAccess(actor: Actor, sessionId: string): Promise<ShowAccess | null> {
  return db.transaction(async (tx) => {
    const ctx = { actor, db: tx } as Pick<Ctx, 'actor' | 'db'> as Ctx;
    return requireSession(ctx, sessionId, 'read').then(
      (r) => r.access,
      () => null,
    );
  });
}

/** Like canReadSession, for a show (the show WebSocket). */
export function canReadShow(actor: Actor, showId: string): Promise<boolean> {
  return canReadScope(actor, { kind: 'show', id: showId });
}

/**
 * SQL condition selecting the shows the actor can read; pass the show id column to filter on.
 * Used by list and search queries.
 */
export function readableShowCondition(
  ctx: Ctx,
  showIdCol: SQL.Aliased | typeof shows.id | typeof sessions.showId | SQL,
): SQL {
  if (ctx.actor.device) return sql`${showIdCol} = ${ctx.actor.device.showId}`;
  if (ctx.actor.user.isSuperadmin) return sql`true`;
  const uid = ctx.actor.user.id;
  return sql`${showIdCol} in (
    select s.id from shows s join team_members m on m.team_id = s.team_id and m.user_id = ${uid}
      where m.role in ('owner','admin')
    union
    select g.show_id from show_grants g
      join shows s2 on s2.id = g.show_id
      join team_members m2 on m2.team_id = s2.team_id and m2.user_id = ${uid}
      where g.user_id = ${uid}
  )`;
}

/**
 * SQL condition selecting the teams the actor is a member of (any role); pass the team id column.
 * Team-level data (the team wiki) is readable by every member.
 */
export function memberTeamCondition(ctx: Ctx, teamIdCol: SQL | typeof teamMembers.teamId): SQL {
  if (ctx.actor.device) return sql`false`;
  if (ctx.actor.user.isSuperadmin) return sql`true`;
  return sql`${teamIdCol} in (select team_id from team_members where user_id = ${ctx.actor.user.id})`;
}

/** Access level for many shows at once (for list ops). */
export async function showAccessMap(
  ctx: Ctx,
  showRows: ShowRow[],
): Promise<Map<string, ShowAccess>> {
  const out = new Map<string, ShowAccess>();
  if (showRows.length === 0) return out;
  const teamIds = [...new Set(showRows.map((s) => s.teamId))];
  const roles = await ctx.db
    .select({ teamId: teamMembers.teamId, role: teamMembers.role })
    .from(teamMembers)
    .where(and(eq(teamMembers.userId, ctx.actor.user.id), inArray(teamMembers.teamId, teamIds)));
  const roleByTeam = new Map(roles.map((r) => [r.teamId, r.role]));
  const grants = await ctx.db
    .select({ showId: showGrants.showId, canWrite: showGrants.canWrite })
    .from(showGrants)
    .where(
      and(
        eq(showGrants.userId, ctx.actor.user.id),
        or(...showRows.map((s) => eq(showGrants.showId, s.id))),
      ),
    );
  const grantByShow = new Map(grants.map((g) => [g.showId, g.canWrite]));
  for (const s of showRows) {
    const role = roleByTeam.get(s.teamId);
    let a: ShowAccess | null = null;
    if (ctx.actor.user.isSuperadmin || role === 'owner' || role === 'admin') a = 'manage';
    else if (role && grantByShow.has(s.id)) a = grantByShow.get(s.id) ? 'write' : 'read';
    if (ctx.actor.device)
      a = ctx.actor.device.showId === s.id && a ? (a === 'manage' ? 'write' : a) : null;
    if (a) out.set(s.id, a);
  }
  return out;
}

export function requireSuperadmin(ctx: Ctx): void {
  if (!ctx.actor.user.isSuperadmin || ctx.actor.device)
    throw forbidden('Only instance administrators can do this.');
}
