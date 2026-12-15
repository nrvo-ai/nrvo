// What the transcripts module needs from its variant, and nothing more. Everything outside the
// module's own tables (sources and their spaces, recordings, transcription settings, job state,
// embeddings, realtime topics) is reached through these functions, which take plain ids and
// return plain values: in-process they share the op's transaction (ctx.db); out of process they
// become calls to the variant.
//
// Vocabulary (as in the knowledge module): a *source* is what a transcript belongs to and is
// timed against (AutoLogger: a session), its *space* is where it lives (AutoLogger: a show), and a
// *recording* is one piece of a source's audio, placed on the source's clock (AutoLogger: an
// audio segment). Field names keep AutoLogger's (`showId`, `sessionId`, `audioSegmentId`) where
// they mirror stored columns.

import type { Ctx, DbOrTx, ScopeCtx } from '@nrvo/kernel-pg';
import type { TranscriptRule } from './contract/transcriptRules.ts';
import type { TranscriptStatus } from './contract/types.ts';

/** A source the caller may access, with its space and team. */
export interface SourceRef {
  id: string;
  /** Its space (AutoLogger: show). */
  showId: string;
  teamId: string;
}

/** A space's transcription settings (AutoLogger: the show's key terms and transcript rules). */
export interface TranscriptionSettings {
  keyTerms: string[];
  transcriptRules: TranscriptRule[];
}

export interface TranscriptsHost {
  /**
   * Voiceprint match thresholds (cosine, 0–1): a run's cluster matched at `auto` or above is named
   * that speaker, from `suggest` it is suggested (transcript.review suggestedSpeakers). Omitted:
   * VOICE_MATCH_DEFAULTS (0.65 / 0.45).
   */
  speakerMatch?: { auto: number; suggest: number };
  /**
   * A team's voiceprints changed (enrolled or forgotten): resend its stt profile after commit, so
   * a forgotten voice leaves the service promptly. Optional: without it the next job's profile
   * sync sends them.
   */
  voiceprintsChanged?(ctx: Ctx, teamId: string): void;
  /**
   * Check access to a source and return it; missing or unreadable answers not_found. `lock`
   * row-locks the source for the rest of the transaction ('share': writes that read its clock).
   */
  requireSource(
    ctx: Ctx,
    sourceId: string,
    need: 'read' | 'write',
    lock?: 'share' | 'update',
  ): Promise<SourceRef>;
  /** Check access to a space ('manage': may change its settings); missing answers not_found. */
  requireSpace(ctx: Ctx, spaceId: string, need: 'read' | 'manage'): Promise<void>;
  /** Check the actor is a member of a team; otherwise not_found. */
  requireTeamMember(ctx: Ctx, teamId: string): Promise<void>;
  /**
   * Ids of the sources of a space (after requireSpace), or of every space of a team the actor can
   * read (after requireTeamMember): what show- or team-wide transcript.find searches.
   */
  sourcesIn(ctx: ScopeCtx, where: { showId: string } | { teamId: string }): Promise<string[]>;
  /** Title and space name of sources by id (transcript.find's per-session groups). */
  sourceLabels(db: DbOrTx, ids: string[]): Promise<Map<string, { title: string; show: string }>>;
  /** A source's space and team, without an access check; null when it does not exist. */
  source(db: DbOrTx, sourceId: string): Promise<{ showId: string; teamId: string } | null>;
  /** Where each recording starts on its source's clock (seconds), by recording id. */
  recordingStarts(db: DbOrTx, recordingIds: string[]): Promise<Map<string, number>>;
  /** A source's transcription progress (sessions.get transcriptStatus). */
  sourceStatus(ctx: ScopeCtx, sourceId: string): Promise<TranscriptStatus>;
  /** Tell the source's clients to refetch its transcript (after commit). */
  publishTranscript(ctx: Ctx, sourceId: string): void;
  /** A space's transcription settings (key terms, transcript rules). */
  transcriptionSettings(db: DbOrTx, spaceId: string): Promise<TranscriptionSettings>;
  /** Store a space's transcription settings and tell its clients (the caller records the change). */
  setTranscriptionSettings(ctx: Ctx, spaceId: string, next: TranscriptionSettings): Promise<void>;
  /**
   * transcript.import, before anything is written: check the recording (null: the source as a
   * whole) can take an imported transcript — it exists in the source, has finished uploading, and
   * no job is about to write this transcript (conflict) — and record the recording's status
   * change in the change log (so undoing the import puts it back). Returns the recording's start
   * on the source clock and its label for summaries (null for the whole source).
   */
  prepareImport(
    ctx: Ctx,
    source: SourceRef,
    recordingId: string | null,
  ): Promise<{ offsetSec: number; label: string | null }>;
  /**
   * transcript.import, after the run is active: mark the recording transcribed, tell clients, and
   * return the source's transcription progress.
   */
  importDone(ctx: Ctx, sourceId: string, recordingId: string | null): Promise<TranscriptStatus>;
  /**
   * When the source's search-by-meaning index last took in its transcript, as Postgres prints the
   * timestamp (null when never); undefined when the source has no index. The legacy migration
   * keeps an up-to-date index up to date (no re-embed).
   */
  embeddingTranscriptAt(db: DbOrTx, sourceId: string): Promise<string | null | undefined>;
  setEmbeddingTranscriptAt(db: DbOrTx, sourceId: string, at: string | null): Promise<void>;
}
