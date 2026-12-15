// The Worker's tables in the account object, beside the host's identity tables (users, teams,
// team_members, …). Migrations: drizzle/account (`npm run db:generate`).
//
// No foreign keys to the host's tables: drizzle-kit sees only these schema files, and the host
// owns its tables' lifecycle. Ids that name a user or team are plain text.

import { primaryKey, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';
import { now } from './columns.ts';

/** The hidden one-person team every user gets at sign-up (its desk is their own). */
export const personalTeams = sqliteTable(
  'personal_teams',
  {
    userId: text('user_id').notNull(),
    teamId: text('team_id').notNull(),
  },
  (t) => [primaryKey({ columns: [t.userId] }), uniqueIndex('personal_teams_team').on(t.teamId)],
);

/**
 * The desks in use: a desk object reports itself once, on its first op (outbox `desk.indexed`).
 * The nightly cron starts a full run on each.
 */
export const deskIndex = sqliteTable('desk_index', {
  deskId: text('desk_id').primaryKey(),
  indexedAt: now('indexed_at'),
});
