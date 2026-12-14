// Installations and repos, the web half: an admin starts the GitHub App install for a team (the
// claim itself completes in github/setup.ts) and the team's members see what is connected.
// Installations and install round trips live in the account object, so installations.start and
// installations.list are account ops (no home); repos live in the team object.

import { defineOp, newSecret, type Surface, scopeTopic, snapshot, unavailable } from '@nrvo/kernel';
import { asc, eq, inArray } from 'drizzle-orm';
import { preparing, teamInstallations } from '../agents.ts';
import { settings } from '../env.ts';
import { upsertRepos } from '../github/repos.ts';
import { currentObject } from '../objects/current.ts';
import { installations, installStates, repos } from '../schema.ts';
import { requireTeam as requireTeamHere, teamRef } from '../scopes.ts';
import { requireTeam } from './account.ts';

const STATE_TTL_MS = 15 * 60 * 1000;

/**
 * The surface of ops only Factory's own routes run. The host serves ops on 'web' (RPC from a
 * browser) and 'mcp' (MCP and bearer RPC) only; nothing serves 'companion' in Factory, so an op
 * whose only surface is this one is in no catalog and no caller can reach it.
 */
export const INTERNAL_SURFACE: Surface = 'companion';

defineOp({
  name: 'installations.start',
  description:
    'Web: begin installing the GitHub App for a team (admin). Returns the GitHub URL to send the installer to; the install is claimed when GitHub redirects back.',
  kind: 'write',
  surfaces: ['web'],
  async prepare() {
    return settings(currentObject().env).github.appSlug;
  },
  async run(ctx, { teamId }, appSlug) {
    await requireTeam(ctx, teamId, 'manage');
    if (!appSlug) throw unavailable('This server has no GitHub App configured (GITHUB_APP_SLUG).');
    const state = newSecret('fis');
    await ctx.db.insert(installStates).values({
      state,
      teamId,
      userId: ctx.actor.user.id,
      expiresAt: new Date(Date.now() + STATE_TTL_MS),
    });
    const slug = encodeURIComponent(appSlug);
    return { installUrl: `https://github.com/apps/${slug}/installations/new?state=${state}` };
  },
});

defineOp({
  name: 'installations.list',
  description: 'Web: the GitHub App installations a team has claimed.',
  kind: 'read',
  surfaces: ['web'],
  async run(ctx, { teamId }) {
    await requireTeam(ctx, teamId, 'read');
    const rows = await ctx.db.select().from(installations).where(eq(installations.teamId, teamId));
    return rows.map((i) => ({
      id: i.id,
      accountLogin: i.accountLogin,
      accountType: i.accountType,
      suspended: i.suspended,
      claimedBy: i.claimedBy,
    }));
  },
});

defineOp({
  name: 'repos.list',
  description: 'Web: the repositories of a team’s installations.',
  kind: 'read',
  surfaces: ['web'],
  home: ({ teamId }) => teamRef(teamId),
  async prepare(actor, { teamId }) {
    await requireTeamHere(preparing(actor), teamId, 'read');
    return (await teamInstallations(teamId)).map((i) => i.id);
  },
  async run(ctx, { teamId }, installationIds) {
    await requireTeamHere(ctx, teamId, 'read');
    if (!installationIds.length) return [];
    return ctx.db
      .select({ id: repos.id, installationId: repos.installationId, fullName: repos.fullName })
      .from(repos)
      .where(inArray(repos.installationId, installationIds))
      .orderBy(asc(repos.fullName));
  },
});

defineOp({
  name: 'installations.importRepos',
  description:
    'Internal (GET /github/setup only): the team half of claiming a GitHub App installation, after the account object gave it to this team. Brings in its repositories and records the claim.',
  kind: 'write',
  surfaces: [INTERNAL_SURFACE],
  home: ({ teamId }) => teamRef(teamId),
  async run(ctx, { teamId, installationId, accountLogin, repos: list, before, after }) {
    // The installer must still manage the team (the router read their role for this call).
    await requireTeamHere(ctx, teamId, 'manage');
    await upsertRepos(ctx.db, teamRef(teamId), installationId, list);
    await ctx.record({
      entity: 'installation',
      entityId: installationId,
      kind: before ? 'update' : 'create',
      summary: `Claimed GitHub App installation on ${accountLogin}`,
      showId: null,
      teamId,
      before: before ? snapshot(before) : null,
      after: snapshot(after),
    });
    ctx.publish(scopeTopic('team', teamId), {
      type: 'invalidate',
      entity: 'installation',
      id: installationId,
    });
    return { ok: true as const };
  },
});
