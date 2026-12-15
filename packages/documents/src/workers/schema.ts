// The documents module's tables on SQLite (a space's Durable Object holds its space's rows): the
// Postgres tables (../schema.ts) column for column, in SQLite types. Timestamps are ms integers,
// `authors` is JSON text, and doc_sections has no `search` column: keyword search is the FTS5
// table `doc_sections_fts` (fts.sql, a custom migration with its triggers). No host_requests:
// the arXiv spacing lives in services/fetch.
//
// One difference: a snapshot's text is not a column of doc_snapshots but parts in
// doc_snapshot_texts (a Durable Object's SQLite holds at most 2 MB in one value, and extracted
// text may be 3 million characters). `chars` is its length, null until extracted: what Postgres
// tests with `text is not null`. Read and write it with snapshotText / saveSnapshotText.

import {
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  uniqueIndex,
} from 'drizzle-orm/sqlite-core';

const ms = (name: string) => integer(name, { mode: 'timestamp_ms' });
const now = (name: string) =>
  ms(name)
    .notNull()
    .$defaultFn(() => new Date());
const bool = (name: string) => integer(name, { mode: 'boolean' });

export const SOURCE_KINDS = [
  'domain',
  'rss',
  'atom',
  'arxiv_query',
  'changelog',
  'youtube_channel',
] as const;
export const TRUST_TIERS = ['primary', 'reputable', 'community'] as const;
export const DOCUMENT_STATUSES = ['proposed', 'approved', 'rejected', 'withdrawn'] as const;
export const TRIAGE_VERDICTS = ['relevant', 'maybe', 'off-topic'] as const;

/** The allowlist: what a space trusts (../schema.ts docSources). */
export const docSources = sqliteTable(
  'doc_sources',
  {
    id: text('id').primaryKey(),
    spaceId: text('space_id').notNull(),
    teamId: text('team_id').notNull(),
    kind: text('kind', { enum: SOURCE_KINDS }).notNull(),
    value: text('value').notNull(),
    trust: text('trust', { enum: TRUST_TIERS }).notNull(),
    label: text('label'),
    notes: text('notes'),
    autoApprove: bool('auto_approve').notNull().default(false),
    pollIntervalMin: integer('poll_interval_min').notNull().default(360),
    lastPolledAt: ms('last_polled_at'),
    etag: text('etag'),
    lastModified: text('last_modified'),
    pollError: text('poll_error'),
    approvedBy: text('approved_by'),
    createdAt: now('created_at'),
    updatedAt: now('updated_at'),
  },
  (t) => [
    uniqueIndex('doc_sources_space_value').on(t.spaceId, t.kind, t.value),
    index('doc_sources_poll').on(t.kind, t.lastPolledAt),
  ],
);

/** A document a space tracks (../schema.ts documents). */
export const documents = sqliteTable(
  'documents',
  {
    id: text('id').primaryKey(),
    spaceId: text('space_id').notNull(),
    teamId: text('team_id').notNull(),
    url: text('url').notNull(),
    title: text('title'),
    authors: text('authors', { mode: 'json' }).$type<string[]>().notNull().default([]),
    publishedAt: ms('published_at'),
    sourceId: text('source_id').references(() => docSources.id, { onDelete: 'set null' }),
    trust: text('trust', { enum: TRUST_TIERS }),
    status: text('status', { enum: DOCUMENT_STATUSES }).notNull().default('proposed'),
    note: text('note'),
    proposedBy: text('proposed_by'),
    proposedVia: text('proposed_via'),
    decidedBy: text('decided_by'),
    decidedAt: ms('decided_at'),
    triageNote: text('triage_note'),
    triageTopic: text('triage_topic'),
    triageVerdict: text('triage_verdict', { enum: TRIAGE_VERDICTS }),
    triagedBy: text('triaged_by'),
    triagedAt: ms('triaged_at'),
    latestSnapshotId: text('latest_snapshot_id'),
    lastFetchedAt: ms('last_fetched_at'),
    fetchError: text('fetch_error'),
    createdAt: now('created_at'),
    updatedAt: now('updated_at'),
  },
  (t) => [
    uniqueIndex('documents_space_url').on(t.spaceId, t.url),
    index('documents_space_status').on(t.spaceId, t.status, t.createdAt),
  ],
);

/** One fetch whose bytes changed: raw bytes in R2 (`objectKey`), extracted text here. */
export const docSnapshots = sqliteTable(
  'doc_snapshots',
  {
    id: text('id').primaryKey(),
    documentId: text('document_id')
      .notNull()
      .references(() => documents.id, { onDelete: 'cascade' }),
    fetchedAt: now('fetched_at'),
    finalUrl: text('final_url').notNull(),
    contentType: text('content_type').notNull(),
    contentHash: text('content_hash').notNull(),
    etag: text('etag'),
    lastModified: text('last_modified'),
    objectKey: text('object_key'),
    sizeBytes: integer('size_bytes').notNull(),
    extractedAt: ms('extracted_at'),
    extractor: text('extractor'),
    title: text('title'),
    /** Characters of extracted text (doc_snapshot_texts); null until extracted. */
    chars: integer('chars'),
    licence: text('licence'),
    extractError: text('extract_error'),
  },
  (t) => [index('doc_snapshots_document').on(t.documentId, t.fetchedAt)],
);

/** A snapshot's extracted text, in parts of at most TEXT_PART_CHARS characters, in order. */
export const docSnapshotTexts = sqliteTable(
  'doc_snapshot_texts',
  {
    snapshotId: text('snapshot_id')
      .notNull()
      .references(() => docSnapshots.id, { onDelete: 'cascade' }),
    part: integer('part').notNull(),
    text: text('text').notNull(),
  },
  (t) => [primaryKey({ columns: [t.snapshotId, t.part] })],
);

/** A section of a snapshot's text (../schema.ts docSections, without `search`). */
export const docSections = sqliteTable(
  'doc_sections',
  {
    id: text('id').primaryKey(),
    snapshotId: text('snapshot_id')
      .notNull()
      .references(() => docSnapshots.id, { onDelete: 'cascade' }),
    ordinal: integer('ordinal').notNull(),
    path: text('path').notNull(),
    heading: text('heading').notNull(),
    level: integer('level').notNull(),
    start: integer('start').notNull(),
    end: integer('end').notNull(),
    page: integer('page'),
    text: text('text').notNull(),
    headingPath: text('heading_path'),
    docTitle: text('doc_title'),
  },
  (t) => [uniqueIndex('doc_sections_snapshot_ordinal').on(t.snapshotId, t.ordinal)],
);

/** Items seen in a feed: new ones become documents. */
export const feedItems = sqliteTable(
  'feed_items',
  {
    id: text('id').primaryKey(),
    sourceId: text('source_id')
      .notNull()
      .references(() => docSources.id, { onDelete: 'cascade' }),
    url: text('url').notNull(),
    title: text('title'),
    publishedAt: ms('published_at'),
    seenAt: now('seen_at'),
    documentId: text('document_id').references(() => documents.id, { onDelete: 'set null' }),
  },
  (t) => [uniqueIndex('feed_items_source_url').on(t.sourceId, t.url)],
);
