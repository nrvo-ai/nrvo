// Factory's account ops: who you are, teams and their members, agent tokens and the change log.
// Membership changes are web-only; agents see only me.get, teams.list and teams.get.

import { mintPat } from '@nrvo/host-node';
import {
  apiTokens,
  badRequest,
  cancelsNewer,
  changes,
  conflict,
  defineOp,
  forbidden,
  newId,
  notFound,
  revertChange,
  teamInvites,
  teamMembers,
  teams,
  users,
} from '@nrvo/kernel-pg';
import { and, asc, desc, eq, isNull, not, sql } from 'drizzle-orm';
import type { TeamDetail, TeamSummary } from '../contract.ts';
import { personalTeams } from '../schema.ts';
import { requireTeam, type TeamRole } from '../scopes.ts';

type Db = Parameters<Parameters<typeof defineOp>[0]['run']>[0]['db'];
const iso = (d: Date | null) => (d ? d.toISOString() : null);
const normEmail = (e: string) => e.trim().toLowerCase();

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

defineOp({
  name: 'changes.list',
  description:
    'Recent changes in a team (newest first): who made each (person or agent), what changed and whether it was undone.',
  kind: 'read',
  surfaces: ['web'],
  async run(ctx, input) {
    await requireTeam(ctx, input.teamId, 'write');
    const rows = await ctx.db
      .select({ c: changes, actorName: users.name })
      .from(changes)
      .leftJoin(users, eq(users.id, changes.actorId))
      .where(eq(changes.teamId, input.teamId))
      .orderBy(desc(changes.at))
      .limit(input.limit);
    return rows.map(({ c, actorName }) => ({
      id: c.id,
      at: c.at.toISOString(),
      op: c.op,
      entity: c.entity,
      entityId: c.entityId,
      kind: c.kind,
      summary: c.summary,
      via: c.via,
      clientName: c.clientName,
      actorName,
      revertedAt: iso(c.revertedAt),
    }));
  },
});

defineOp({
  name: 'changes.revert',
  description:
    'Undo one change of a team (changeId from changes_list): restores what it changed. Only the latest change of an item can be undone (conflict otherwise); changes GitHub or the service made need an owner or admin, and lead, installation and orchestrator changes cannot be undone. The undo is itself a change.',
  kind: 'write',
  surfaces: ['web'],
  async run(ctx, input) {
    const [c] = await ctx.db.select().from(changes).where(eq(changes.id, input.changeId));
    if (!c?.teamId) throw notFound('Change');
    // What GitHub or the service did (no person behind it) is an owner's or admin's to undo.
    const bySystem = c.actorId === null || c.via === 'system';
    await requireTeam(ctx, c.teamId, bySystem ? 'manage' : 'write');
    if (c.revertedAt) throw conflict('This change was already undone.');
    const [latest] = await ctx.db
      .select({ id: changes.id })
      .from(changes)
      .where(
        and(
          eq(changes.entity, c.entity),
          eq(changes.entityId, c.entityId),
          isNull(changes.revertedAt),
          // Compare in SQL: `c.at` as a JS Date has lost its microseconds.
          not(cancelsNewer(sql`(select at from kernel.changes where id = ${c.id})`)),
        ),
      )
      .orderBy(desc(changes.at))
      .limit(1);
    if (latest?.id !== c.id)
      throw conflict('This item changed again since; undo the newer change first.');
    return { changeId: await revertChange(ctx, c) };
  },
});
