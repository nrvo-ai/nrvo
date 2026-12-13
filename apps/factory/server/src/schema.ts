// Factory's own tables, in the `factory` Postgres schema. Kernel tables live in the `kernel`
// schema; db.ts hands one drizzle client both.

import { teams, users } from '@nrvo/kernel';
import { sql } from 'drizzle-orm';
import {
  boolean,
  index,
  integer,
  jsonb,
  pgSchema,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core';

export const FACTORY_SCHEMA = 'factory';
export const factory = pgSchema(FACTORY_SCHEMA);

const ts = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });
const created = () => ts('created_at').notNull().defaultNow();

export const CARD_LANES = [
  'requested',
  'starting',
  'building',
  'in_review',
  'merged',
  'blocked',
  'closed',
] as const;
export type CardLane = (typeof CARD_LANES)[number];

export const MESSAGE_KINDS = [
  'comment',
  'review',
  'review_comment',
  'mention',
  'new_request',
  'ci_failed',
  'conflict',
  'merged',
  'closed',
  'reopened',
  'stop',
] as const;
export const MESSAGE_STATES = ['held', 'pending', 'delivered', 'answered', 'dismissed'] as const;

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

/** A GitHub App installation; `teamId` is null until a team member claims it. */
export const installations = factory.table(
  'installations',
  {
    /** The GitHub installation id. */
    id: text('id').primaryKey(),
    teamId: text('team_id').references(() => teams.id, { onDelete: 'cascade' }),
    accountLogin: text('account_login').notNull(),
    accountType: text('account_type', { enum: ['User', 'Organization'] }).notNull(),
    claimedBy: text('claimed_by').references(() => users.id, { onDelete: 'set null' }),
    suspended: boolean('suspended').notNull().default(false),
    createdAt: created(),
  },
  (t) => [index('installations_team').on(t.teamId)],
);

export const repos = factory.table(
  'repos',
  {
    /** The GitHub repository id. */
    id: text('id').primaryKey(),
    installationId: text('installation_id')
      .notNull()
      .references(() => installations.id, { onDelete: 'cascade' }),
    fullName: text('full_name').notNull(),
    createdAt: created(),
  },
  (t) => [
    uniqueIndex('repos_full_name').on(t.fullName),
    index('repos_installation').on(t.installationId),
  ],
);

/** One pending "Install the GitHub App" round trip: who started it, for which team. Single use. */
export const installStates = factory.table('install_states', {
  state: text('state').primaryKey(),
  teamId: text('team_id')
    .notNull()
    .references(() => teams.id, { onDelete: 'cascade' }),
  userId: text('user_id')
    .notNull()
    .references(() => users.id, { onDelete: 'cascade' }),
  expiresAt: ts('expires_at').notNull(),
  createdAt: created(),
});

export const orchestrators = factory.table(
  'orchestrators',
  {
    id: text('id').primaryKey(),
    teamId: text('team_id')
      .notNull()
      .references(() => teams.id, { onDelete: 'cascade' }),
    userId: text('user_id').references(() => users.id, { onDelete: 'set null' }),
    keyHash: text('key_hash').notNull(),
    host: text('host').notNull(),
    lastSeenAt: ts('last_seen_at'),
    retiredAt: ts('retired_at'),
    createdAt: created(),
  },
  (t) => [index('orchestrators_team').on(t.teamId), uniqueIndex('orchestrators_key').on(t.keyHash)],
);

