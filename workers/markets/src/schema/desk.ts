// A desk object's tables: the team's authored market data (exposures, labels, memberships, notes),
// beside the kernel's change log and the host's outbox. Migrations: drizzle/desk
// (`npm run db:generate`). Every write records its change (ctx.record) with before/after
// snapshots: undo restores them, and an authored snapshot as of a change sequence is rebuilt from
// the log, so a column added here is also part of every later snapshot.
//
// Ids are scoped to the desk (`newScopedId(prefix, { kind: 'desk', id: teamId })`). Entity ids
// (fromId, toId, an asset member) are the analysis service's, never tickers.

import { index, integer, real, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';
import { ms, now } from './columns.ts';

export const EXPOSURE_KINDS = [
  'supplier',
  'customer',
  'input_cost',
  'competitor',
  'holding',
  'route',
  'other',
] as const;
export const EXPOSURE_EFFECTS = ['positive', 'negative', 'unknown'] as const;

/** A filing reference (SEC accession number, section, quoted text) or a documents quote anchor. */
export type Citation = { accession: string; section: string; quote: string } | { anchor: string };

/** What a label's evidence names: an exposure id, a quote anchor, a filing or a run's result. */
export type Evidence = {
  kind: 'exposure' | 'anchor' | 'filing' | 'run';
  ref: string;
  runId?: string;
};

/** What a note refers to: any authored item, an entity, a quote anchor, a filing or a run. */
export type NoteRef = {
  kind: 'exposure' | 'label' | 'note' | 'entity' | 'anchor' | 'filing' | 'run';
  ref: string;
  runId?: string;
};

/** A directed link from one reference entity to another, with the kind and strength judged. */
export const exposures = sqliteTable(
  'exposures',
  {
    id: text('id').primaryKey(),
    fromId: text('from_id').notNull(),
    toId: text('to_id').notNull(),
    kind: text('kind', { enum: EXPOSURE_KINDS }).notNull(),
    effect: text('effect', { enum: EXPOSURE_EFFECTS }).notNull(),
    /** 0..1, as judged by whoever wrote it. */
    strength: real('strength').notNull(),
    /** The date the citations speak for (valid time), YYYY-MM-DD. */
    citationDate: text('citation_date'),
    citations: text('citations', { mode: 'json' }).$type<Citation[]>().notNull().default([]),
    note: text('note').notNull().default(''),
    createdAt: now('created_at'),
    updatedAt: ms('updated_at').notNull(),
  },
  (t) => [index('exposures_from').on(t.fromId), index('exposures_to').on(t.toId)],
);

/** A named group of assets (level 0) or of labels below it (level 1+). */
export const labels = sqliteTable('labels', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  description: text('description').notNull().default(''),
  level: integer('level').notNull(),
  /** The specialist that wrote it. */
  specialist: text('specialist').notNull(),
  weighting: text('weighting', { enum: ['equal'] })
    .notNull()
    .default('equal'),
  evidence: text('evidence', { mode: 'json' }).$type<Evidence[]>().notNull().default([]),
  createdAt: now('created_at'),
  updatedAt: ms('updated_at').notNull(),
});

/**
 * An asset or child label in a label, with optional valid time (`since`, `until`: YYYY-MM-DD).
 * Ending a membership sets `until`; removing one deletes the row (it was a mistake).
 */
export const memberships = sqliteTable(
  'memberships',
  {
    id: text('id').primaryKey(),
    labelId: text('label_id').notNull(),
    memberKind: text('member_kind', { enum: ['asset', 'label'] }).notNull(),
    memberId: text('member_id').notNull(),
    since: text('since'),
    until: text('until'),
    createdAt: now('created_at'),
    updatedAt: ms('updated_at').notNull(),
  },
  (t) => [
    uniqueIndex('memberships_member').on(t.labelId, t.memberKind, t.memberId),
    index('memberships_of').on(t.memberKind, t.memberId),
  ],
);

/** A note or a longer write-up, referring to authored items and computed results. */
export const notes = sqliteTable('notes', {
  id: text('id').primaryKey(),
  kind: text('kind', { enum: ['note', 'writeup'] }).notNull(),
  title: text('title').notNull(),
  body: text('body').notNull(),
  refs: text('refs', { mode: 'json' }).$type<NoteRef[]>().notNull().default([]),
  createdAt: now('created_at'),
  updatedAt: ms('updated_at').notNull(),
});

export type ExposureRow = typeof exposures.$inferSelect;
export type LabelRow = typeof labels.$inferSelect;
export type MembershipRow = typeof memberships.$inferSelect;
export type NoteRow = typeof notes.$inferSelect;

export const RUN_SCOPES = ['full', 'authored'] as const;
export const RUN_STATUSES = ['queued', 'started', 'failed'] as const;

/**
 * An analysis run the desk asked for: the authored data as of change `snapshot_seq`, sent to the
 * service by the outbox (`run.start`). `queued` until the service accepts it (`service_run_id`
 * set, `started`) or refuses it (`failed`, `error` says why); while it waits, `error` holds the
 * last delivery's failure. Not authored data: no change log, no undo.
 */
export const runs = sqliteTable(
  'runs',
  {
    id: text('id').primaryKey(),
    scope: text('scope', { enum: RUN_SCOPES }).notNull(),
    snapshotSeq: integer('snapshot_seq').notNull(),
    serviceRunId: text('service_run_id'),
    status: text('status', { enum: RUN_STATUSES }).notNull().default('queued'),
    error: text('error'),
    /** The user id of whoever asked, or `system:<name>` for the system (`system:nightly`: the desk's alarm). */
    requestedBy: text('requested_by').notNull(),
    createdAt: now('created_at'),
  },
  (t) => [index('runs_created').on(t.createdAt)],
);

export type RunRow = typeof runs.$inferSelect;
