// Installations and repos, the web half: an admin starts the GitHub App install for a team (the
// claim itself completes in github/setup.ts) and the team's members see what is connected.
// Installations and install round trips live in the account object, so installations.start is an
// account op (no home); repos live in the team object, so installations.list runs there and reads
// the installations from the account object in its `prepare`.

import { defineOp, newSecret, scopeTopic, snapshot, unavailable } from '@nrvo/kernel';
import { asc, inArray } from 'drizzle-orm';
import { preparing } from '../agents.ts';
import type { InstallationSummary, InstallationWithRepos } from '../contract.ts';
import { settings } from '../env.ts';
import { repoProtection } from '../github/protection.ts';
import { upsertRepos } from '../github/repos.ts';
import { currentObject } from '../objects/current.ts';
import { accountObject } from '../objects/stubs.ts';
import { installStates, repos } from '../schema.ts';
import { requireTeam as requireTeamHere, teamRef } from '../scopes.ts';
import { requireTeam } from './account.ts';

const STATE_TTL_MS = 15 * 60 * 1000;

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
      kind: 'install',
      expiresAt: new Date(Date.now() + STATE_TTL_MS),
    });
    const slug = encodeURIComponent(appSlug);
    return { installUrl: `https://github.com/apps/${slug}/installations/new?state=${state}` };
  },
});

defineOp({
  name: 'installations.connect',
  description:
    'Web: connect a GitHub App installation that already exists to a team (admin). Returns the GitHub sign-in URL to send the person to; back at /github/setup, an installation they administer that no team has claimed is claimed (with several, they choose by accountLogin).',
  kind: 'write',
  surfaces: ['web'],
  async prepare() {
    return settings(currentObject().env).github.clientId;
  },
  async run(ctx, { teamId, accountLogin }, clientId) {
    await requireTeam(ctx, teamId, 'manage');
    if (!clientId)
      throw unavailable(
        'This server has no GitHub App client id configured (GITHUB_APP_CLIENT_ID).',
      );
    const state = newSecret('fis');
    await ctx.db.insert(installStates).values({
      state,
      teamId,
      userId: ctx.actor.user.id,
      kind: 'connect',
      accountLogin: accountLogin ?? null,
      expiresAt: new Date(Date.now() + STATE_TTL_MS),
    });
    const q = new URLSearchParams({ client_id: clientId, state });
    // No redirect_uri: GitHub returns to the App's callback URL, /github/setup.
    return { connectUrl: `https://github.com/login/oauth/authorize?${q}` };
  },
});

defineOp({
  name: 'installations.list',
  description:
    'Web: the GitHub App installations a team (teamId from teams_list) has claimed, suspended ones included, each with its repositories sorted by full name (repo ids are what cards_create takes).',
  kind: 'read',
  surfaces: ['web'],
  home: ({ teamId }) => teamRef(teamId),
  // Installations live in the account object: read them before the call, repos in it.
  async prepare(actor, { teamId }): Promise<InstallationSummary[]> {
    await requireTeamHere(preparing(actor), teamId, 'read');
    const rows = await accountObject(currentObject().env).installationsOf(teamId);
    return rows.map((i) => ({
      id: i.id,
      accountLogin: i.accountLogin,
      accountType: i.accountType,
      suspended: i.suspended,
      claimedBy: i.claimedBy,
    }));
  },
  async run(ctx, { teamId }, installs): Promise<InstallationWithRepos[]> {
    await requireTeamHere(ctx, teamId, 'read');
    if (!installs.length) return [];
    const rows = await ctx.db
      .select({ id: repos.id, installationId: repos.installationId, fullName: repos.fullName })
      .from(repos)
      .where(
        inArray(
          repos.installationId,
          installs.map((i) => i.id),
        ),
      )
      .orderBy(asc(repos.fullName));
    return installs.map((i) => ({ ...i, repos: rows.filter((r) => r.installationId === i.id) }));
  },
});

defineOp({
  name: 'installations.importRepos',
  description:
    'Internal (GET /github/setup only): the team half of claiming a GitHub App installation, after the account object gave it to this team. Brings in its repositories and records the claim.',
  kind: 'write',
  // Server-side only: no client surface (web, MCP) can call it.
  surfaces: ['internal'],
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

defineOp({
  name: 'repos.protection',
  description:
    'Web: for each repository of a team’s installations, whether its default branch is protected by a ruleset that requires approval of the most recent push by someone other than its pusher and that the Factory App cannot bypass (protected: false comes with the reason; unknown: true means GitHub could not be asked, and the reason names the step). Leads get GitHub tokens only for protected repositories. Sorted by full name; answers are cached for a minute (unknown ones for 10 seconds).',
  kind: 'read',
  surfaces: ['web'],
  home: ({ teamId }) => teamRef(teamId),
  // GitHub is asked in `prepare` (ops may not wait on the network in `run`).
  async prepare(actor, { teamId }) {
    const ctx = preparing(actor);
    await requireTeamHere(ctx, teamId, 'read');
    const env = currentObject().env;
    const installs = await accountObject(env).installationsOf(teamId);
    if (!installs.length) return [];
    const rows = await ctx.db
      .select({ id: repos.id, installationId: repos.installationId, fullName: repos.fullName })
      .from(repos)
      .where(
        inArray(
          repos.installationId,
          installs.map((i) => i.id),
        ),
      )
      .orderBy(asc(repos.fullName));
    return Promise.all(
      rows.map(async (r) => {
        const p = await repoProtection(env, r);
        return p.protected
          ? { repoId: r.id, protected: true, unknown: false, reason: null }
          : { repoId: r.id, protected: false, unknown: p.unknown === true, reason: p.reason };
      }),
    );
  },
  async run(ctx, { teamId }, prepared) {
    await requireTeamHere(ctx, teamId, 'read');
    return prepared;
  },
});