export const cards = factory.table(
  'cards',
  {
    id: text('id').primaryKey(),
    teamId: text('team_id')
      .notNull()
      .references(() => teams.id, { onDelete: 'cascade' }),
    repoId: text('repo_id')
      .notNull()
      .references(() => repos.id, { onDelete: 'cascade' }),
    title: text('title').notNull(),
    body: text('body').notNull().default(''),
    source: text('source', { enum: ['issue', 'pr', 'web'] }).notNull(),
    sourceNumber: integer('source_number'),
    issueNumber: integer('issue_number'),
    lane: text('lane', { enum: CARD_LANES }).notNull().default('requested'),
    /** Legacy (the old hold queue, closed by migration 0005): nothing sets it any more; agents never see a held card. */
    held: boolean('held').notNull().default(false),
    prevLane: text('prev_lane', { enum: CARD_LANES }),
    blockedReason: text('blocked_reason'),
    orchestratorId: text('orchestrator_id').references(() => orchestrators.id, {
      onDelete: 'set null',
    }),
    /** The lead working the card (no foreign key: leads reference cards). */
    leadId: text('lead_id'),
    createdBy: text('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: created(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [index('cards_team_lane').on(t.teamId, t.lane), index('cards_repo').on(t.repoId)],
);

/** A lead agent. Unique on (repo of its card, label) while not retired: enforced in the ops. */
export const leads = factory.table(
  'leads',
  {
    id: text('id').primaryKey(),
    teamId: text('team_id')
      .notNull()
      .references(() => teams.id, { onDelete: 'cascade' }),
    /** The person who registered the lead; its key works only when they are signed in. */
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    cardId: text('card_id')
      .notNull()
      .references(() => cards.id, { onDelete: 'cascade' }),
    feature: text('feature').notNull(),
    label: text('label').notNull(),
    branch: text('branch').notNull(),
    prNumber: integer('pr_number'),
    adopted: boolean('adopted').notNull().default(false),
    keyHash: text('key_hash').notNull(),
    host: text('host').notNull(),
    tmuxSession: text('tmux_session').notNull(),
    state: text('state', { enum: ['active', 'parked', 'retired'] })
      .notNull()
      .default('active'),
    lastSeenAt: ts('last_seen_at'),
    createdAt: created(),
  },
  (t) => [index('leads_card').on(t.cardId), index('leads_team_state').on(t.teamId, t.state)],
);

export const messages = factory.table(
  'messages',
  {
    id: text('id').primaryKey(),
    teamId: text('team_id')
      .notNull()
      .references(() => teams.id, { onDelete: 'cascade' }),
    target: text('target', { enum: ['orchestrator', 'lead'] }).notNull(),
    leadId: text('lead_id').references(() => leads.id, { onDelete: 'cascade' }),
    cardId: text('card_id').references(() => cards.id, { onDelete: 'cascade' }),
    kind: text('kind', { enum: MESSAGE_KINDS }).notNull(),
    state: text('state', { enum: MESSAGE_STATES }).notNull(),
    repoFullName: text('repo_full_name').notNull(),
    /** The issue or pull request number. */
    number: integer('number').notNull(),
    /**
     * The dedupe key: GitHub's id prefixed by what it numbers (`issue:`, `comment:`, `review:`,
     * `review_comment:`, `suite:<id>:<pr>`; `delivery:` and `conflict:` for events without one),
     * since those id spaces overlap.
     */
    githubId: text('github_id'),
    url: text('url').notNull(),
    authorLogin: text('author_login').notNull(),
    authorAssociation: text('author_association').notNull(),
    body: text('body').notNull().default(''),
    replyUrl: text('reply_url'),
    deliveredAt: ts('delivered_at'),
    answeredAt: ts('answered_at'),
    createdAt: created(),
  },
  (t) => [
    index('messages_team_state').on(t.teamId, t.state),
    index('messages_lead_state').on(t.leadId, t.state),
    uniqueIndex('messages_kind_github_id').on(t.kind, t.githubId).where(sql`github_id is not null`),
  ],
);

export const issueLinks = factory.table(
  'issue_links',
  {
    leadId: text('lead_id')
      .notNull()
      .references(() => leads.id, { onDelete: 'cascade' }),
    repoId: text('repo_id')
      .notNull()
      .references(() => repos.id, { onDelete: 'cascade' }),
    issueNumber: integer('issue_number').notNull(),
    createdAt: created(),
  },
  (t) => [primaryKey({ columns: [t.leadId, t.repoId, t.issueNumber] })],
);

export const pulls = factory.table(
  'pulls',
  {
    repoId: text('repo_id')
      .notNull()
      .references(() => repos.id, { onDelete: 'cascade' }),
    number: integer('number').notNull(),
    state: text('state').notNull(),
    draft: boolean('draft').notNull().default(false),
    merged: boolean('merged').notNull().default(false),
    mergeable: boolean('mergeable'),
    headSha: text('head_sha').notNull(),
    labels: jsonb('labels').$type<string[]>().notNull().default([]),
    ciConclusion: text('ci_conclusion'),
    createdAt: created(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.repoId, t.number] })],
);

export const webhookDeliveries = factory.table('webhook_deliveries', {
  /** The X-GitHub-Delivery id. */
  id: text('id').primaryKey(),
  receivedAt: ts('received_at').notNull().defaultNow(),
  createdAt: created(),
});
