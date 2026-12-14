// The kernel's tables, in the `kernel` Postgres schema: identity, tenancy (teams), credentials,
// the change log, the job queue and the embedding cache. Modules reference these (foreign keys
// point down: module → kernel); the kernel never references a module's table. Columns that hold
// a variant's scope ids (changes.session_id / show_id, jobs.session_id / show_id) are plain ids:
// the variant deletes their rows when it deletes the scope (see its delete ops).

import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  halfvec,
  index,
  integer,
  jsonb,
  pgSchema,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core';
import type { Via } from './contract.ts';
import { KERNEL_SCHEMA } from './db.ts';
import type { ChangeEntity, JobKind } from './register.ts';

export const kernel = pgSchema(KERNEL_SCHEMA);

const ts = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });
const created = () => ts('created_at').notNull().defaultNow();

// ── people & access ─────────────────────────────────────────

export const users = kernel.table('users', {
  id: text('id').primaryKey(),
  email: text('email').notNull().unique(),
  googleSub: text('google_sub').unique(),
  name: text('name').notNull().default(''),
  pictureUrl: text('picture_url'),
  status: text('status', { enum: ['pending', 'active', 'disabled'] })
    .notNull()
    .default('pending'),
  isSuperadmin: boolean('is_superadmin').notNull().default(false),
  createdAt: created(),
  lastLoginAt: ts('last_login_at'),
});

export const authSessions = kernel.table(
  'auth_sessions',
  {
    idHash: text('id_hash').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    createdAt: created(),
    expiresAt: ts('expires_at').notNull(),
    userAgent: text('user_agent'),
  },
  (t) => [index('auth_sessions_user').on(t.userId)],
);

export const teams = kernel.table('teams', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  createdAt: created(),
});

export const teamMembers = kernel.table(
  'team_members',
  {
    teamId: text('team_id')
      .notNull()
      .references(() => teams.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    role: text('role', { enum: ['owner', 'admin', 'member'] }).notNull(),
    joinedAt: ts('joined_at').notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.teamId, t.userId] }),
    uniqueIndex('team_one_owner').on(t.teamId).where(sql`role = 'owner'`),
    index('team_members_user').on(t.userId),
  ],
);

export const teamInvites = kernel.table(
  'team_invites',
  {
    teamId: text('team_id')
      .notNull()
      .references(() => teams.id, { onDelete: 'cascade' }),
    email: text('email').notNull(),
    role: text('role', { enum: ['admin', 'member'] }).notNull(),
    invitedBy: text('invited_by').references(() => users.id, { onDelete: 'set null' }),
    invitedAt: ts('invited_at').notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.teamId, t.email] }), index('team_invites_email').on(t.email)],
);

// ── agent credentials ───────────────────────────────────────

export const oauthClients = kernel.table('oauth_clients', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  redirectUris: jsonb('redirect_uris').$type<string[]>().notNull(),
  metadata: jsonb('metadata').notNull().default({}),
  createdAt: created(),
});

/** An /oauth/authorize request waiting for the signed-in user's consent in the SPA. */
export const oauthRequests = kernel.table('oauth_requests', {
  id: text('id').primaryKey(),
  clientId: text('client_id')
    .notNull()
    .references(() => oauthClients.id, { onDelete: 'cascade' }),
  redirectUri: text('redirect_uri').notNull(),
  codeChallenge: text('code_challenge').notNull(),
  state: text('state'),
  scope: text('scope').notNull().default(''),
  resource: text('resource'),
  createdAt: created(),
  expiresAt: ts('expires_at').notNull(),
});

export const oauthCodes = kernel.table('oauth_codes', {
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
  expiresAt: ts('expires_at').notNull(),
  usedAt: ts('used_at'),
});

export const apiTokens = kernel.table(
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
    createdAt: created(),
    lastUsedAt: ts('last_used_at'),
    expiresAt: ts('expires_at'),
    revokedAt: ts('revoked_at'),
  },
  (t) => [index('api_tokens_user').on(t.userId), index('api_tokens_grant').on(t.grantId)],
);

// ── change log ──────────────────────────────────────────────

const viaEnum = ['web', 'mcp', 'companion', 'worker', 'system'] as const satisfies readonly Via[];

