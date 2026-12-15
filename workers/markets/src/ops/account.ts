// The account ops: the desks you can open, and agent tokens. They run in the account object (no
// `home`), which holds the host's identity tables and the personal teams.

import { registerTokenOps, teamMembers, teams } from '@nrvo/host';
import { defineOp } from '@nrvo/kernel';
import { asc, eq } from 'drizzle-orm';

defineOp({
  name: 'desks.list',
  description:
    'The desks you can use, one per team you belong to: [{ deskId, name }], where deskId is the team id and name the team name ("<you> (personal)" is your own). Every other tool takes the deskId of the desk it works on. A desk holds the team’s authored market data (exposures and notes) and its change log.',
  kind: 'read',
  surfaces: ['web', 'mcp'],
  async run(ctx) {
    const rows = await ctx.db
      .select({ deskId: teams.id, name: teams.name })
      .from(teamMembers)
      .innerJoin(teams, eq(teams.id, teamMembers.teamId))
      .where(eq(teamMembers.userId, ctx.actor.user.id))
      .orderBy(asc(teams.createdAt), asc(teams.id));
    return rows;
  },
});

registerTokenOps({
  list: 'Your personal access tokens (for connecting an agent). Secrets are never shown.',
  create:
    'Create a personal access token for an agent (Authorization: Bearer <token> on /mcp). The secret is shown once.',
  revoke: 'Revoke one of your personal access tokens (tokenId from tokens_list).',
});
