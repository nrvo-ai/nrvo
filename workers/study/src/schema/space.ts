// A space object's tables: its one space row and its background jobs, beside the kernel's change
// log and the host's outbox. Migrations: drizzle/space (`npm run db:generate`). Columns follow
// Postgres Study's (apps/study/server/src/schema.ts), in SQLite types (JSON as text).

import type { ExportLicense, ProposedSource } from '@nrvo/study-server/contract';
import { index, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { ms, now } from './columns.ts';

/**
 * The space this object holds (one row): a course or a research topic. Team owners and admins
 * manage it, members read and write it.
 */
export const spaces = sqliteTable('spaces', {
  id: text('id').primaryKey(),
  teamId: text('team_id').notNull(),
  name: text('name').notNull(),
  kind: text('kind', { enum: ['topic', 'course'] })
    .notNull()
    .default('topic'),
  /** Short code for citations and exports (e.g. CLAUDEDEV); unique per team (the account index). */
  code: text('code').notNull(),
  description: text('description').notNull().default(''),
  /** The seed topic map: hub titles agents start from. */
  topicMap: text('topic_map', { mode: 'json' }).$type<string[]>().notNull().default([]),
  /** Allowlist entries waiting for a person (spaces.proposeSource). */
  proposedSources: text('proposed_sources', { mode: 'json' })
    .$type<ProposedSource[]>()
    .notNull()
    .default([]),
  exportPluginName: text('export_plugin_name'),
  exportLicense: text('export_license').$type<ExportLicense>(),
  exportAuthor: text('export_author'),
  exportRepo: text('export_repo'),
  exportInstallationId: text('export_installation_id'),
  createdBy: text('created_by'),
  createdAt: now('created_at'),
});

export type SpaceRow = typeof spaces.$inferSelect;

/** A space row as JSON (the index's copy, the outbox's payload): dates as ISO text. */
export type SpaceRecord = Omit<SpaceRow, 'createdAt' | 'createdBy'> & { createdAt: string };

/**
 * Background work of the space (document fetches and extraction, feed polls; exports and
 * transcriptions when they are ported): what jobs.list reports. Each job runs as a Workflow
 * whose instance id is the job id.
 */
export const jobs = sqliteTable(
  'jobs',
  {
    id: text('id').primaryKey(),
    kind: text('kind').notNull(),
    /** The recording a youtube_import or transcribe job works on. */
    recordingId: text('recording_id'),
    /** The document a doc_fetch or doc_extract job works on. */
    documentId: text('document_id'),
    /** The feed a feed_poll job polls. */
    sourceId: text('source_id'),
    status: text('status', { enum: ['queued', 'running', 'done', 'failed'] }).notNull(),
    progress: text('progress'),
    error: text('error'),
    /** knowledge_export jobs: the version exported and, once pushed, branch, tag and commit. */
    release: text('release', { mode: 'json' }).$type<{
      version: string;
      branch?: string;
      tag?: string;
      commit?: string;
    }>(),
    attempts: integer('attempts').notNull().default(0),
    createdAt: now('created_at'),
    updatedAt: ms('updated_at').notNull(),
  },
  (t) => [index('jobs_created').on(t.createdAt)],
);
