// The account object's identity tables: people, sign-in sessions, teams and their members and
// invites, OAuth clients and requests, and agent tokens. Columns as in `@nrvo/kernel-pg`'s schema,
// on SQLite: timestamps are integers (Unix ms, read as Dates), booleans integers, JSON text.
//
// Tables come from migrations generated from this file: each Workers app's Drizzle config for its
// account object includes it. Change it here, then regenerate every Workers app's account set and
// the host's test sets (`npm run db:generate -w @nrvo/host`).

import { sql } from 'drizzle-orm';
import {
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  uniqueIndex,
} from 'drizzle-orm/sqlite-core';

/** Unix time in milliseconds, read as a Date. */
const ms = (name: string) => integer(name, { mode: 'timestamp_ms' });
/** Set by the app on insert (the column has no default). */
const now = (name: string) =>
  ms(name)
    .notNull()
    .$defaultFn(() => new Date());

export const users = sqliteTable('users', {
  id: text('id').primaryKey(),
  email: text('email').notNull().unique(),
  googleSub: text('google_sub').unique(),
  name: text('name').notNull().default(''),
  pictureUrl: text('picture_url'),
  status: text('status', { enum: ['pending', 'active', 'disabled'] })
    .notNull()
    .default('pending'),
  isSuperadmin: integer('is_superadmin', { mode: 'boolean' }).notNull().default(false),
  createdAt: now('created_at'),
  lastLoginAt: ms('last_login_at'),
});

export const authSessions = sqliteTable(
  'auth_sessions',
  {
    idHash: text('id_hash').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    createdAt: now('created_at'),
    expiresAt: ms('expires_at').notNull(),
    userAgent: text('user_agent'),
  },
  (t) => [index('auth_sessions_user').on(t.userId)],
);

export const teams = sqliteTable('teams', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  createdAt: now('created_at'),
});

export const teamMembers = sqliteTable(
  'team_members',
  {
    teamId: text('team_id')
      .notNull()
      .references(() => teams.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    role: text('role', { enum: ['owner', 'admin', 'member'] }).notNull(),
    joinedAt: now('joined_at'),
  },
  (t) => [
    primaryKey({ columns: [t.teamId, t.userId] }),
    uniqueIndex('team_one_owner').on(t.teamId).where(sql`role = 'owner'`),
    index('team_members_user').on(t.userId),
  ],
);

export const teamInvites = sqliteTable(
  'team_invites',
  {
    teamId: text('team_id')
      .notNull()
      .references(() => teams.id, { onDelete: 'cascade' }),
    email: text('email').notNull(),
    role: text('role', { enum: ['admin', 'member'] }).notNull(),
    invitedBy: text('invited_by').references(() => users.id, { onDelete: 'set null' }),
    invitedAt: now('invited_at'),
  },
  (t) => [primaryKey({ columns: [t.teamId, t.email] }), index('team_invites_email').on(t.email)],
);

export const oauthClients = sqliteTable('oauth_clients', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  redirectUris: text('redirect_uris', { mode: 'json' }).$type<string[]>().notNull(),
  metadata: text('metadata', { mode: 'json' }).notNull().default({}),
  createdAt: now('created_at'),
});

/** An /oauth/authorize request waiting for the signed-in user's consent in the SPA. */
export const oauthRequests = sqliteTable('oauth_requests', {
  id: text('id').primaryKey(),
  clientId: text('client_id')
    .notNull()
    .references(() => oauthClients.id, { onDelete: 'cascade' }),
  redirectUri: text('redirect_uri').notNull(),
  codeChallenge: text('code_challenge').notNull(),
  state: text('state'),
  scope: text('scope').notNull().default(''),
  resource: text('resource'),
  createdAt: now('created_at'),
  expiresAt: ms('expires_at').notNull(),
});

export const oauthCodes = sqliteTable('oauth_codes', {
  codeHash: text('code_hash').primaryKey(),
  clientId: text('client_id')
    .notNull()
    .references(() => oauthClients.id, { onDelete: 'cascade' }),
  userId: text('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  redirectUri: text('redirect_uri').notNull(),
  codeChallenge: text('code_challenge').notNull(),
  scope: text('scope').notNull().default(''),
  resource: text('resource'),
  expiresAt: ms('expires_at').notNull(),
  usedAt: ms('used_at'),
});

export const apiTokens = sqliteTable(
  'api_tokens',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    kind: text('kind', { enum: ['pat', 'oauth_access', 'oauth_refresh'] }).notNull(),
    name: text('name').notNull(),
    clientId: text('client_id').references(() => oauthClients.id, { onDelete: 'cascade' }),
    /** Groups an OAuth grant's access + refresh tokens so revoking one revokes all. */
    grantId: text('grant_id'),
    tokenHash: text('token_hash').notNull().unique(),
    prefix: text('prefix').notNull(),
    scope: text('scope').notNull().default(''),
    createdAt: now('created_at'),
    lastUsedAt: ms('last_used_at'),
    expiresAt: ms('expires_at'),
    revokedAt: ms('revoked_at'),
  },
  (t) => [index('api_tokens_user').on(t.userId), index('api_tokens_grant').on(t.grantId)],
);

/** Every table the host owns in the account object. */
export const hostTables = {
  users,
  authSessions,
  teams,
  teamMembers,
  teamInvites,
  oauthClients,
  oauthRequests,
  oauthCodes,
  apiTokens,
};

export type UserRow = typeof users.$inferSelect;
