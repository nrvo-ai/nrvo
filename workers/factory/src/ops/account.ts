// Factory's account ops: who you are, teams and their members, and agent tokens. They run in the
// account object (no `home`), which holds the host's identity tables and Factory's personal
// teams. Membership changes are web-only; agents see only me.get, teams.list and teams.get.

import { apiTokens, mintPat, teamInvites, teamMembers, teams, users } from '@nrvo/host';
import {
  type AccessLevel,
  atLeast,
  badRequest,
  type Ctx,
  conflict,
  type Db,
  defineOp,
  forbidden,
  newId,
  notFound,
} from '@nrvo/kernel';
import { and, asc, eq, isNull } from 'drizzle-orm';
import type { TeamDetail, TeamRole, TeamSummary } from '../contract.ts';
import { personalTeams } from '../schema.ts';

const iso = (d: Date | null) => (d ? d.toISOString() : null);
const normEmail = (e: string) => e.trim().toLowerCase();

/** The caller's role in a team; a superadmin who is not a member acts as admin. */
async function teamRole(ctx: Ctx, teamId: string): Promise<TeamRole | null> {
  const [row] = await ctx.db
    .select({ role: teamMembers.role })
    .from(teamMembers)
    .where(and(eq(teamMembers.teamId, teamId), eq(teamMembers.userId, ctx.actor.user.id)));
  if (row) return row.role;
  return ctx.actor.user.isSuperadmin ? 'admin' : null;
}

/**
 * The caller's role in a team they may use at level `need`; otherwise not_found or forbidden.
 * For account ops (installations.start/list too): team objects use scopes.ts's, on `ctx.role`.
 */
export async function requireTeam(
  ctx: Ctx,
  teamId: string,
  need: AccessLevel,
): Promise<{ teamId: string; role: TeamRole }> {
  if (ctx.actor.device) throw forbidden();
  const role = await teamRole(ctx, teamId);
  if (!role) throw notFound('Team');
  const have: AccessLevel = role === 'member' ? 'write' : 'manage';
  if (!atLeast(have, need)) throw forbidden('This needs the admin role.');
  return { teamId, role };
}

async function teamDetail(db: Db, teamId: string, role: TeamRole): Promise<TeamDetail> {
  const [t] = await db.select().from(teams).where(eq(teams.id, teamId));
  if (!t) throw notFound('Team');
  const [personal] = await db
    .select({ userId: personalTeams.userId })
    .from(personalTeams)
    .where(eq(personalTeams.teamId, teamId));
  const members = await db
    .select({
      userId: users.id,
      email: users.email,
      name: users.name,
      role: teamMembers.role,
      joinedAt: teamMembers.joinedAt,
    })
    .from(teamMembers)
    .innerJoin(users, eq(users.id, teamMembers.userId))
    .where(eq(teamMembers.teamId, teamId))
    .orderBy(asc(users.name));
  const invites = await db.select().from(teamInvites).where(eq(teamInvites.teamId, teamId));
  const canSeeEmails = role !== 'member';
  return {
    id: t.id,
    name: t.name,
    role,
    personal: !!personal,
    createdAt: t.createdAt.toISOString(),
    members: members.map((m) => ({
      userId: m.userId,
      email: canSeeEmails ? m.email : '',
      name: m.name || m.email,
      role: m.role,
      joinedAt: m.joinedAt.toISOString(),
    })),
    invites: canSeeEmails
      ? invites.map((i) => ({ email: i.email, role: i.role, invitedAt: i.invitedAt.toISOString() }))
      : [],
  };
}

defineOp({
  name: 'me.get',
  description:
    'Who you are acting as: your user (id, email, name) and your personal team id (the one-person team where your cards go by default).',
  kind: 'read',
  surfaces: ['web', 'mcp'],
  allowPending: true,
  async run(ctx) {
    const [p] = await ctx.db
      .select({ teamId: personalTeams.teamId })
      .from(personalTeams)
      .where(eq(personalTeams.userId, ctx.actor.user.id));
    const u = ctx.actor.user;
    return {
      user: {
        id: u.id,
        email: u.email,
        name: u.name,
        isSuperadmin: u.isSuperadmin,
        status: u.status,
      },
      personalTeamId: p?.teamId ?? null,
    };
  },
});

