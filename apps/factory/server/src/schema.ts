// Factory's own tables, in the `factory` Postgres schema. Kernel tables live in the `kernel`
// schema; db.ts hands one drizzle client both.

import { teams, users } from '@nrvo/kernel';
import { pgSchema, primaryKey, text, uniqueIndex } from 'drizzle-orm/pg-core';

export const FACTORY_SCHEMA = 'factory';
export const factory = pgSchema(FACTORY_SCHEMA);

/** The hidden one-person team every user gets at sign-up. */
export const personalTeams = factory.table(
  'personal_teams',
  {
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    teamId: text('team_id')
      .notNull()
      .references(() => teams.id, { onDelete: 'cascade' }),
  },
  (t) => [primaryKey({ columns: [t.userId] }), uniqueIndex('personal_teams_team').on(t.teamId)],
);
