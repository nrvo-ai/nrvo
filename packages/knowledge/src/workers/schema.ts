// The knowledge module's tables on SQLite: the Postgres tables (../schema.ts) column for column,
// in SQLite types. Timestamps are ms integers; aliases, tags, doc ids and selectors are JSON text;
// user ids are plain ids (users live in the account object). wiki_pages has no `search` column:
// keyword search is the FTS5 table `wiki_pages_fts` (fts.sql, a custom migration with its
// triggers).
//
// Both kinds of object get every table. A space object holds its space's pages (`show_id` set);
// a team object holds the team's shared wiki (`team_id` set, `show_id` null) and the team index:
// a derived copy of every space page's names, kind and [[link]] targets (wiki_index_pages,
// wiki_index_links), fed by the spaces' outboxes and rebuilt by graph.resend. Nothing lives only
// in the index.

import { sql } from 'drizzle-orm';
import {
  index,
  integer,
  primaryKey,
  real,
  sqliteTable,
  text,
  uniqueIndex,
} from 'drizzle-orm/sqlite-core';

const ms = (name: string) => integer(name, { mode: 'timestamp_ms' });
const now = (name: string) =>
  ms(name)
    .notNull()
    .$defaultFn(() => new Date());
const json = <T>(name: string) => text(name, { mode: 'json' }).$type<T>();
const VIA = ['web', 'mcp', 'companion', 'worker', 'system'] as const;

/** Wiki pages (../schema.ts wikiPages): exactly one of showId (a space) and teamId is set. */
export const wikiPages = sqliteTable(
  'wiki_pages',
  {
    id: text('id').primaryKey(),
    showId: text('show_id'),
    teamId: text('team_id'),
    kind: text('kind').notNull(),
    title: text('title').notNull(),
    titleNorm: text('title_norm').notNull(),
    bodyMd: text('body_md').notNull().default(''),
    aliases: json<string[]>('aliases').notNull().default(sql`'[]'`),
    sessionId: text('session_id'),
    revision: integer('revision').notNull().default(1),
    createdBy: text('created_by'),
    updatedBy: text('updated_by'),
    createdAt: now('created_at'),
    updatedAt: now('updated_at'),
    deletedAt: ms('deleted_at'),
  },
  (t) => [
    uniqueIndex('wiki_pages_title').on(t.showId, t.titleNorm).where(sql`deleted_at is null`),
    uniqueIndex('wiki_pages_team_title')
      .on(t.teamId, t.titleNorm)
      .where(sql`deleted_at is null and team_id is not null`),
    index('wiki_pages_show').on(t.showId),
    index('wiki_pages_session').on(t.sessionId),
    uniqueIndex('wiki_pages_one_hub').on(t.showId).where(sql`kind = 'hub' and deleted_at is null`),
  ],
);
export type PageRow = typeof wikiPages.$inferSelect;

export const wikiRevisions = sqliteTable(
  'wiki_revisions',
  {
    pageId: text('page_id').notNull(),
    revision: integer('revision').notNull(),
    title: text('title').notNull(),
    kind: text('kind').notNull(),
    bodyMd: text('body_md').notNull(),
    aliases: json<string[]>('aliases').notNull(),
    authorId: text('author_id'),
    via: text('via', { enum: VIA }).notNull(),
    at: now('at'),
  },
  (t) => [primaryKey({ columns: [t.pageId, t.revision] })],
);

/** The distinct [[link]] targets of each page's current body (../schema.ts wikiLinks). */
export const wikiLinks = sqliteTable(
  'wiki_links',
  {
    fromPageId: text('from_page_id').notNull(),
    targetNorm: text('target_norm').notNull(),
    target: text('target').notNull(),
    ord: integer('ord').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.fromPageId, t.targetNorm] }),
    index('wiki_links_target').on(t.targetNorm),
  ],
);

/** Source (recording) citations of each page's current body (../schema.ts wikiCitations). */
export const wikiCitations = sqliteTable(
  'wiki_citations',
  {
    fromPageId: text('from_page_id').notNull(),
    ord: integer('ord').notNull(),
    sessionId: text('session_id').notNull(),
    startSec: real('start_sec').notNull(),
    endSec: real('end_sec'),
    label: text('label').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.fromPageId, t.ord] }),
    index('wiki_citations_session').on(t.sessionId),
  ],
);