defineOp({
  name: 'teams.list',
  description:
    'Your teams with your role (owner, admin, member). `personal` marks your own one-person team.',
  kind: 'read',
  surfaces: ['web', 'mcp'],
  async run(ctx): Promise<TeamSummary[]> {
    const rows = await ctx.db
      .select({
        id: teams.id,
        name: teams.name,
        role: teamMembers.role,
        personal: personalTeams.userId,
      })
      .from(teamMembers)
      .innerJoin(teams, eq(teams.id, teamMembers.teamId))
      .leftJoin(personalTeams, eq(personalTeams.teamId, teams.id))
      .where(eq(teamMembers.userId, ctx.actor.user.id))
      .orderBy(teams.createdAt);
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      role: r.role,
      personal: r.personal !== null,
    }));
  },
});

defineOp({
  name: 'teams.get',
  description:
    'A team (teamId from teams_list) with its members and pending invites. Only owners and admins see other members’ emails and the invites.',
  kind: 'read',
  surfaces: ['web', 'mcp'],
  async run(ctx, { teamId }) {
    const { role } = await requireTeam(ctx, teamId, 'write');
    return teamDetail(ctx.db, teamId, role);
  },
});

defineOp({
  name: 'teams.create',
  description: 'Create a team; you become its owner.',
  kind: 'write',
  surfaces: ['web'],
  async run(ctx, { name }) {
    const id = newId('team');
    await ctx.db.insert(teams).values({ id, name });
    await ctx.db
      .insert(teamMembers)
      .values({ teamId: id, userId: ctx.actor.user.id, role: 'owner' });
    return { id, name, role: 'owner', personal: false };
  },
});

defineOp({
  name: 'teams.rename',
  description: 'Rename a team (owner or admin).',
  kind: 'write',
  surfaces: ['web'],
  async run(ctx, { teamId, name }) {
    const { role } = await requireTeam(ctx, teamId, 'manage');
    await ctx.db.update(teams).set({ name }).where(eq(teams.id, teamId));
    return { id: teamId, name, role, personal: false };
  },
});

defineOp({
  name: 'teams.invite',
  description: 'Invite someone by email. If they already have an account they join immediately.',
  kind: 'write',
  surfaces: ['web'],
  async run(ctx, { teamId, email, role }) {
    const mine = (await requireTeam(ctx, teamId, 'manage')).role;
    const e = normEmail(email);
    const [existing] = await ctx.db.select().from(users).where(eq(users.email, e));
    if (existing) {
      await ctx.db
        .insert(teamMembers)
        .values({ teamId, userId: existing.id, role })
        .onConflictDoNothing();
      // A pending account waits for a superadmin: an invite must not let it in.
      if (existing.status === 'pending' && ctx.actor.user.isSuperadmin)
        await ctx.db.update(users).set({ status: 'active' }).where(eq(users.id, existing.id));
    } else {
      await ctx.db
        .insert(teamInvites)
        .values({ teamId, email: e, role, invitedBy: ctx.actor.user.id })
        .onConflictDoUpdate({ target: [teamInvites.teamId, teamInvites.email], set: { role } });
    }
    return teamDetail(ctx.db, teamId, mine);
  },
});

defineOp({
  name: 'teams.revokeInvite',
  description: 'Cancel a pending invite.',
  kind: 'write',
  surfaces: ['web'],
  async run(ctx, { teamId, email }) {
    const { role } = await requireTeam(ctx, teamId, 'manage');
    await ctx.db
      .delete(teamInvites)
      .where(and(eq(teamInvites.teamId, teamId), eq(teamInvites.email, normEmail(email))));
    return teamDetail(ctx.db, teamId, role);
  },
});

async function memberRole(db: Db, teamId: string, userId: string) {
  const [m] = await db
    .select({ role: teamMembers.role })
    .from(teamMembers)
    .where(and(eq(teamMembers.teamId, teamId), eq(teamMembers.userId, userId)));
  if (!m) throw notFound('Member');
  return m.role;
}

