// `npm run seed -w @nrvo/factory-server -- --email you@example.com`: a dev board for that person
// (signing them up if needed): a shared team they own, one fake claimed installation with one repo,
// one card in each lane and one held message from an outsider. It inserts rows directly (the ops
// need GitHub and agent keys); the seeded leads have a key nobody holds, so no agent can act as
// them. Idempotent: every row has a fixed id and is inserted only when missing.

import { parseArgs } from 'node:util';
import { upsertUser } from '@nrvo/host-node';
import { newId, sha256, teamMembers, teams } from '@nrvo/kernel-pg';
import { and, eq } from 'drizzle-orm';
import { createApp } from './app.ts';
import { db, sqlClient } from './db.ts';
import { runMigrations } from './migrate.ts';
import { cards, installations, leads, messages, repos } from './schema.ts';

export const SEED_TEAM = 'Factory dev';
const REPO = 'seed-org/seed-repo';
const REPO_URL = `https://github.com/${REPO}`;

type SeedCard = {
  id: string;
  lane: (typeof cards.$inferInsert)['lane'];
  title: string;
  body: string;
  source: 'issue' | 'web';
  number: number;
  lead?: { feature: string; pr: number; state: 'active' | 'parked' };
};

export const SEED_CARDS: SeedCard[] = [
  {
    id: 'seed_card_requested',
    lane: 'requested',
    title: 'Add a dark mode toggle',
    body: 'Settings page: remember the choice per browser.',
    source: 'web',
    number: 1,
  },
  {
    id: 'seed_card_starting',
    lane: 'starting',
    title: 'Paginate the audit log',
    body: 'The list loads everything today.',
    source: 'issue',
    number: 2,
  },
  {
    id: 'seed_card_building',
    lane: 'building',
    title: 'Export boards as CSV',
    body: 'One row per card, with lane and lead.',
    source: 'issue',
    number: 3,
    lead: { feature: 'csv-export', pr: 13, state: 'active' },
  },
  {
    id: 'seed_card_in_review',
    lane: 'in_review',
    title: 'Rate-limit the sign-in route',
    body: 'Ten attempts a minute per address.',
    source: 'issue',
    number: 4,
    lead: { feature: 'signin-rate-limit', pr: 14, state: 'active' },
  },
  {
    id: 'seed_card_merged',
    lane: 'merged',
    title: 'Fix the typo on the landing page',
    body: '',
    source: 'issue',
    number: 5,
  },
  {
    id: 'seed_card_blocked',
    lane: 'blocked',
    title: 'Switch the queue to a hosted broker',
    body: 'Needs a decision on cost before anyone builds it.',
    source: 'issue',
    number: 6,
  },
];

export async function seed(email: string, name = ''): Promise<{ teamId: string; userId: string }> {
  await runMigrations();
  createApp(); // configures the host (personal team on sign-up)
  await import('./ops/index.ts');
  const user = await upsertUser({ email, name });

  return db.transaction(async (tx) => {
    const [mine] = await tx
      .select({ id: teams.id })
      .from(teams)
      .innerJoin(teamMembers, eq(teamMembers.teamId, teams.id))
      .where(and(eq(teamMembers.userId, user.id), eq(teams.name, SEED_TEAM)));
    const teamId = mine?.id ?? newId('team');
    if (!mine) {
      await tx.insert(teams).values({ id: teamId, name: SEED_TEAM });
      await tx.insert(teamMembers).values({ teamId, userId: user.id, role: 'owner' });
    }

    await tx
      .insert(installations)
      .values({
        id: 'seed_installation',
        teamId,
        accountLogin: 'seed-org',
        accountType: 'Organization',
        claimedBy: user.id,
      })
      .onConflictDoNothing();
    await tx
      .insert(repos)
      .values({ id: 'seed_repo', installationId: 'seed_installation', fullName: REPO })
      .onConflictDoNothing();

    for (const c of SEED_CARDS) {
      await tx
        .insert(cards)
        .values({
          id: c.id,
          teamId,
          repoId: 'seed_repo',
          title: c.title,
          body: c.body,
          source: c.source,
          sourceNumber: c.source === 'issue' ? c.number : null,
          issueNumber: c.number,
          lane: c.lane,
          prevLane: c.lane === 'blocked' ? 'building' : null,
          blockedReason: c.lane === 'blocked' ? 'Needs a decision on cost.' : null,
          createdBy: user.id,
        })
        .onConflictDoNothing();
      if (!c.lead) continue;
      const leadId = `seed_lead_${c.lead.feature}`;
      await tx
        .insert(leads)
        .values({
          id: leadId,
          teamId,
          userId: user.id,
          cardId: c.id,
          feature: c.lead.feature,
          label: `lead:${c.lead.feature}`,
          branch: `factory/${c.lead.feature}`,
          prNumber: c.lead.pr,
          keyHash: sha256(`seed-${leadId}-${newId('key')}`),
          host: 'seed-host',
          tmuxSession: `lead-${c.lead.feature}`,
          state: c.lead.state,
          lastSeenAt: new Date(),
        })
        .onConflictDoNothing();
      await tx
        .update(cards)
        .set({ leadId })
        .where(and(eq(cards.id, c.id), eq(cards.teamId, teamId)));
    }

    await tx
      .insert(messages)
      .values({
        id: 'seed_message_held',
        teamId,
        target: 'orchestrator',
        cardId: 'seed_card_requested',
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
    return { teamId, userId: user.id };
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { values } = parseArgs({
    options: { email: { type: 'string' }, name: { type: 'string' } },
  });
  if (!values.email) {
    console.error('Usage: npm run seed -w @nrvo/factory-server -- --email you@example.com');
    process.exit(1);
  }
  const r = await seed(values.email, values.name ?? '');
  console.log(`seeded team ${r.teamId} for ${values.email}`);
  await sqlClient.end();
}
