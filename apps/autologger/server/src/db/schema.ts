import type { TranscriptRule } from '@autologger/contract';
import { EMBED_DIMS, teams, users } from '@nrvo/kernel-pg';
import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  customType,
  date,
  doublePrecision,
  halfvec,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
} from 'drizzle-orm/pg-core';

const tsvector = customType<{ data: string }>({ dataType: () => 'tsvector' });
const ts = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });
const created = () => ts('created_at').notNull().defaultNow();

// Kernel tables (identity, teams, credentials, change log, jobs, embedding cache) live in
// @nrvo/kernel-pg, in the `kernel` Postgres schema; re-exported here so `schema.*` and
// drizzle-kit see every table.
export {
  apiTokens,
  authSessions,
  changes,
  EMBED_DIMS,
  jobs,
  kernel,
  oauthClients,
  oauthCodes,
  oauthRequests,
  teamInvites,
  teamMembers,
  teams,
  textVectors,
  users,
  workers,
} from '@nrvo/kernel-pg';
// The knowledge module's tables (wiki), in the `knowledge` schema. The last four belong to its
// Study extensions, which AutoLogger leaves off: they exist here (migrations are this folder's)
// and stay empty.
export {
  knowledge,
  wikiApprovals,
  wikiCitations,
  wikiClaims,
  wikiDocCitations,
  wikiGateResults,
  wikiLinks,
  wikiPages,
  wikiRevisions,
  wikiUploads,
} from '@nrvo/knowledge/schema';

// The media module's tables (recordings, YouTube comments and sign-ins, compilations), in the
// `media` schema.
export {
  audioSegments,
  type CompilationClipRow,
  compilations,
  media,
  teamYoutubeCookies,
  youtubeCommentAnchors,
  youtubeCommentFetches,
  youtubeComments,
  youtubeCommentVectors,
} from '@nrvo/media/schema';

const viaEnum = ['web', 'mcp', 'companion', 'worker', 'system'] as const;

// ── shows ───────────────────────────────────────────────────

export const shows = pgTable(
  'shows',
  {
    id: text('id').primaryKey(),
    teamId: text('team_id')
      .notNull()
      .references(() => teams.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    code: text('code').notNull(),
    nextEpisode: integer('next_episode').notNull().default(1),
    defaultFrameRate: doublePrecision('default_frame_rate').notNull().default(24),
    titleSuffix: text('title_suffix', { enum: ['date', 'episode', 'none'] })
      .notNull()
      .default('date'),
    /** Deepgram `smart_format` for this show's transcription jobs. */
    smartFormat: boolean('smart_format').notNull().default(true),
    /** Deepgram keyterm prompting (nova-3): terms the transcriber should favour. */
    keyTerms: text('key_terms').array().notNull().default(sql`'{}'::text[]`),
    /** Find/replace rules applied, in order, to every new transcription of this show. */
    transcriptRules: jsonb('transcript_rules').$type<TranscriptRule[]>().notNull().default([]),
    /** Who transcribes this show's audio: Deepgram (default) or the stt service (apps/stt). */
    transcriptionEngine: text('transcription_engine', { enum: ['deepgram', 'stt'] })
      .notNull()
      .default('deepgram'),
    /** stt only: `fast` (default) or `accurate` (speech LLM, slower, verbatim by default). */
    transcriptionQuality: text('transcription_quality', { enum: ['fast', 'accurate'] })
      .notNull()
      .default('fast'),
    /** stt accurate only: `verbatim` (fillers and repeats kept) or `clean`; null = the model's default. */
    transcriptionStyle: text('transcription_style', { enum: ['verbatim', 'clean'] }),
    /** stt only: re-run this show's fast transcripts in accurate mode in the nightly window. */
    accurateRerun: boolean('accurate_rerun').notNull().default(false),
    createdAt: created(),
  },
  (t) => [index('shows_team').on(t.teamId)],
);

export const showGrants = pgTable(
  'show_grants',
  {
    showId: text('show_id')
      .notNull()
      .references(() => shows.id, { onDelete: 'cascade' }),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    canWrite: boolean('can_write').notNull().default(true),
    grantedBy: text('granted_by').references(() => users.id, { onDelete: 'set null' }),
    grantedAt: ts('granted_at').notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.showId, t.userId] }), index('show_grants_user').on(t.userId)],
);

