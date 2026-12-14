// The media module's tables, in the `media` Postgres schema: recordings (audio_segments), their
// YouTube comments, a team's YouTube sign-in and video compilations. Foreign keys point down only
// (kernel users and teams) or within the module. A row's session (`session_id`) and show
// (`show_id`) are plain ids: the variant calls onSourcesDeleted / onSpacesDeleted (cleanup.ts)
// when it deletes them, as the dropped cascades did.

import { EMBED_DIMS, teams, users } from '@nrvo/kernel-pg';
import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  customType,
  doublePrecision,
  halfvec,
  index,
  integer,
  jsonb,
  pgSchema,
  real,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core';

export const MEDIA_SCHEMA = 'media';
export const media = pgSchema(MEDIA_SCHEMA);

const tsvector = customType<{ data: string }>({ dataType: () => 'tsvector' });
const ts = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });
const created = () => ts('created_at').notNull().defaultNow();

/** One clip of a compilation: a range of a session in session seconds (as transcript_text). */
export interface CompilationClipRow {
  sessionId: string;
  /** The session's title when the compilation was created (kept if the session is deleted). */
  sessionTitle: string;
  startSec: number;
  endSec: number;
  label?: string;
  /**
   * The "Compilation" event compilations.create logged for this clip in its session (absent
   * with logEvents: false); compilations.delete deletes it if it still exists.
   */
  eventId?: string;
}

/**
 * A team's YouTube sign-in for yt-dlp: a Netscape cookies.txt (youtube.com / google.com lines
 * only), used by every yt-dlp run for the team's shows (import probe, playlist listing, import
 * and compile jobs). One copy per team, because every copy of a Google session forks it: yt-dlp
 * rotates the cookies on each run and the refreshed file is written back here.
 */
export const teamYoutubeCookies = media.table('team_youtube_cookies', {
  teamId: text('team_id')
    .primaryKey()
    .references(() => teams.id, { onDelete: 'cascade' }),
  cookies: text('cookies').notNull(),
  /** Earliest expiry of the sign-in cookies (SID family), when they have one. */
  expiresAt: ts('expires_at'),
  updatedBy: text('updated_by').references(() => users.id, { onDelete: 'set null' }),
  updatedAt: ts('updated_at').notNull().defaultNow(),
  /** Last yt-dlp run with these cookies that YouTube accepted / refused for a sign-in. */
  lastOkAt: ts('last_ok_at'),
  lastFailedAt: ts('last_failed_at'),
  lastError: text('last_error'),
});

