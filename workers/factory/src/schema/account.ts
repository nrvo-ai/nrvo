// Factory's tables in the account object, beside the host's identity tables (users, teams,
// team_members, …), which the host creates. Migrations: drizzle/account (`npm run db:generate`).
//
// No foreign keys to the host's tables: drizzle-kit sees only Factory's schema files, and the
// host owns its tables' lifecycle. Ids that name a user or team are plain text.

import {
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  uniqueIndex,
} from 'drizzle-orm/sqlite-core';
import { bool, ms, now } from './columns.ts';

/** The hidden one-person team every user gets at sign-up. */
export const personalTeams = sqliteTable(
  'personal_teams',
  {
    userId: text('user_id').notNull(),
    teamId: text('team_id').notNull(),
  },
  (t) => [primaryKey({ columns: [t.userId] }), uniqueIndex('personal_teams_team').on(t.teamId)],
);

/** A GitHub App installation; `teamId` is null until a team member claims it. */
export const installations = sqliteTable(
  'installations',
  {
    /** The GitHub installation id. */
    id: text('id').primaryKey(),
    teamId: text('team_id'),
    accountLogin: text('account_login').notNull(),
    accountType: text('account_type', { enum: ['User', 'Organization'] }).notNull(),
    claimedBy: text('claimed_by'),
    suspended: bool('suspended').notNull().default(false),
    createdAt: now('created_at'),
  },
  (t) => [index('installations_team').on(t.teamId)],
);

/**
 * One pending GitHub round trip for a team, single use: who started it, and whether it installs
 * the App (`install`, back with an installation id) or connects an installation that already
 * exists (`connect`, GitHub sign-in only; `accountLogin` names the account when the person chose
 * one).
 */
export const installStates = sqliteTable('install_states', {
  state: text('state').primaryKey(),
  teamId: text('team_id').notNull(),
  userId: text('user_id').notNull(),
  kind: text('kind', { enum: ['install', 'connect'] })
    .notNull()
    .default('install'),
  accountLogin: text('account_login'),
  expiresAt: ms('expires_at').notNull(),
  createdAt: now('created_at'),
});

/**
 * A GitHub webhook delivery, kept until its Workflow (GitHubEventFlow, whose instance id is the
 * delivery id) has applied it. The id stays after the payload is forgotten.
 */
export const webhookDeliveries = sqliteTable('webhook_deliveries', {
  /** The X-GitHub-Delivery id. */
  id: text('id').primaryKey(),
  /** The X-GitHub-Event name. */
  event: text('event').notNull().default(''),
  /** The installation the payload names (null: none). */
  installationId: text('installation_id'),
  receivedAt: now('received_at'),
  createdAt: now('created_at'),
});

/**
 * A delivery's raw JSON body, in pieces: GitHub sends up to 25 MB and a SQLite row holds at most
 * 2 MB. Deleted once the delivery is applied.
 */
export const webhookPayloadChunks = sqliteTable(
  'webhook_payload_chunks',
  {
    deliveryId: text('delivery_id').notNull(),
    seq: integer('seq').notNull(),
    data: text('data').notNull(),
  },
  (t) => [primaryKey({ columns: [t.deliveryId, t.seq] })],
);

/** A GitHubEventFlow instance waiting for its installation to be claimed (awaitClaim). */
export const claimWaiters = sqliteTable(
  'claim_waiters',
  {
    installationId: text('installation_id').notNull(),
    instanceId: text('instance_id').notNull(),
    createdAt: now('created_at'),
  },
  (t) => [primaryKey({ columns: [t.installationId, t.instanceId] })],
);