export const categories = pgTable(
  'categories',
  {
    id: text('id').primaryKey(),
    showId: text('show_id')
      .notNull()
      .references(() => shows.id, { onDelete: 'cascade' }),
    position: integer('position').notNull(),
    name: text('name').notNull(),
    color: text('color').notNull(),
    kind: text('kind', { enum: ['button', 'dropdown', 'text', 'toggle'] }).notNull(),
    options: jsonb('options').$type<string[]>().notNull().default([]),
    onLabel: text('on_label').notNull().default('ON'),
    offLabel: text('off_label').notNull().default('OFF'),
    createdAt: created(),
  },
  (t) => [index('categories_show').on(t.showId, t.position)],
);

// ── sessions & content ──────────────────────────────────────

export const sessions = pgTable(
  'sessions',
  {
    id: text('id').primaryKey(),
    showId: text('show_id')
      .notNull()
      .references(() => shows.id, { onDelete: 'cascade' }),
    title: text('title').notNull(),
    episode: text('episode').notNull().default(''),
    episodeDate: date('episode_date', { mode: 'string' }),
    notes: text('notes').notNull().default(''),
    frameRate: doublePrecision('frame_rate').notNull(),
    startOffsetFrames: bigint('start_offset_frames', { mode: 'number' }).notNull().default(0),
    isRolling: boolean('is_rolling').notNull().default(false),
    rollStartedAt: ts('roll_started_at'),
    elapsedFrames: bigint('elapsed_frames', { mode: 'number' }).notNull().default(0),
    take: integer('take').notNull().default(0),
    sourceKind: text('source_kind', { enum: ['recorded', 'file', 'youtube'] }),
    sourceUrl: text('source_url'),
    keyTerms: text('key_terms').array().notNull().default(sql`'{}'::text[]`),
    /** Overrides of the show's transcription settings for this session; null = the show's. */
    transcriptionEngine: text('transcription_engine', { enum: ['deepgram', 'stt'] }),
    transcriptionQuality: text('transcription_quality', { enum: ['fast', 'accurate'] }),
    transcriptionStyle: text('transcription_style', { enum: ['verbatim', 'clean'] }),
    archivedAt: ts('archived_at'),
    createdBy: text('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: created(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
    search: tsvector('search').generatedAlwaysAs(
      sql`to_tsvector('english', coalesce(title,'') || ' ' || coalesce(episode,'') || ' ' || coalesce(notes,''))`,
    ),
  },
  (t) => [
    index('sessions_show').on(t.showId, t.createdAt),
    index('sessions_search').using('gin', t.search),
  ],
);

export const events = pgTable(
  'events',
  {
    id: text('id').primaryKey(),
    sessionId: text('session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    categoryId: text('category_id').references(() => categories.id, { onDelete: 'set null' }),
    category: text('category').notNull(),
    color: text('color').notNull(),
    message: text('message').notNull().default(''),
    value: text('value'),
    timecodeFrames: bigint('timecode_frames', { mode: 'number' }),
    wallTime: ts('wall_time').notNull().defaultNow(),
    take: integer('take').notNull().default(0),
    source: text('source', { enum: ['operator', 'companion', 'agent', 'import'] }).notNull(),
    createdBy: text('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: created(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
    search: tsvector('search').generatedAlwaysAs(
      sql`to_tsvector('english', coalesce(category,'') || ' ' || coalesce(message,'') || ' ' || coalesce(value,''))`,
    ),
  },
  (t) => [
    index('events_session').on(t.sessionId, t.timecodeFrames),
    index('events_search').using('gin', t.search),
  ],
);

// Transcript tables (runs, edits, read model, speakers, the pre-v2 segments) live in
// @nrvo/transcripts, in the `transcripts` Postgres schema; re-exported here like the kernel's.
export {
  sessionSpeakers,
  speakers,
  speakerVoiceprints,
  sttRuns,
  transcriptEdits,
  transcriptMigrations,
  transcriptSegments,
  transcriptSpans,
  transcripts,
  transcriptTurns,
} from '@nrvo/transcripts/schema';

/**
 * Overlapping stretches of a session's transcript (~90 s, every 30 s, cut at segment
 * boundaries) with their embedding: what moments.search ranks by meaning and what comments
 * without a timestamp are matched to. Rebuilt by the `embed` job when the transcript changes.
 */
export const transcriptWindows = pgTable(
  'transcript_windows',
  {
    id: text('id').primaryKey(),
    sessionId: text('session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    startSec: doublePrecision('start_sec').notNull(),
    endSec: doublePrecision('end_sec').notNull(),
    /** The window's lines as embedded ("Speaker: text", one per segment). */
    text: text('text').notNull(),
    /** md5 of model + text: an unchanged window keeps its vector. */
    hash: text('hash').notNull(),
    model: text('model').notNull(),
    embedding: halfvec('embedding', { dimensions: EMBED_DIMS }).notNull(),
    createdAt: created(),
  },
  (t) => [
    index('transcript_windows_session').on(t.sessionId, t.startSec),
    index('transcript_windows_embedding').using('hnsw', t.embedding.op('halfvec_cosine_ops')),
  ],
);

/**
 * A session's embedding state (embed job): what the windows and comment matches were built
 * from. The worker re-embeds a session whose transcript, comments or window context changed after
 * this (only sessions embedded before; media.embed starts one).
 */
export const sessionEmbeddings = pgTable('session_embeddings', {
  sessionId: text('session_id')
    .primaryKey()
    .references(() => sessions.id, { onDelete: 'cascade' }),
  model: text('model').notNull(),
  /** Newest transcript segment update the windows include. */
  transcriptAt: ts('transcript_at'),
  /** The comment fetch the comment vectors and matches come from. */
  commentsAt: ts('comments_at'),
  /**
   * Fingerprint of the window headers' metadata (show, session title and date, level-1 topics,
   * speaker names; worker/embed.ts contextKeySql); null before headers existed, so those
   * sessions re-embed once.
   */
  contextKey: text('context_key'),
  /** The team speakers the embedded transcript names: the stale check keys on their names. */
  speakerIds: text('speaker_ids').array(),
  windows: integer('windows').notNull().default(0),
  comments: integer('comments').notNull().default(0),
  /** Comments without a timestamp matched to a window (`meaning` anchors). */
  matched: integer('matched').notNull().default(0),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

export const topics = pgTable(
  'topics',
  {
    id: text('id').primaryKey(),
    sessionId: text('session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    startSec: doublePrecision('start_sec').notNull(),
    durationSec: doublePrecision('duration_sec').notNull().default(0),
    level: integer('level').notNull().default(1),
    title: text('title').notNull(),
    summary: text('summary').notNull().default(''),
    via: text('via', { enum: viaEnum }).notNull(),
    createdBy: text('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: created(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
    search: tsvector('search').generatedAlwaysAs(
      sql`to_tsvector('english', coalesce(title,'') || ' ' || coalesce(summary,''))`,
    ),
  },
  (t) => [
    index('topics_session').on(t.sessionId, t.startSec),
    index('topics_search').using('gin', t.search),
  ],
);

export const dashboards = pgTable(
  'dashboards',
  {
    id: text('id').primaryKey(),
    sessionId: text('session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    title: text('title').notNull(),
    spec: jsonb('spec').notNull(),
    revision: integer('revision').notNull().default(1),
    via: text('via', { enum: viaEnum }).notNull(),
    createdBy: text('created_by').references(() => users.id, { onDelete: 'set null' }),
    updatedBy: text('updated_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: created(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [index('dashboards_session').on(t.sessionId)],
);

// ── audit / undo ────────────────────────────────────────────

// ── agent & device credentials ──────────────────────────────

export const companionDevices = pgTable(
  'companion_devices',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    showId: text('show_id')
      .notNull()
      .references(() => shows.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    tokenHash: text('token_hash').notNull().unique(),
    prefix: text('prefix').notNull(),
    targetSessionId: text('target_session_id').references(() => sessions.id, {
      onDelete: 'set null',
    }),
    createdAt: created(),
    lastSeenAt: ts('last_seen_at'),
    revokedAt: ts('revoked_at'),
  },
  (t) => [index('companion_devices_show').on(t.showId)],
);

/**
 * The team's transcription profile as last sent to the stt service (PUT /v1/profiles/{teamId}):
 * the service's version and a hash of what was sent, so a job re-sends it only when it changed.
 * AutoLogger is the source of the profile; the service only caches it.
 */
export const sttProfiles = pgTable('stt_profiles', {
  teamId: text('team_id')
    .primaryKey()
    .references(() => teams.id, { onDelete: 'cascade' }),
  version: integer('version').notNull(),
  hash: text('hash').notNull(),
  terms: integer('terms').notNull().default(0),
  syncedAt: ts('synced_at').notNull().defaultNow(),
});