/** Upload slots of wiki.createUpload (unused while Study has no wiki uploads). */
export const wikiUploads = sqliteTable(
  'wiki_uploads',
  {
    id: text('id').primaryKey(),
    objectKey: text('object_key').notNull(),
    expiresAt: ms('expires_at').notNull(),
    createdAt: now('created_at'),
  },
  (t) => [index('wiki_uploads_expires').on(t.expiresAt)],
);

/** `@doc:` quote citations of each page's current body (../schema.ts wikiDocCitations). */
export const wikiDocCitations = sqliteTable(
  'wiki_doc_citations',
  {
    fromPageId: text('from_page_id').notNull(),
    ord: integer('ord').notNull(),
    docId: text('doc_id').notNull(),
    selector: json<{ exact: string; prefix?: string; suffix?: string }>('selector').notNull(),
    label: text('label').notNull(),
    snapshotId: text('snapshot_id'),
    sectionPath: text('section_path'),
  },
  (t) => [
    primaryKey({ columns: [t.fromPageId, t.ord] }),
    index('wiki_doc_citations_doc').on(t.docId),
  ],
);

/** `## Claims` items (../schema.ts wikiClaims). */
export const wikiClaims = sqliteTable(
  'wiki_claims',
  {
    pageId: text('page_id').notNull(),
    anchor: text('anchor').notNull(),
    ord: integer('ord').notNull(),
    text: text('text').notNull(),
    hash: text('hash').notNull(),
    status: text('status').notNull(),
    applies: text('applies').notNull().default(''),
    checked: text('checked').notNull().default(''),
    tags: json<string[]>('tags').notNull().default(sql`'[]'`),
    docIds: json<string[]>('doc_ids').notNull().default(sql`'[]'`),
    sourceCites: integer('source_cites').notNull().default(0),
    changedAt: now('changed_at'),
  },
  (t) => [primaryKey({ columns: [t.pageId, t.anchor] })],
);

/** Agent-side gate results of skill and agent pages (../schema.ts wikiGateResults). */
export const wikiGateResults = sqliteTable(
  'wiki_gate_results',
  {
    id: text('id').primaryKey(),
    pageId: text('page_id').notNull(),
    gate: text('gate', { enum: ['evals', 'trigger', 'security', 'validation'] }).notNull(),
    result: text('result', { enum: ['pass', 'pass_with_notes', 'fail'] }).notNull(),
    revision: integer('revision').notNull(),
    runId: text('run_id').notNull(),
    details: text('details').notNull().default(''),
    createdBy: text('created_by'),
    via: text('via', { enum: VIA }).notNull(),
    createdAt: now('created_at'),
  },
  (t) => [index('wiki_gate_results_page').on(t.pageId, t.gate, t.createdAt)],
);

/** Human approvals of a skill or agent page revision (../schema.ts wikiApprovals). */
export const wikiApprovals = sqliteTable(
  'wiki_approvals',
  {
    id: text('id').primaryKey(),
    pageId: text('page_id').notNull(),
    revision: integer('revision').notNull(),
    approvedBy: text('approved_by'),
    note: text('note').notNull().default(''),
    createdAt: now('created_at'),
  },
  (t) => [index('wiki_approvals_page').on(t.pageId, t.createdAt)],
);

/** Team index: one row per live page of the team's spaces (team objects only; derived). */
export const wikiIndexPages = sqliteTable(
  'wiki_index_pages',
  {
    id: text('id').primaryKey(),
    spaceId: text('space_id').notNull(),
    kind: text('kind').notNull(),
    title: text('title').notNull(),
    titleNorm: text('title_norm').notNull(),
    aliases: json<string[]>('aliases').notNull(),
    sessionId: text('session_id'),
    revision: integer('revision').notNull(),
    updatedAt: ms('updated_at').notNull(),
    updatedBy: text('updated_by'),
  },
  (t) => [index('wiki_index_pages_space').on(t.spaceId)],
);

/** Team index: the [[link]] targets of each indexed page (team objects only; derived). */
export const wikiIndexLinks = sqliteTable(
  'wiki_index_links',
  {
    fromPageId: text('from_page_id').notNull(),
    targetNorm: text('target_norm').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.fromPageId, t.targetNorm] }),
    index('wiki_index_links_target').on(t.targetNorm),
  ],
);

/**
 * Names of the people who wrote here (users live in the account object): set from the actor on
 * every write, so page summaries name their last editor without a call to the account.
 */
export const wikiUsers = sqliteTable('wiki_users', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
});