export const audioSegments = media.table(
  'audio_segments',
  {
    id: text('id').primaryKey(),
    sessionId: text('session_id').notNull(),
    ordinal: integer('ordinal').notNull(),
    startSec: doublePrecision('start_sec').notNull().default(0),
    durationSec: doublePrecision('duration_sec'),
    mimeType: text('mime_type').notNull(),
    origin: text('origin', { enum: ['recorded', 'file', 'youtube'] }).notNull(),
    fileName: text('file_name'),
    /** YouTube origin: the video URL the audio came from (server import or the import helper). */
    sourceUrl: text('source_url'),
    /**
     * Uploaded by the local import helper from a video the server cannot download (private,
     * members-only…): server-side compilations refuse it; build those locally.
     */
    sourcePrivate: boolean('source_private').notNull().default(false),
    objectKey: text('object_key').notNull(),
    /** S3 key of the waveform peaks object (worker `waveform` job); null until computed. */
    peaksKey: text('peaks_key'),
    sizeBytes: bigint('size_bytes', { mode: 'number' }),
    status: text('status', {
      enum: ['uploading', 'ready', 'transcribing', 'transcribed', 'failed'],
    })
      .notNull()
      .default('uploading'),
    error: text('error'),
    createdBy: text('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: created(),
  },
  (t) => [index('audio_segments_session').on(t.sessionId, t.ordinal)],
);

/**
 * YouTube comments of a session's video (worker `youtube_comments` job): source data for agents
 * (comments.list, search kind "comment"), like the transcript. A refetch replaces the session's
 * rows; not in the change log. Commenter ids and avatars are never stored; the display name only
 * for the uploader's own comments.
 */
export const youtubeComments = media.table(
  'youtube_comments',
  {
    id: text('id').primaryKey(),
    sessionId: text('session_id').notNull(),
    /** YouTube's comment id. */
    commentId: text('comment_id').notNull(),
    /** YouTube's id of the comment this one replies to; null for top-level comments. */
    parentId: text('parent_id'),
    /** Position in YouTube's "top" order as fetched (replies follow their parent). */
    ordinal: integer('ordinal').notNull(),
    text: text('text').notNull(),
    likeCount: integer('like_count').notNull().default(0),
    pinned: boolean('pinned').notNull().default(false),
    /** Hearted by the channel. */
    hearted: boolean('hearted').notNull().default(false),
    byUploader: boolean('by_uploader').notNull().default(false),
    /** Display name, kept only when byUploader. */
    uploaderName: text('uploader_name'),
    /** Approximate (YouTube says "3 weeks ago"). */
    postedAt: ts('posted_at'),
    /**
     * The comment's reaction, classified by the embed job (media/embeddings.ts) with timestamps
     * left out of the text: enjoyed (a laugh, praise), complaint (boring, skip, bad) or other.
     * Null until classified; only top-level comments the job embeds and comments with a
     * timestamp are classified.
     */
    reaction: text('reaction', { enum: ['enjoyed', 'complaint', 'other'] }),
    fetchedAt: ts('fetched_at').notNull().defaultNow(),
    search: tsvector('search').generatedAlwaysAs(sql`to_tsvector('english', coalesce(text,''))`),
  },
  (t) => [
    uniqueIndex('youtube_comments_session_comment').on(t.sessionId, t.commentId),
    index('youtube_comments_session').on(t.sessionId, t.ordinal),
    index('youtube_comments_search').using('gin', t.search),
  ],
);

/**
 * The last comment fetch of a session (youtube_comments job): YouTube's comment count then, so a
 * refresh can skip a video whose count hasn't moved.
 */
export const youtubeCommentFetches = media.table('youtube_comment_fetches', {
  sessionId: text('session_id').primaryKey(),
  /** YouTube's comment count (top-level and replies) when fetched; null when it didn't say. */
  videoCommentCount: integer('video_comment_count'),
  storedCount: integer('stored_count').notNull(),
  fetchedAt: ts('fetched_at').notNull().defaultNow(),
});

/** Video timestamps written in a comment ("12:34", "1:02:03", "12:34-13:10"), in session seconds. */
export const youtubeCommentAnchors = media.table(
  'youtube_comment_anchors',
  {
    id: text('id').primaryKey(),
    commentRowId: text('comment_row_id')
      .notNull()
      .references(() => youtubeComments.id, { onDelete: 'cascade' }),
    sessionId: text('session_id').notNull(),
    startSec: doublePrecision('start_sec').notNull(),
    /** Set when the comment wrote a range, and for every `meaning` anchor (its window's end). */
    endSec: doublePrecision('end_sec'),
    /**
     * `timestamp`: a time written in the comment (import). `meaning`: no time written; the embed
     * job matched the comment's text to the transcript window it describes (`score` = cosine
     * similarity).
     */
    source: text('source', { enum: ['timestamp', 'meaning'] })
      .notNull()
      .default('timestamp'),
    score: real('score'),
  },
  (t) => [
    index('youtube_comment_anchors_session').on(t.sessionId, t.startSec),
    index('youtube_comment_anchors_comment').on(t.commentRowId),
  ],
);

/** A YouTube comment's embedding (top-level comments; for matching them to transcript windows). */
export const youtubeCommentVectors = media.table(
  'youtube_comment_vectors',
  {
    commentRowId: text('comment_row_id')
      .primaryKey()
      .references(() => youtubeComments.id, { onDelete: 'cascade' }),
    sessionId: text('session_id').notNull(),
    model: text('model').notNull(),
    embedding: halfvec('embedding', { dimensions: EMBED_DIMS }).notNull(),
  },
  (t) => [index('youtube_comment_vectors_session').on(t.sessionId)],
);

/**
 * A video built by the worker (`compile` job) from ranges of YouTube-sourced sessions of a show:
 * each clip's section is downloaded with yt-dlp, normalised and concatenated into one MP4 stored
 * at `objectKey` (compilationKeyFor). Not content in the change-log sense (no undo).
 */
export const compilations = media.table(
  'compilations',
  {
    id: text('id').primaryKey(),
    showId: text('show_id').notNull(),
    title: text('title').notNull(),
    clips: jsonb('clips').$type<CompilationClipRow[]>().notNull(),
    status: text('status', { enum: ['queued', 'running', 'ready', 'failed'] })
      .notNull()
      .default('queued'),
    progress: text('progress'),
    error: text('error'),
    /** Built by the local import helper (compilations.createUpload/completeUpload), not the worker. */
    buildLocally: boolean('build_locally').notNull().default(false),
    /** S3 key of the MP4; set once it is stored. */
    objectKey: text('object_key'),
    /** Sum of the clip lengths until the video exists, then the video's measured length. */
    durationSec: doublePrecision('duration_sec').notNull(),
    sizeBytes: bigint('size_bytes', { mode: 'number' }),
    createdBy: text('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: created(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [index('compilations_show').on(t.showId, t.createdAt)],
);
