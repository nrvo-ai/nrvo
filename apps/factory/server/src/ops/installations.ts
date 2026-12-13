// Installations and repos, the web half: an admin starts the GitHub App install for a team (the
// claim itself completes in github/setup.ts) and the team's members see what is connected.

import { type Ctx, defineOp, newSecret, unavailable } from '@nrvo/kernel';
import { eq } from 'drizzle-orm';
import { preparing } from '../agents.ts';
import { env } from '../env.ts';
import { repoProtection } from '../github/protection.ts';
import { installations, installStates, repos } from '../schema.ts';
import { requireTeam } from '../scopes.ts';

const STATE_TTL_MS = 15 * 60 * 1000;

defineOp({
  name: 'installations.start',
  description:
    'Web: begin installing the GitHub App for a team (admin). Returns the GitHub URL to send the installer to; the install is claimed when GitHub redirects back.',
  kind: 'write',
  surfaces: ['web'],
  async run(ctx, { teamId }) {
    await requireTeam(ctx, teamId, 'manage');
    if (!env.github.appSlug)
      throw unavailable('This server has no GitHub App configured (GITHUB_APP_SLUG).');
    const state = newSecret('fis');
    await ctx.db.insert(installStates).values({
      state,
      teamId,
      userId: ctx.actor.user.id,
      expiresAt: new Date(Date.now() + STATE_TTL_MS),
    });
    const slug = encodeURIComponent(env.github.appSlug);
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

async function teamRepos(ctx: Ctx, teamId: string) {
  await requireTeam(ctx, teamId, 'read');
  return ctx.db
    .select({ id: repos.id, installationId: repos.installationId, fullName: repos.fullName })
    .from(repos)
    .innerJoin(installations, eq(installations.id, repos.installationId))
    .where(eq(installations.teamId, teamId))
    .orderBy(repos.fullName);
}

defineOp({
  name: 'repos.list',
  description: 'Web: the repositories of a team’s installations.',
  kind: 'read',
  surfaces: ['web'],
  async run(ctx, { teamId }) {
    return teamRepos(ctx, teamId);
  },
});

defineOp({
  name: 'repos.protection',
  description:
    'Web: for each repository of a team’s installations, whether its default branch is protected by a ruleset that requires a fresh approving review (stale approvals dismissed or the last push approved) and that the Factory App cannot bypass (protected: false comes with the reason; unknown: true means GitHub could not be asked, and the reason names the step). Leads work only on protected repositories. Same order as repos.list; answers are cached for a minute (unknown ones for 10 seconds).',
  kind: 'read',
  surfaces: ['web'],
  async prepare(actor, { teamId }) {
    const rows = await teamRepos(preparing(actor), teamId);
    return Promise.all(
      rows.map(async (r) => {
        const p = await repoProtection(r);
        return p.protected
          ? { repoId: r.id, protected: true, unknown: false, reason: null }
          : { repoId: r.id, protected: false, unknown: p.unknown === true, reason: p.reason };
      }),
    );
  },
  async run(ctx, { teamId }, prepared) {
    await requireTeam(ctx, teamId, 'read');
    return prepared;
  },
});
