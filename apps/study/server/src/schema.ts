// Study's own tables, in the `study` Postgres schema. Kernel and module tables live in their own
// schemas (kernel, knowledge, documents); this file re-exports the ones Study's code queries so
// one drizzle client sees them all.

import { teams, users } from '@nrvo/kernel-pg';
import type { ExportLicense } from '@nrvo/knowledge/contract';
import {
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

export const STUDY_SCHEMA = 'study';

/** An allowlist entry someone suggested (same shape as documents' sources.save input). */
export interface ProposedSource {
  kind: 'domain' | 'rss' | 'atom' | 'arxiv_query' | 'changelog' | 'youtube_channel';
  value: string;
  trust: 'primary' | 'reputable' | 'community';
  label?: string;
  notes?: string;
  proposedBy?: string;
}
export const study = pgSchema(STUDY_SCHEMA);

const ts = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });
const created = () => ts('created_at').notNull().defaultNow();

/**
 * A space: a course or a research topic. Owns a wiki (knowledge, `show_id` = space id), an
 * allowlist and documents (documents module), and an export target. Belongs to a team; team
 * owners and admins manage it, members read and write it.
 */
export const spaces = study.table(
  'spaces',
  {
    id: text('id').primaryKey(),
    teamId: text('team_id')
      .notNull()
      .references(() => teams.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    kind: text('kind', { enum: ['topic', 'course'] })
      .notNull()
      .default('topic'),
    /** Short code for citations and exports (e.g. CLAUDEDEV). */
    code: text('code').notNull(),
    description: text('description').notNull().default(''),
    /** The seed topic map: hub titles agents start from (they propose more; a human approves). */
    topicMap: jsonb('topic_map').$type<string[]>().notNull().default([]),
    /**
     * Allowlist entries waiting for a person: from the seed and from agents (spaces.proposeSource).
     * Confirming one saves it with sources.save and removes it here.
     */
    proposedSources: jsonb('proposed_sources').$type<ProposedSource[]>().notNull().default([]),
    /** Export target: plugin name and, for GitHub, `owner/repo` plus the App installation id. */
    exportPluginName: text('export_plugin_name'),
    /** The exported plugin's license (an SPDX id from EXPORT_LICENSES) and author name. */
    exportLicense: text('export_license').$type<ExportLicense>(),
    exportAuthor: text('export_author'),
    exportRepo: text('export_repo'),
    exportInstallationId: text('export_installation_id'),
    createdBy: text('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: created(),
  },
  (t) => [index('spaces_team').on(t.teamId), uniqueIndex('spaces_team_code').on(t.teamId, t.code)],
);

/** The hidden one-person team every user gets at sign-up (their personal spaces live in it). */
export const personalTeams = study.table(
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

/**
 * A recording: a talk or lecture (a YouTube video or an uploaded file) in a space. It is the
 * **source** of the media and transcripts modules (their `session_id` columns hold its id) and of
 * the knowledge module's time-range citations (`[label](@rec_…:start-end)`), so Study needs no
 * session table: the recording itself is what a transcript belongs to and what a page cites.
 * Its audio file is media's `audio_segments` row (one per recording).
 *
 * Trust, as for documents: `approved` (downloaded and transcribed), `proposed` (an agent's import
 * of a video whose channel is not a primary or reputable `youtube_channel` entry of the space's
 * allowlist, or an agent's upload: nothing is transcribed until a person approves it) or
 * `rejected`.
 */
export const recordings = study.table(
  'recordings',
  {
    id: text('id').primaryKey(),
    spaceId: text('space_id')
      .notNull()
      .references(() => spaces.id, { onDelete: 'cascade' }),
    title: text('title').notNull(),
    kind: text('kind', { enum: ['youtube', 'file'] }).notNull(),
    /** YouTube: the watch URL and the 11-character video id. */
    url: text('url'),
    videoId: text('video_id'),
    /** YouTube: the channel that published it (id `UC…`, handle `@name`, display name). */
    channelId: text('channel_id'),
    channelHandle: text('channel_handle'),
    channelName: text('channel_name'),
    /** Length in seconds as YouTube or the upload reported it (null: unknown). */
    durationSec: doublePrecision('duration_sec'),
    /** Upload or publication date (YYYY-MM-DD). */
    publishedOn: text('published_on'),
    status: text('status', { enum: ['proposed', 'approved', 'rejected'] }).notNull(),
    /** The allowlist tier its channel matched (null: none, e.g. a person's own import). */
    trust: text('trust', { enum: ['primary', 'reputable', 'community'] }),
    note: text('note'),
    /** Terms for its transcription (speaker names, jargon), sent with each transcribe job. */
    keyTerms: jsonb('key_terms').$type<string[]>().notNull().default([]),
    proposedBy: text('proposed_by').references(() => users.id, { onDelete: 'set null' }),
    proposedVia: text('proposed_via').notNull().default('web'),
    decidedBy: text('decided_by').references(() => users.id, { onDelete: 'set null' }),
    decidedAt: ts('decided_at'),
    createdAt: created(),
  },
  (t) => [
    index('recordings_space').on(t.spaceId, t.createdAt),
    uniqueIndex('recordings_space_video').on(t.spaceId, t.videoId),
  ],
);

/**
 * The vocabulary profile last sent to the stt service, per profile (one per space): its content
 * hash and the version the service gave it, so a burst of transcribe jobs PUTs it once per change.
 */
export const sttProfiles = study.table('stt_profiles', {
  profileId: text('profile_id').primaryKey(),
  version: integer('version').notNull(),
  hash: text('hash').notNull(),
  terms: integer('terms').notNull(),
  syncedAt: ts('synced_at').notNull().defaultNow(),
});
