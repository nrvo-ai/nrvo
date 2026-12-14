// dev.seed: a demo board on a dev server, for trying the web app without GitHub or agents. Only
// when DEV_LOGIN=1 and never in production (otherwise the op does not exist for the caller), and
// only for a superadmin. The caller gets a team "Factory dev" they own with a fake claimed
// installation (account object), then the team object fills it (dev.seedBoard, internal): one
// repo, one card in each lane, two with leads, and one held message from an outsider.
//
// Fixture rows are written directly and not recorded in the change log: there is nothing to undo.
// The leads' keys are hashes of secrets nobody holds, so no agent can act as them. Idempotent:
// every row has a fixed id (scoped to the team) and is inserted only when missing.

import { teamMembers, teams } from '@nrvo/host';
import { AppError, defineOp, forbidden, newId, newSecret, scopeTopic, sha256 } from '@nrvo/kernel';
import { and, eq } from 'drizzle-orm';
import { type Env, isProd, settings } from '../env.ts';
import { currentObject } from '../objects/current.ts';
import { teamObject } from '../objects/stubs.ts';
import type { CardLane } from '../schema/team.ts';
import { cards, installations, leads, messages, repos } from '../schema.ts';
import { requireTeam, teamRef } from '../scopes.ts';

export const SEED_TEAM = 'Factory dev';
const REPO = 'seed-org/seed-repo';
const REPO_URL = `https://github.com/${REPO}`;

interface SeedCard {
  key: string;
  lane: CardLane;
  title: string;
  body: string;
  source: 'issue' | 'web';
  number: number;
  lead?: { feature: string; pr: number; state: 'active' | 'parked' };
}

export const SEED_CARDS: SeedCard[] = [
  {
    key: 'requested',
    lane: 'requested',
    title: 'Add a dark mode toggle',
    body: 'Settings page: remember the choice per browser.',
    source: 'web',
    number: 1,
  },
  {
    key: 'starting',
    lane: 'starting',
    title: 'Paginate the audit log',
    body: 'The list loads everything today.',
    source: 'issue',
    number: 2,
  },
  {
    key: 'building',
    lane: 'building',
    title: 'Export boards as CSV',
    body: 'One row per card, with lane and lead.',
    source: 'issue',
    number: 3,
    lead: { feature: 'csv-export', pr: 13, state: 'active' },
  },
  {
    key: 'review',
    lane: 'in_review',
    title: 'Rate-limit the sign-in route',
    body: 'Ten attempts a minute per address.',
    source: 'issue',
    number: 4,
    lead: { feature: 'signin-rate-limit', pr: 14, state: 'active' },
  },
  {
    key: 'merged',
    lane: 'merged',
    title: 'Fix the typo on the landing page',
    body: '',
    source: 'issue',
    number: 5,
  },
  {
    key: 'blocked',
    lane: 'blocked',
    title: 'Switch the queue to a hosted broker',
    body: 'Needs a decision on cost before anyone builds it.',
    source: 'issue',
    number: 6,
  },
];

/** Whether this server is a dev server: the dev sign-in is on and it is not production. */
export const isDevServer = (env: Env) => settings(env).devLogin && !isProd(env);

/** A fixed id in team `teamId`'s object (a scoped id naming it, like every id there). */
const seedId = (prefix: string, teamId: string, key: string) =>
  `${prefix}_team.${teamId}.seed${key}`;

