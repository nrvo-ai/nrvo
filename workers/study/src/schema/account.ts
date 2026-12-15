// Study's tables in the account object, beside the host's identity tables (users, teams,
// team_members, …). Migrations: drizzle/account (`npm run db:generate`).
//
// No foreign keys to the host's tables: drizzle-kit sees only these schema files, and the host
// owns its tables' lifecycle. Ids that name a user or team are plain text.

import { index, primaryKey, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';
import { bool, now } from './columns.ts';
import type { SpaceRecord } from './space.ts';

/** The hidden one-person team every user gets at sign-up (their personal spaces live in it). */
export const personalTeams = sqliteTable(
  'personal_teams',
  {
    userId: text('user_id').notNull(),
    teamId: text('team_id').notNull(),
  },
  (t) => [primaryKey({ columns: [t.userId] }), uniqueIndex('personal_teams_team').on(t.teamId)],
);

/**
 * Every space, by team: where the router learns a space's team (teamOfSpace), where a code is
 * unique per team, and what spaces.list answers from. The space object owns the space; its outbox
 * keeps `space` (its latest record) in step. `initialized` is false until the space object exists:
 * such a row holds its code for a retry of the same create and is never listed.
 */
export const spacesIndex = sqliteTable(
  'spaces_index',
  {
    id: text('id').primaryKey(),
    teamId: text('team_id').notNull(),
    name: text('name').notNull(),
    code: text('code').notNull(),
    kind: text('kind', { enum: ['topic', 'course'] }).notNull(),
    initialized: bool('initialized').notNull().default(false),
    /** The space as its object last reported it (null until it did). */
    space: text('space', { mode: 'json' }).$type<SpaceRecord>(),
    createdAt: now('created_at'),
  },
  (t) => [
    uniqueIndex('spaces_index_team_code').on(t.teamId, t.code),
    index('spaces_index_team').on(t.teamId),
  ],
);