export const changes = kernel.table(
  'changes',
  {
    id: text('id').primaryKey(),
    at: ts('at').notNull().defaultNow(),
    actorId: text('actor_id').references(() => users.id, { onDelete: 'set null' }),
    via: text('via', { enum: viaEnum }).notNull(),
    clientName: text('client_name'),
    tokenId: text('token_id'),
    op: text('op').notNull(),
    /** Owned by the module that registered it (registerChangeEntity). */
    entity: text('entity').$type<ChangeEntity>().notNull(),
    entityId: text('entity_id').notNull(),
    kind: text('kind', { enum: ['create', 'update', 'delete'] }).notNull(),
    summary: text('summary').notNull(),
    /** Variant scope ids (AutoLogger: session, show); no foreign key, see the file comment. */
    sessionId: text('session_id'),
    /** Null only for team-level changes (team wiki pages), which carry teamId instead. */
    showId: text('show_id'),
    teamId: text('team_id').references(() => teams.id, { onDelete: 'cascade' }),
    before: jsonb('before'),
    after: jsonb('after'),
    revertedAt: ts('reverted_at'),
    revertOf: text('revert_of'),
    /** Shared by every change one op call wrote (null on rows from before groups existed). */
    groupId: text('group_id'),
  },
  (t) => [
    index('changes_session').on(t.sessionId, t.at),
    index('changes_show').on(t.showId, t.at),
    index('changes_team').on(t.teamId, t.at).where(sql`team_id is not null`),
    index('changes_entity').on(t.entity, t.entityId, t.at),
    // changes.list entityId alone (#430).
    index('changes_entity_id').on(t.entityId, t.at),
    index('changes_group').on(t.groupId),
    // The show's MCP clients and Companion devices (shows.get): a skip scan over this index reads
    // one entry per distinct name instead of every change of the show.
    index('changes_show_client')
      .on(t.showId, t.via, t.clientName)
      .where(sql`${t.clientName} is not null`),
    check('changes_scope', sql`show_id is not null or team_id is not null`),
  ],
);

// ── jobs ────────────────────────────────────────────────────

export const jobs = kernel.table(
  'jobs',
  {
    id: text('id').primaryKey(),
    /** A kind some module registered a handler for. */
    kind: text('kind').$type<JobKind>().notNull(),
    status: text('status', { enum: ['queued', 'running', 'done', 'failed'] })
      .notNull()
      .default('queued'),
    /** Variant scope ids (AutoLogger: session; show for show-level jobs); plain ids. */
    sessionId: text('session_id'),
    showId: text('show_id'),
    payload: jsonb('payload').notNull().default({}),
    actorId: text('actor_id').references(() => users.id, { onDelete: 'set null' }),
    error: text('error'),
    progress: text('progress'),
    attempts: integer('attempts').notNull().default(0),
    runAfter: ts('run_after').notNull().defaultNow(),
    lockedAt: ts('locked_at'),
    /** When the current (or last) attempt was claimed; cleared when the job is requeued. */
    startedAt: ts('started_at'),
    /** Failed jobs only: when someone acknowledged the failure (jobs.dismiss). */
    dismissedAt: ts('dismissed_at'),
    createdAt: created(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [
    index('jobs_queue').on(t.status, t.runAfter),
    index('jobs_session').on(t.sessionId, t.createdAt),
    index('jobs_show').on(t.showId, t.createdAt),
    // Recent finished jobs per kind (duration estimates in jobs.list).
    index('jobs_finished').on(t.kind, t.status, t.updatedAt),
    // One comment fetch queued or running per session (enqueueCommentsJob).
    uniqueIndex('jobs_one_active_comment_fetch')
      .on(t.sessionId)
      .where(sql`kind = 'youtube_comments' and status in ('queued', 'running')`),
  ],
);

/**
 * Running worker processes (heartbeat). Each worker inserts its row on start, bumps last_seen_at
 * every WORKER_HEARTBEAT_SEC and deletes it on clean shutdown; rows not seen for
 * WORKER_STALE_SEC are ignored (jobs.list etaSec sums the live ones' concurrency).
 */
export const workers = kernel.table('workers', {
  id: text('id').primaryKey(),
  concurrency: integer('concurrency').notNull(),
  /** Per job kind slot caps (WORKER_CONCURRENCY_<KIND>). */
  kindConcurrency: jsonb('kind_concurrency').notNull().default({}),
  startedAt: ts('started_at').notNull().defaultNow(),
  lastSeenAt: ts('last_seen_at').notNull().defaultNow(),
});

// ── embeddings ──────────────────────────────────────────────

/** Length of the embedding vectors (Qwen3-Embedding-4B; see embeddings.ts). */
export const EMBED_DIMS = 2560;

/** Vectors of short texts by md5 of model + text (textHash), shared by every module. */
export const textVectors = kernel.table('text_vectors', {
  hash: text('hash').primaryKey(),
  model: text('model').notNull(),
  embedding: halfvec('embedding', { dimensions: EMBED_DIMS }).notNull(),
  createdAt: created(),
});