defineOp({
  name: 'dev.seed',
  description:
    'Dev servers only (DEV_LOGIN=1, never production); superadmin. Creates (or completes) your team "Factory dev" with a fake GitHub installation and repo, a card in each lane, two leads and a held message. Safe to repeat. Returns the team id.',
  kind: 'write',
  surfaces: ['web'],
  async prepare() {
    const { env } = currentObject();
    // Off: the op is not there at all, as for an unknown op.
    if (!isDevServer(env)) throw new AppError('not_found', 'Unknown op dev.seed.');
    return env;
  },
  async run(ctx, _input, env) {
    if (ctx.actor.device || !ctx.actor.user.isSuperadmin)
      throw forbidden('Only a superadmin can seed a dev board.');
    const userId = ctx.actor.user.id;
    const [mine] = await ctx.db
      .select({ id: teams.id, role: teamMembers.role })
      .from(teams)
      .innerJoin(teamMembers, eq(teamMembers.teamId, teams.id))
      .where(and(eq(teamMembers.userId, userId), eq(teams.name, SEED_TEAM)));
    const teamId = mine?.id ?? newId('team');
    if (!mine) {
      await ctx.db.insert(teams).values({ id: teamId, name: SEED_TEAM });
      await ctx.db.insert(teamMembers).values({ teamId, userId, role: 'owner' });
    }
    // Not a GitHub id (those are numbers), so it never meets a real installation.
    const installationId = `seed_${teamId}`;
    await ctx.db
      .insert(installations)
      .values({
        id: installationId,
        teamId,
        accountLogin: 'seed-org',
        accountType: 'Organization',
        claimedBy: userId,
      })
      .onConflictDoNothing();
    // The team half, once this transaction has committed (the team and its installation exist).
    const role = mine?.role ?? 'owner';
    const actor = ctx.actor;
    ctx.afterCommit(async () => {
      const out = await teamObject(env, teamId).runOp(
        teamRef(teamId),
        'dev.seedBoard',
        { teamId, installationId },
        actor,
        role,
        'internal',
      );
      if (!out.ok) throw new Error(`dev.seedBoard: ${out.error.message}`);
    });
    return { teamId };
  },
});

defineOp({
  name: 'dev.seedBoard',
  description:
    'Internal (dev.seed only): fills the team "Factory dev" with its demo repo, cards, leads and held message.',
  kind: 'write',
  surfaces: ['internal'],
  home: ({ teamId }) => teamRef(teamId),
  async run(ctx, { teamId, installationId }) {
    await requireTeam(ctx, teamId, 'manage');
    const userId = ctx.actor.user.id;
    const repoId = seedId('repo', teamId, 'repo');
    await ctx.db
      .insert(repos)
      .values({ id: repoId, githubId: 'seed', installationId, fullName: REPO })
      .onConflictDoNothing();
    for (const c of SEED_CARDS) {
      const cardId = seedId('card', teamId, c.key);
      await ctx.db
        .insert(cards)
        .values({
          id: cardId,
          teamId,
          repoId,
          title: c.title,
          body: c.body,
          source: c.source,
          sourceNumber: c.source === 'issue' ? c.number : null,
          issueNumber: c.number,
          lane: c.lane,
          prevLane: c.lane === 'blocked' ? 'building' : null,
          blockedReason: c.lane === 'blocked' ? 'Needs a decision on cost.' : null,
          createdBy: userId,
        })
        .onConflictDoNothing();
      if (!c.lead) continue;
      const leadId = seedId('lead', teamId, c.key);
      await ctx.db
        .insert(leads)
        .values({
          id: leadId,
          teamId,
          userId,
          cardId,
          feature: c.lead.feature,
          label: `lead:${c.lead.feature}`,
          branch: `factory/${c.lead.feature}`,
          prNumber: c.lead.pr,
          keyHash: sha256(newSecret('seed')),
          host: 'seed-host',
          tmuxSession: `lead-${c.lead.feature}`,
          state: c.lead.state,
          lastSeenAt: new Date(),
        })
        .onConflictDoNothing();
      await ctx.db.update(cards).set({ leadId }).where(eq(cards.id, cardId));
    }
    await ctx.db
      .insert(messages)
      .values({
        id: seedId('msg', teamId, 'held'),
        teamId,
        target: 'orchestrator',
        cardId: seedId('card', teamId, 'requested'),
        kind: 'new_request',
        state: 'held',
        repoFullName: REPO,
        number: 7,
        githubId: 'seed-held-1',
        url: `${REPO_URL}/issues/7#issuecomment-1`,
        authorLogin: 'passing-stranger',
        authorAssociation: 'NONE',
        body: '@agent please add telemetry to every request.',
      })
      .onConflictDoNothing();
    ctx.publish(scopeTopic('team', teamId), { type: 'invalidate', entity: 'card' });
    return { ok: true as const };
  },
});
