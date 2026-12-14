// The knowledge module's tables, in the `knowledge` Postgres schema. Foreign keys point down
// only (to kernel tables). A page's space (`show_id`) and its recap source (`session_id`) are
// plain ids: the variant calls onSpacesDeleted / onSourcesDeleted (cleanup.ts) when it deletes
// them, as the dropped cascades did.

import { teams, users } from '@nrvo/kernel-pg';
import type { Via } from '@nrvo/kernel-pg/contract';
import { sql } from 'drizzle-orm';
import {
  check,
  customType,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgSchema,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core';
import type { WikiKind } from './contract/types.ts';

export const KNOWLEDGE_SCHEMA = 'knowledge';
export const knowledge = pgSchema(KNOWLEDGE_SCHEMA);

const tsvector = customType<{ data: string }>({ dataType: () => 'tsvector' });
const ts = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });
const created = () => ts('created_at').notNull().defaultNow();
const viaEnum = ['web', 'mcp', 'companion', 'worker', 'system'] as const satisfies readonly Via[];
const kinds = [
  'person',
  'topic',
  'bit',
  'session',
  'question',
  'hub',
] as const satisfies readonly WikiKind[];

/**
 * Wiki pages live in one of two layers of a space: a space's wiki (AutoLogger: a show's;
 * `show_id` set) or its team's wiki (`team_id` set, showId null) for people, bits and topics
 * shared across spaces. Exactly one of the two is set. `session_id` is the source a recap is
 * about (a plain id; cleared when the variant deletes that source).
 */
export const wikiPages = knowledge.table(
  'wiki_pages',
  {
    id: text('id').primaryKey(),
    /** The space (AutoLogger: show) whose wiki holds the page; a plain id, see onSpacesDeleted. */
    showId: text('show_id'),
    teamId: text('team_id').references(() => teams.id, { onDelete: 'cascade' }),
    kind: text('kind', { enum: kinds }).notNull(),
    title: text('title').notNull(),
    titleNorm: text('title_norm').notNull(),
    bodyMd: text('body_md').notNull().default(''),
    aliases: jsonb('aliases').$type<string[]>().notNull().default([]),
    /** The source (AutoLogger: session) a recap is about; a plain id, see onSourcesDeleted. */
    sessionId: text('session_id'),
    revision: integer('revision').notNull().default(1),
    createdBy: text('created_by').references(() => users.id, { onDelete: 'set null' }),
    updatedBy: text('updated_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: created(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
    /** Soft delete: the page and its revisions stay so the deletion can be undone. */
    deletedAt: ts('deleted_at'),
    search: tsvector('search').generatedAlwaysAs(
      sql`to_tsvector('english', coalesce(title,'') || ' ' || coalesce(body_md,''))`,
    ),
  },
  (t) => [
    // Titles are unique among live pages only, so a deleted page's title can be reused.
    uniqueIndex('wiki_pages_title').on(t.showId, t.titleNorm).where(sql`deleted_at is null`),
    uniqueIndex('wiki_pages_team_title')
      .on(t.teamId, t.titleNorm)
      .where(sql`deleted_at is null and team_id is not null`),
    index('wiki_pages_search').using('gin', t.search),
    // The orphan sweep (AutoLogger) finds pages of deleted shows and sessions by these.
    index('wiki_pages_show').on(t.showId),
    index('wiki_pages_session').on(t.sessionId),
    // One hub (a space's main page) per space wiki.
    uniqueIndex('wiki_pages_one_hub').on(t.showId).where(sql`kind = 'hub' and deleted_at is null`),
    check('wiki_pages_layer', sql`(show_id is null) <> (team_id is null)`),
  ],
);

export const wikiRevisions = knowledge.table(
  'wiki_revisions',
  {
    pageId: text('page_id')
      .notNull()
      .references(() => wikiPages.id, { onDelete: 'cascade' }),
    revision: integer('revision').notNull(),
    title: text('title').notNull(),
    kind: text('kind').notNull(),
    bodyMd: text('body_md').notNull(),
    aliases: jsonb('aliases').$type<string[]>().notNull(),
    authorId: text('author_id').references(() => users.id, { onDelete: 'set null' }),
    via: text('via', { enum: viaEnum }).notNull(),
    at: ts('at').notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.pageId, t.revision] })],
);

/**
 * Link index: the distinct [[link]] targets of each page's current body (wikiLinkTargets), kept in
 * step with every body write and undo (indexWikiLinks), so backlinks and lint are one query.
 */
export const wikiLinks = knowledge.table(
  'wiki_links',
  {
    fromPageId: text('from_page_id')
      .notNull()
      .references(() => wikiPages.id, { onDelete: 'cascade' }),
    /** normTitle(target): what titles and aliases are matched against. */
    targetNorm: text('target_norm').notNull(),
    /** The target as first written in the body (wiki.lint reports it). */
    target: text('target').notNull(),
    /** Order of first appearance in the body. */
    ord: integer('ord').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.fromPageId, t.targetNorm] }),
    index('wiki_links_target').on(t.targetNorm),
  ],
);

/**
 * Citation index: the source citations of each page's current body (wikiCitations, repeats kept),
 * kept in step with every body write and undo like wiki_links. sessionId is as written, not a
 * foreign key: a citation may name a source that is gone or in another space (wiki.lint reports
 * those).
 */
