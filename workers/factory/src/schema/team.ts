// Factory's tables in a team object (one Durable Object per team). Every row belongs to that
// one team; ids of cards, leads, messages, orchestrators and repos are scoped ids naming it
// (`newScopedId(prefix, { kind: 'team', id: teamId })`). Migrations: drizzle/team.
//
// Users and installations live in the account object: their ids here are plain text.

import { sql } from 'drizzle-orm';
import {
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  uniqueIndex,
} from 'drizzle-orm/sqlite-core';
import { bool, ms, now } from './columns.ts';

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

export const repos = sqliteTable(
  'repos',
  {
    id: text('id').primaryKey(),
    /** The GitHub repository id. */
    githubId: text('github_id').notNull(),
    /** The installation (account object) the repo came with. */
    installationId: text('installation_id').notNull(),
    fullName: text('full_name').notNull(),
    createdAt: now('created_at'),
  },
  (t) => [
    uniqueIndex('repos_github_id').on(t.githubId),
    uniqueIndex('repos_full_name').on(t.fullName),
    index('repos_installation').on(t.installationId),
  ],
);

export const orchestrators = sqliteTable(
  'orchestrators',
  {
    id: text('id').primaryKey(),
    teamId: text('team_id').notNull(),
    userId: text('user_id'),
    keyHash: text('key_hash').notNull(),
    host: text('host').notNull(),
    lastSeenAt: ms('last_seen_at'),
    retiredAt: ms('retired_at'),
    createdAt: now('created_at'),
  },
  (t) => [index('orchestrators_team').on(t.teamId), uniqueIndex('orchestrators_key').on(t.keyHash)],
);

export const cards = sqliteTable(
  'cards',
  {
    id: text('id').primaryKey(),
    teamId: text('team_id').notNull(),
    repoId: text('repo_id')
      .notNull()
      .references(() => repos.id, { onDelete: 'cascade' }),
    title: text('title').notNull(),
    body: text('body').notNull().default(''),
    source: text('source', { enum: ['issue', 'pr', 'web'] }).notNull(),
    sourceNumber: integer('source_number'),
    issueNumber: integer('issue_number'),
    lane: text('lane', { enum: CARD_LANES }).notNull().default('requested'),
    /** An outsider's request: hidden from agents until a person approves it. */
    held: bool('held').notNull().default(false),
    prevLane: text('prev_lane', { enum: CARD_LANES }),
    blockedReason: text('blocked_reason'),
    orchestratorId: text('orchestrator_id').references(() => orchestrators.id, {
      onDelete: 'set null',
    }),
    /** The lead working the card (no foreign key: leads reference cards). */
    leadId: text('lead_id'),
    createdBy: text('created_by'),
    createdAt: now('created_at'),
    updatedAt: now('updated_at'),
  },
  (t) => [index('cards_team_lane').on(t.teamId, t.lane), index('cards_repo').on(t.repoId)],
);

/** A lead agent. Unique on (repo of its card, label) while not retired: enforced in the ops. */
export const leads = sqliteTable(
  'leads',
  {
    id: text('id').primaryKey(),
    teamId: text('team_id').notNull(),
    /** The person who registered the lead; its key works only when they are signed in. */
    userId: text('user_id').notNull(),
    cardId: text('card_id')
      .notNull()
      .references(() => cards.id, { onDelete: 'cascade' }),
    feature: text('feature').notNull(),
    label: text('label').notNull(),
    branch: text('branch').notNull(),
    prNumber: integer('pr_number'),
    adopted: bool('adopted').notNull().default(false),
    keyHash: text('key_hash').notNull(),
    host: text('host').notNull(),
    tmuxSession: text('tmux_session').notNull(),
    state: text('state', { enum: ['active', 'parked', 'retired'] })
      .notNull()
      .default('active'),
    lastSeenAt: ms('last_seen_at'),
    createdAt: now('created_at'),
  },
  (t) => [index('leads_card').on(t.cardId), index('leads_team_state').on(t.teamId, t.state)],
);

export const messages = sqliteTable(
  'messages',
  {
    id: text('id').primaryKey(),
    teamId: text('team_id').notNull(),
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
    deliveredAt: ms('delivered_at'),
    answeredAt: ms('answered_at'),
    createdAt: now('created_at'),
  },
  (t) => [
    index('messages_team_state').on(t.teamId, t.state),
    index('messages_lead_state').on(t.leadId, t.state),
    uniqueIndex('messages_kind_github_id').on(t.kind, t.githubId).where(sql`github_id is not null`),
  ],
);

export const issueLinks = sqliteTable(
  'issue_links',
  {
    leadId: text('lead_id')
      .notNull()
      .references(() => leads.id, { onDelete: 'cascade' }),
    repoId: text('repo_id')
      .notNull()
      .references(() => repos.id, { onDelete: 'cascade' }),
    issueNumber: integer('issue_number').notNull(),
    createdAt: now('created_at'),
  },
  (t) => [primaryKey({ columns: [t.leadId, t.repoId, t.issueNumber] })],
);

export const pulls = sqliteTable(
  'pulls',
  {
    repoId: text('repo_id')
      .notNull()
      .references(() => repos.id, { onDelete: 'cascade' }),
    number: integer('number').notNull(),
    state: text('state').notNull(),
    draft: bool('draft').notNull().default(false),
    merged: bool('merged').notNull().default(false),
    mergeable: bool('mergeable'),
    headSha: text('head_sha').notNull(),
    labels: text('labels', { mode: 'json' }).$type<string[]>().notNull().default([]),
    ciConclusion: text('ci_conclusion'),
    createdAt: now('created_at'),
    updatedAt: now('updated_at'),
  },
  (t) => [primaryKey({ columns: [t.repoId, t.number] })],
);

/**
 * Webhook deliveries this team object has applied (github.event), with what the apply returned:
 * a Workflow step retried after its apply committed gets the same answer and writes nothing.
 */
export const appliedDeliveries = sqliteTable('applied_deliveries', {
  deliveryId: text('delivery_id').primaryKey(),
  result: text('result', { mode: 'json' }).notNull(),
  createdAt: now('created_at'),
});
