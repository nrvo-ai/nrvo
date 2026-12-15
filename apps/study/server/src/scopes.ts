// Study's tenancy: teams (one hidden personal team per user, plus shared ones) and spaces. Team
// owners and admins manage a team's spaces; members read and write them. Missing access answers
// not_found, as everywhere.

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
import { recordings, spaces } from './schema.ts';

export type TeamRole = 'owner' | 'admin' | 'member';
export type SpaceRow = typeof spaces.$inferSelect;

export async function teamRole(ctx: ScopeCtx, teamId: string): Promise<TeamRole | null> {
  const [row] = await ctx.db
    .select({ role: teamMembers.role })
    .from(teamMembers)
    .where(and(eq(teamMembers.teamId, teamId), eq(teamMembers.userId, ctx.actor.user.id)));
  if (row) return row.role;
  return ctx.actor.user.isSuperadmin ? 'admin' : null;
}

const accessOf = (role: TeamRole | null): AccessLevel | null =>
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

registerScopeKind<SpaceRow>('space', {
  label: 'Space',
  async resolve(ctx, id) {
    const [space] = await ctx.db.select().from(spaces).where(eq(spaces.id, id));
    return space
      ? { teamId: space.teamId, parent: { kind: 'team', id: space.teamId }, row: space }
      : null;
  },
  async access(ctx, { row }) {
    if (ctx.actor.device) return null;
    return accessOf(await teamRole(ctx, row.teamId));
  },
  denied: (need) =>
    need === 'manage' ? 'Only the space’s team owners and admins can do this.' : 'No access.',
});

export type RecordingRow = typeof recordings.$inferSelect;

/**
 * Recordings (talks, lectures) are the sources of the media and transcripts modules and the
 * knowledge module's citation sources (its `source` scope). Access is the space's.
 */
registerScopeKind<RecordingRow & { teamId: string }>('recording', {
  label: 'Recording',
  async resolve(ctx, id) {
    const [row] = await ctx.db
      .select({ recording: recordings, teamId: spaces.teamId })
      .from(recordings)
      .innerJoin(spaces, eq(spaces.id, recordings.spaceId))
      .where(eq(recordings.id, id));
    return row
      ? {
          teamId: row.teamId,
          parent: { kind: 'space', id: row.recording.spaceId },
          row: { ...row.recording, teamId: row.teamId },
        }
      : null;
  },
  async access(ctx, { row }) {
    if (ctx.actor.device) return null;
    return accessOf(await teamRole(ctx, row.teamId));
  },
  denied: (need) =>
    need === 'manage' ? 'Only the space’s team owners and admins can do this.' : 'No access.',
});

/** A recording the actor may access (missing access answers not_found), with its team. */
export async function requireRecording(
  ctx: ScopeCtx,
  recordingId: string,
  need: AccessLevel,
): Promise<{ recording: RecordingRow; teamId: string; access: AccessLevel }> {
  const { info, access } = await requireScope<RecordingRow & { teamId: string }>(
    ctx as Ctx,
    { kind: 'recording', id: recordingId },
    need,
  );
  const { teamId, ...recording } = info.row;
  return { recording, teamId, access };
}

export async function requireSpace(
  ctx: ScopeCtx,
  spaceId: string,
  need: AccessLevel,
): Promise<{ space: SpaceRow; access: AccessLevel }> {
  const { info, access } = await requireScope<SpaceRow>(
    ctx as Ctx,
    { kind: 'space', id: spaceId },
    need,
  );
  return { space: info.row, access };
}

export async function requireTeam(ctx: ScopeCtx, teamId: string, need: AccessLevel) {
  if (ctx.actor.device) throw forbidden();
  const role = await teamRole(ctx, teamId);
  const have = accessOf(role);
  if (!have) throw notFound('Team');
  const rank = { read: 1, write: 2, manage: 3 } as const;
  if (rank[have] < rank[need]) throw forbidden('This needs the admin role.');
  return role!;
}