defineOp({
  name: 'teams.setRole',
  description: 'Change a member between admin and member.',
  kind: 'write',
  surfaces: ['web'],
  async run(ctx, { teamId, userId, role }) {
    const mine = (await requireTeam(ctx, teamId, 'manage')).role;
    const theirs = await memberRole(ctx.db, teamId, userId);
    if (theirs === 'owner') throw badRequest('The owner’s role cannot be changed.');
    if (mine === 'admin' && theirs === 'admin' && userId !== ctx.actor.user.id)
      throw forbidden('Only the owner can change another admin.');
    await ctx.db
      .update(teamMembers)
      .set({ role })
      .where(and(eq(teamMembers.teamId, teamId), eq(teamMembers.userId, userId)));
    return teamDetail(ctx.db, teamId, mine);
  },
});

async function removeMembership(db: Db, teamId: string, userId: string) {
  await db
    .delete(teamMembers)
    .where(and(eq(teamMembers.teamId, teamId), eq(teamMembers.userId, userId)));
}

defineOp({
  name: 'teams.removeMember',
  description: 'Remove a member from the team.',
  kind: 'write',
  surfaces: ['web'],
  async run(ctx, { teamId, userId }) {
    const mine = (await requireTeam(ctx, teamId, 'manage')).role;
    const theirs = await memberRole(ctx.db, teamId, userId);
    if (theirs === 'owner') throw badRequest('The owner cannot be removed.');
    if (theirs === 'admin' && mine !== 'owner')
      throw forbidden('Only the owner can remove an admin.');
    await removeMembership(ctx.db, teamId, userId);
    return teamDetail(ctx.db, teamId, mine);
  },
});

defineOp({
  name: 'teams.leave',
  description: 'Leave a team. The owner cannot leave.',
  kind: 'write',
  surfaces: ['web'],
  async run(ctx, { teamId }) {
    const role = await memberRole(ctx.db, teamId, ctx.actor.user.id);
    if (role === 'owner') throw conflict('The owner cannot leave the team.');
    await removeMembership(ctx.db, teamId, ctx.actor.user.id);
    return { left: true as const };
  },
});

defineOp({
  name: 'tokens.list',
  description: 'Your personal access tokens (for connecting an agent). Secrets are never shown.',
  kind: 'read',
  surfaces: ['web'],
  async run(ctx) {
    const rows = await ctx.db
      .select()
      .from(apiTokens)
      .where(
        and(
          eq(apiTokens.userId, ctx.actor.user.id),
          eq(apiTokens.kind, 'pat'),
          isNull(apiTokens.revokedAt),
        ),
      )
      .orderBy(apiTokens.createdAt);
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      createdAt: r.createdAt.toISOString(),
      lastUsedAt: iso(r.lastUsedAt),
    }));
  },
});

defineOp({
  name: 'tokens.create',
  description:
    'Create a personal access token for an agent (Authorization: Bearer <token> on /mcp). The secret is shown once.',
  kind: 'write',
  surfaces: ['web'],
  async run(ctx, input) {
    const { token, row } = await mintPat(ctx.db, { userId: ctx.actor.user.id, name: input.name });
    return {
      token,
      tokenInfo: {
        id: row.id,
        name: row.name,
        createdAt: row.createdAt.toISOString(),
        lastUsedAt: null,
      },
    };
  },
});

defineOp({
  name: 'tokens.revoke',
  description: 'Revoke one of your personal access tokens (tokenId from tokens_list).',
  kind: 'write',
  surfaces: ['web'],
  async run(ctx, input) {
    const rows = await ctx.db
      .update(apiTokens)
      .set({ revokedAt: new Date() })
      .where(
        and(
          eq(apiTokens.id, input.tokenId),
          eq(apiTokens.userId, ctx.actor.user.id),
          isNull(apiTokens.revokedAt),
        ),
      )
      .returning({ id: apiTokens.id });
    if (!rows.length) throw notFound('Token');
    return { revoked: true as const };
  },
});
