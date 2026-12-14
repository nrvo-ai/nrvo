// Factory's tables in the account object, beside the host's identity tables (users, teams,
// team_members, …), which the host creates. Migrations: drizzle/account (`npm run db:generate`).
//
// No foreign keys to the host's tables: drizzle-kit sees only Factory's schema files, and the
// host owns its tables' lifecycle. Ids that name a user or team are plain text.

import { index, primaryKey, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';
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

/** One pending "Install the GitHub App" round trip: who started it, for which team. Single use. */
export const installStates = sqliteTable('install_states', {
  state: text('state').primaryKey(),
  teamId: text('team_id').notNull(),
  userId: text('user_id').notNull(),
  expiresAt: ms('expires_at').notNull(),
  createdAt: now('created_at'),
});

export const webhookDeliveries = sqliteTable('webhook_deliveries', {
  /** The X-GitHub-Delivery id. */
  id: text('id').primaryKey(),
  receivedAt: now('received_at'),
  createdAt: now('created_at'),
});
