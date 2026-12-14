// The account object's identity tables: people, sign-in sessions, teams and their members and
// invites, OAuth clients and requests, and agent tokens. Columns as in `@nrvo/kernel-pg`'s schema,
// on SQLite: timestamps are integers (Unix ms, read as Dates), booleans integers, JSON text.
//
// Tables are created from DDL on start: the account object runs HOST_IDENTITY_DDL on
// construction, and it must match the tables below (test/schema.test.ts compares them through
// PRAGMA table_info). A versioned migration path is due before any data must be kept (plan 2).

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
/** Set by the app on insert (the DDL has no default). */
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

/** Creates the tables above (idempotent). Run with `ctx.storage.sql.exec` in the constructor. */
export const HOST_IDENTITY_DDL = `
CREATE TABLE IF NOT EXISTS users (
  id text PRIMARY KEY NOT NULL,
  email text NOT NULL UNIQUE,
  google_sub text UNIQUE,
  name text NOT NULL DEFAULT '',
  picture_url text,
  status text NOT NULL DEFAULT 'pending',
  is_superadmin integer NOT NULL DEFAULT false,
  created_at integer NOT NULL,
  last_login_at integer
);
CREATE TABLE IF NOT EXISTS auth_sessions (
  id_hash text PRIMARY KEY NOT NULL,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at integer NOT NULL,
  expires_at integer NOT NULL,
  user_agent text
);
CREATE INDEX IF NOT EXISTS auth_sessions_user ON auth_sessions (user_id);
CREATE TABLE IF NOT EXISTS teams (
  id text PRIMARY KEY NOT NULL,
  name text NOT NULL,
  created_at integer NOT NULL
);
CREATE TABLE IF NOT EXISTS team_members (
  team_id text NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role text NOT NULL,
  joined_at integer NOT NULL,
  PRIMARY KEY (team_id, user_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS team_one_owner ON team_members (team_id) WHERE role = 'owner';
CREATE INDEX IF NOT EXISTS team_members_user ON team_members (user_id);
CREATE TABLE IF NOT EXISTS team_invites (
  team_id text NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  email text NOT NULL,
  role text NOT NULL,
  invited_by text REFERENCES users(id) ON DELETE SET NULL,
  invited_at integer NOT NULL,
  PRIMARY KEY (team_id, email)
);
CREATE INDEX IF NOT EXISTS team_invites_email ON team_invites (email);
CREATE TABLE IF NOT EXISTS oauth_clients (
  id text PRIMARY KEY NOT NULL,
  name text NOT NULL,
  redirect_uris text NOT NULL,
  metadata text NOT NULL DEFAULT '{}',
  created_at integer NOT NULL
);
CREATE TABLE IF NOT EXISTS oauth_requests (
  id text PRIMARY KEY NOT NULL,
  client_id text NOT NULL REFERENCES oauth_clients(id) ON DELETE CASCADE,
  redirect_uri text NOT NULL,
  code_challenge text NOT NULL,
  state text,
  scope text NOT NULL DEFAULT '',
  resource text,
  created_at integer NOT NULL,
  expires_at integer NOT NULL
);
CREATE TABLE IF NOT EXISTS oauth_codes (
  code_hash text PRIMARY KEY NOT NULL,
  client_id text NOT NULL REFERENCES oauth_clients(id) ON DELETE CASCADE,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  redirect_uri text NOT NULL,
  code_challenge text NOT NULL,
  scope text NOT NULL DEFAULT '',
  resource text,
  expires_at integer NOT NULL,
  used_at integer
);
CREATE TABLE IF NOT EXISTS api_tokens (
  id text PRIMARY KEY NOT NULL,
  user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind text NOT NULL,
  name text NOT NULL,
  client_id text REFERENCES oauth_clients(id) ON DELETE CASCADE,
  grant_id text,
  token_hash text NOT NULL UNIQUE,
  prefix text NOT NULL,
  scope text NOT NULL DEFAULT '',
  created_at integer NOT NULL,
  last_used_at integer,
  expires_at integer,
  revoked_at integer
);
CREATE INDEX IF NOT EXISTS api_tokens_user ON api_tokens (user_id);
CREATE INDEX IF NOT EXISTS api_tokens_grant ON api_tokens (grant_id);
`;