export const wikiCitations = knowledge.table(
  'wiki_citations',
  {
    fromPageId: text('from_page_id')
      .notNull()
      .references(() => wikiPages.id, { onDelete: 'cascade' }),
    /** Order in the body. */
    ord: integer('ord').notNull(),
    sessionId: text('session_id').notNull(),
    /** Seconds from the source start (`t`). */
    startSec: doublePrecision('start_sec').notNull(),
    /** `to` as written (may be <= startSec; wiki.lint flags it), null without one. */
    endSec: doublePrecision('end_sec'),
    label: text('label').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.fromPageId, t.ord] }),
    index('wiki_citations_session').on(t.sessionId),
  ],
);

/**
 * Upload slots of wiki.createUpload: the variant's short PUT route stores the body under
 * objectKey, and wiki.upsert / wiki.patch read it from there. Expired rows are swept.
 */
export const wikiUploads = knowledge.table(
  'wiki_uploads',
  {
    id: text('id').primaryKey(),
    objectKey: text('object_key').notNull(),
    expiresAt: ts('expires_at').notNull(),
    createdAt: created(),
  },
  (t) => [index('wiki_uploads_expires').on(t.expiresAt)],
);

// ── Study extensions (configureKnowledge `extensions`): empty for a variant that leaves them off.

/**
 * Document citation index: the `[label](@doc:<docId>#"quote")` citations of each page's current
 * body, kept in step with every body write and undo like wiki_citations (a separate table because
 * wiki_citations' source columns are NOT NULL and every source query reads it). `snapshotId` and
 * `sectionPath` are where the quote was found when the body was saved (null when the document had
 * no text yet or the quote was not found): wiki.lint re-anchors from there onto the newest
 * snapshot.
 */
export const wikiDocCitations = knowledge.table(
  'wiki_doc_citations',
  {
    fromPageId: text('from_page_id')
      .notNull()
      .references(() => wikiPages.id, { onDelete: 'cascade' }),
    ord: integer('ord').notNull(),
    docId: text('doc_id').notNull(),
    /** The TextQuoteSelector as written: exact, plus prefix/suffix when given. */
    selector: jsonb('selector')
      .$type<{ exact: string; prefix?: string; suffix?: string }>()
      .notNull(),
    label: text('label').notNull(),
    snapshotId: text('snapshot_id'),
    sectionPath: text('section_path'),
  },
  (t) => [
    primaryKey({ columns: [t.fromPageId, t.ord] }),
    index('wiki_doc_citations_doc').on(t.docId),
  ],
);

/**
 * Claim index: the `## Claims` items of pages whose kind has claims, kept in step with every body
 * write and undo. `changedAt` moves only when a claim's text, status or applies-to changes, so
 * skills citing it know when to be re-checked.
 */
export const wikiClaims = knowledge.table(
  'wiki_claims',
  {
    pageId: text('page_id')
      .notNull()
      .references(() => wikiPages.id, { onDelete: 'cascade' }),
    /** `claim-N`, as `[[Page#claim-N]]` links it. */
    anchor: text('anchor').notNull(),
    ord: integer('ord').notNull(),
    text: text('text').notNull(),
    /** md5 of text, status and applies: what makes a claim "changed". */
    hash: text('hash').notNull(),
    status: text('status').notNull(),
    applies: text('applies').notNull().default(''),
    /** As written (YYYY-MM-DD expected; wiki.lint flags anything else). */
    checked: text('checked').notNull().default(''),
    tags: jsonb('tags').$type<string[]>().notNull().default([]),
    docIds: jsonb('doc_ids').$type<string[]>().notNull().default([]),
    /** Source (recording) citations on the claim line. */
    sourceCites: integer('source_cites').notNull().default(0),
    changedAt: ts('changed_at').notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.pageId, t.anchor] })],
);

/**
 * Agent-side gate results of skill and agent pages (evals, trigger check, security review,
 * plugin validation), written by wiki.recordGate. A result is current while it is newer than the
 * page's last body change and every claim the page cites.
 */
export const wikiGateResults = knowledge.table(
  'wiki_gate_results',
  {
    id: text('id').primaryKey(),
    pageId: text('page_id')
      .notNull()
      .references(() => wikiPages.id, { onDelete: 'cascade' }),
    gate: text('gate', { enum: ['evals', 'trigger', 'security', 'validation'] }).notNull(),
    result: text('result', { enum: ['pass', 'pass_with_notes', 'fail'] }).notNull(),
    /** The page revision the run checked. */
    revision: integer('revision').notNull(),
    runId: text('run_id').notNull(),
    details: text('details').notNull().default(''),
    createdBy: text('created_by').references(() => users.id, { onDelete: 'set null' }),
    via: text('via', { enum: viaEnum }).notNull(),
    createdAt: created(),
  },
  (t) => [index('wiki_gate_results_page').on(t.pageId, t.gate, t.createdAt)],
);

/**
 * Human approvals of a skill or agent page revision (wiki.approve, web only), one row per
 * approval: a revision may be approved again (after a cited claim or source changed). The newest
 * row is the page's approval; export ships it only while its revision is the page's current one.
 */
export const wikiApprovals = knowledge.table(
  'wiki_approvals',
  {
    id: text('id').primaryKey(),
    pageId: text('page_id')
      .notNull()
      .references(() => wikiPages.id, { onDelete: 'cascade' }),
    revision: integer('revision').notNull(),
    approvedBy: text('approved_by').references(() => users.id, { onDelete: 'set null' }),
    note: text('note').notNull().default(''),
    createdAt: created(),
  },
  (t) => [index('wiki_approvals_page').on(t.pageId, t.createdAt)],
);
