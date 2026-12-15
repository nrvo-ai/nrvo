// The transcripts module's tables, in the `transcripts` Postgres schema. Foreign keys point down
// only (kernel users and teams) or within the module. A row's session (`session_id`), recording
// (`audio_segment_id`) and a speaker's wiki page (`wiki_page_id`) are plain ids: the variant
// calls onSourcesDeleted / onRecordingsDeleted (cleanup.ts) when it deletes them, as the dropped
// cascades did.

import { teams, users } from '@nrvo/kernel-pg';
import { sql } from 'drizzle-orm';
import {
  bigserial,
  boolean,
  customType,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgSchema,
  real,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core';
import type {
  TranscriptRunSpan,
  TranscriptRunSpeaker,
  TranscriptRunWords,
} from './contract/transcriptRun.ts';
import type { TranscriptWord } from './contract/types.ts';

export const TRANSCRIPTS_SCHEMA = 'transcripts';
export const transcripts = pgSchema(TRANSCRIPTS_SCHEMA);

const tsvector = customType<{ data: string }>({ dataType: () => 'tsvector' });
const ts = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });
const created = () => ts('created_at').notNull().defaultNow();

export const transcriptSegments = transcripts.table(
  'transcript_segments',
  {
    id: text('id').primaryKey(),
    sessionId: text('session_id').notNull(),
    audioSegmentId: text('audio_segment_id'),
    startSec: doublePrecision('start_sec').notNull(),
    endSec: doublePrecision('end_sec').notNull(),
    speaker: text('speaker').notNull().default(''),
    text: text('text').notNull(),
    words: jsonb('words')
      .$type<{ w: string; s: number; e: number; sp?: number }[]>()
      .notNull()
      .default([]),
    edited: boolean('edited').notNull().default(false),
    createdAt: created(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
    search: tsvector('search').generatedAlwaysAs(sql`to_tsvector('english', coalesce(text,''))`),
  },
  (t) => [
    index('transcript_session').on(t.sessionId, t.startSec),
    // Recording deletes and the orphan sweep look segments up by recording.
    index('transcript_segments_recording').on(t.audioSegmentId),
    index('transcript_search').using('gin', t.search),
  ],
);

// ── transcripts v2 (docs/developers/transcripts-v2.md) ─────────────
// Immutable STT runs + a time-anchored edit layer; `transcript_turns` and `transcript_spans` are
// the read model, rebuilt from them by resolveTranscript (resolve.ts).
// `transcript_segments` above is the pre-v2 table, read only by the legacy migration (legacy.ts).

/**
 * One transcription of one recording (or, audio_segment_id null, a session-level imported
 * transcript), never edited. `words` keeps the run's lexical core (TranscriptRun `words`,
 * seconds from the recording's start) so the read model can be rebuilt without S3; the full run
 * (alternatives, embeddings, …) is in S3 at `blob_key` when it was stored there. At most one run
 * per recording is `active`.
 */
export const sttRuns = transcripts.table(
  'stt_runs',
  {
    id: text('id').primaryKey(),
    sessionId: text('session_id').notNull(),
    audioSegmentId: text('audio_segment_id'),
    kind: text('kind', { enum: ['final', 'chunk', 'imported'] }).notNull(),
    chunkIndex: integer('chunk_index'),
    model: text('model').notNull(),
    modelVersion: text('model_version'),
    profileVersion: integer('profile_version'),
    /** stt runs: the quality the job asked for (`fast` | `accurate`); null for other transcribers. */
    quality: text('quality', { enum: ['fast', 'accurate'] }),
    status: text('status', { enum: ['queued', 'running', 'done', 'failed'] })
      .notNull()
      .default('done'),
    active: boolean('active').notNull().default(false),
    /**
     * When the run last became, or stopped being, its recording's transcript (activateRun,
     * deactivateRun); null for runs never switched since this column was added (#535).
     */
    switchedAt: ts('switched_at'),
    blobKey: text('blob_key'),
    words: jsonb('words').$type<TranscriptRunWords>().notNull(),
    speakers: jsonb('speakers').$type<TranscriptRunSpeaker[]>().notNull().default([]),
    /** The model of `speakers[].embedding` (the run's `speakerModel`), for enrolling voices. */
    speakerModel: text('speaker_model'),
    spans: jsonb('spans').$type<TranscriptRunSpan[]>().notNull().default([]),
    stats: jsonb('stats')
      .$type<{ words: number; speakers: number; meanConf: number | null; durationSec: number }>()
      .notNull(),
    createdBy: text('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: created(),
  },
  (t) => [
    index('stt_runs_session').on(t.sessionId, t.createdAt),
    index('stt_runs_recording').on(t.audioSegmentId),
    uniqueIndex('stt_runs_active')
      .on(t.sessionId, sql`coalesce(${t.audioSegmentId}, '')`)
      .where(sql`${t.active}`),
  ],
);

/**
 * The move of a session's pre-v2 transcript (transcript_segments) to runs + edits
 * (legacy.ts): done once, or failed with its error after `attempts` tries.
 */
export const transcriptMigrations = transcripts.table('transcript_migrations', {
  sessionId: text('session_id').primaryKey(),
  state: text('state', { enum: ['done', 'failed'] }).notNull(),
  /** done: edits | unchanged | baked | empty. */
  outcome: text('outcome'),
  attempts: integer('attempts').notNull().default(0),
  error: text('error'),
  updatedAt: ts('updated_at').notNull().defaultNow(),
});

/** A person who speaks in the team's sessions (team-level; voiceprints come later). */
export const speakers = transcripts.table(
  'speakers',
  {
    id: text('id').primaryKey(),
    teamId: text('team_id')
      .notNull()
      .references(() => teams.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    /** The person's wiki page, once linked. */
    wikiPageId: text('wiki_page_id'),
    createdBy: text('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: created(),
  },
  (t) => [uniqueIndex('speakers_team_name').on(t.teamId, sql`lower(${t.name})`)],
);

/**
 * An enrolled voice of a team speaker: one run cluster's embedding (base64 little-endian float16,
 * L2-normalized, from `model`), stored only when someone names the cluster with `enrollVoice`
 * and so consents for the person (a host may for a guest; `consented_by` records who). Sent to
 * the stt service in the team's profile; `transcript.forgetVoice` deletes a speaker's prints.
 */
export const speakerVoiceprints = transcripts.table(
  'speaker_voiceprints',
  {
    id: text('id').primaryKey(),
    speakerId: text('speaker_id')
      .notNull()
      .references(() => speakers.id, { onDelete: 'cascade' }),
    embedding: text('embedding').notNull(),
    /** The speaker-embedding model (the run's `speakerModel`); prints only compare within one. */
    model: text('model'),
    /** Where the voice was heard: a plain source id, and the run and cluster (null once the run
     * is gone; the print stays until forgotten). */
    sourceSessionId: text('source_session_id').notNull(),
    runId: text('run_id').references(() => sttRuns.id, { onDelete: 'set null' }),
    cluster: integer('cluster'),
    consentedBy: text('consented_by').references(() => users.id, { onDelete: 'set null' }),
    consentedAt: ts('consented_at').notNull().defaultNow(),
  },
  (t) => [
    index('speaker_voiceprints_speaker').on(t.speakerId),
    uniqueIndex('speaker_voiceprints_run_cluster').on(t.speakerId, t.runId, t.cluster),
  ],
);

/**
 * Who a run's speaker cluster is in this session: a team speaker, or only a label (a generic
 * "Speaker 3" keeps no team speaker). Undoable (change log entity session_speaker).
 */
export const sessionSpeakers = transcripts.table(
  'session_speakers',
  {
    id: text('id').primaryKey(),
    sessionId: text('session_id').notNull(),
    runId: text('run_id')
      .notNull()
      .references(() => sttRuns.id, { onDelete: 'cascade' }),
    cluster: integer('cluster').notNull(),
    speakerId: text('speaker_id').references(() => speakers.id, { onDelete: 'cascade' }),
    label: text('label'),
    source: text('source', { enum: ['auto', 'suggested', 'confirmed'] })
      .notNull()
      .default('confirmed'),
    score: real('score'),
    createdAt: created(),
  },
  (t) => [
    uniqueIndex('session_speakers_cluster').on(t.runId, t.cluster),
    index('session_speakers_session').on(t.sessionId),
  ],
);

/**
 * One correction on top of the active runs, anchored by time (session seconds) and by the words
 * it replaced (`from_text`, normalized), so it can be re-applied to a new run. `text`: the words
 * whose midpoint lies in [start_sec, end_sec] become `to_text` (none: an insertion at start_sec;
 * empty to_text: a deletion). `speaker`: those words are spoken by speaker_id / speaker_label.
 * Applied in `seq` order. Undoable (change log entity transcript_edit).
 */
export const transcriptEdits = transcripts.table(
  'transcript_edits',
  {
    id: text('id').primaryKey(),
    sessionId: text('session_id').notNull(),
    /** Order of application (a database sequence: safe across processes). */
    seq: bigserial('seq', { mode: 'number' }).notNull(),
    startSec: doublePrecision('start_sec').notNull(),
    endSec: doublePrecision('end_sec').notNull(),
    kind: text('kind', { enum: ['text', 'speaker'] }).notNull(),
    /** The overlap lane of the words it changes (0: the main one). */
    lane: integer('lane').notNull().default(0),
    fromText: text('from_text').notNull().default(''),
    toText: text('to_text'),
    /** Speaker label of the words before the edit (for the change log). */
    fromSpeaker: text('from_speaker'),
    speakerId: text('speaker_id').references(() => speakers.id, { onDelete: 'set null' }),
    speakerLabel: text('speaker_label'),
    status: text('status', { enum: ['applied', 'conflict', 'satisfied'] })
      .notNull()
      .default('applied'),
    createdBy: text('created_by').references(() => users.id, { onDelete: 'set null' }),
    via: text('via', { enum: ['web', 'mcp', 'companion', 'worker', 'system'] }).notNull(),
    createdAt: created(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [index('transcript_edits_session').on(t.sessionId, t.seq)],
);

/**
 * Read model: speaker turns of the resolved transcript (active runs + applied edits + speaker
 * map). Rebuilt by resolveTranscript; never written by ops directly. Ids are derived from the
 * session and start time, so an unchanged turn keeps its id across rebuilds.
 */
export const transcriptTurns = transcripts.table(
  'transcript_turns',
  {
    id: text('id').primaryKey(),
    sessionId: text('session_id').notNull(),
    audioSegmentId: text('audio_segment_id'),
    startSec: doublePrecision('start_sec').notNull(),
    endSec: doublePrecision('end_sec').notNull(),
    lane: integer('lane').notNull().default(0),
    speaker: text('speaker').notNull().default(''),
    speakerId: text('speaker_id'),
    /** The words' speaker key: `r:<runId>:<cluster>` (unmapped cluster) or `s:…`/`l:…` (edits). */
    speakerKey: text('speaker_key').notNull().default(''),
    text: text('text').notNull(),
    words: jsonb('words').$type<TranscriptWord[]>().notNull().default([]),
    edited: boolean('edited').notNull().default(false),
    provisional: boolean('provisional').notNull().default(false),
    createdAt: created(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
    search: tsvector('search').generatedAlwaysAs(sql`to_tsvector('english', coalesce(text,''))`),
  },
  (t) => [
    index('transcript_turns_session').on(t.sessionId, t.startSec),
    index('transcript_turns_recording').on(t.audioSegmentId),
    index('transcript_turns_search').using('gin', t.search),
  ],
);

/** Read model: the active runs' non-speech and quality spans, in session seconds. */
export const transcriptSpans = transcripts.table(
  'transcript_spans',
  {
    id: text('id').primaryKey(),
    sessionId: text('session_id').notNull(),
    runId: text('run_id')
      .notNull()
      .references(() => sttRuns.id, { onDelete: 'cascade' }),
    kind: text('kind').notNull(),
    startSec: doublePrecision('start_sec').notNull(),
    endSec: doublePrecision('end_sec').notNull(),
    conf: real('conf'),
    value: text('value'),
    speakerKey: text('speaker_key'),
  },
  (t) => [index('transcript_spans_session').on(t.sessionId, t.startSec)],
);
