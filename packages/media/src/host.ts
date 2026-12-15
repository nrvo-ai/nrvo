// What the media module needs from the variant it runs in. Media owns recordings (audio and
// video files of a source, with their waveform peaks), their YouTube comments, a team's YouTube
// sign-in and video compilations; the variant owns what those belong to. In AutoLogger a
// **source** is a session (a timeline recordings are placed on) and a **space** is a show. Every
// function takes plain ids (process-ready): no Drizzle rows of the variant's tables cross over.

import type { DbOrTx } from '@nrvo/kernel-pg';

/** How a source got its media, as the variant records it (AutoLogger: sessions.source_kind). */
export type SourceMediaKind = 'recorded' | 'file' | 'youtube';

/** A source as compilations need it: its space, a title, and the video it was imported from. */
export interface SourceVideo {
  id: string;
  spaceId: string;
  title: string;
  kind: SourceMediaKind | null;
  /** The source's video URL (AutoLogger: sessions.source_url), when it has one. */
  url: string | null;
}

export interface MediaHost {
  /** The team a space belongs to (whose YouTube sign-in its yt-dlp runs use), or null. */
  spaceTeam(db: DbOrTx, spaceId: string): Promise<string | null>;
  /** Sources for clips: their space, title and video. Missing ids are left out. */
  sourceVideos(db: DbOrTx, sourceIds: string[]): Promise<SourceVideo[]>;
  /**
   * Recordings were deleted (deleteRecordings), in the same transaction: the variant removes
   * what other modules keep of them (AutoLogger: their transcripts).
   */
  recordingsDeleted(db: DbOrTx, recordingIds: string[]): Promise<void>;
}
