// Deletes the media module owns: recordings, and what the variant calls when it deletes sources
// or spaces, in the same transaction — the cascades the module's tables no longer get from
// foreign keys (they point down only, or within the module). Stored objects are the caller's
// business (AutoLogger deletes a session's or show's whole prefix after commit).

import type { DbOrTx } from '@nrvo/kernel-pg';
import { inArray } from 'drizzle-orm';
import { mediaHost } from './config.ts';
import {
  audioSegments,
  compilations,
  youtubeCommentAnchors,
  youtubeCommentFetches,
  youtubeComments,
  youtubeCommentVectors,
} from './schema.ts';

/**
 * Delete recordings (audio segment rows) and tell the variant (host.recordingsDeleted), which
 * removes what other modules keep of them. Returns the deleted rows (their object keys are for
 * the caller to delete after commit).
 */
export async function deleteRecordings(
  db: DbOrTx,
  recordingIds: string[],
): Promise<(typeof audioSegments.$inferSelect)[]> {
  if (!recordingIds.length) return [];
  const rows = await db
    .delete(audioSegments)
    .where(inArray(audioSegments.id, recordingIds))
    .returning();
  await mediaHost().recordingsDeleted(
    db,
    rows.map((r) => r.id),
  );
  return rows;
}

/**
 * Sources (AutoLogger: sessions) were deleted: delete their recordings (and what other modules
 * keep of them, via host.recordingsDeleted) and their YouTube comments with anchors, vectors and
 * fetch state.
 */
export async function deleteSourceMedia(db: DbOrTx, sourceIds: string[]): Promise<void> {
  if (!sourceIds.length) return;
  const recordings = await db
    .select({ id: audioSegments.id })
    .from(audioSegments)
    .where(inArray(audioSegments.sessionId, sourceIds));
  await deleteRecordings(
    db,
    recordings.map((r) => r.id),
  );
  // Anchors and vectors cascade from their comment; delete by source too, in case any outlived it.
  for (const t of [youtubeCommentAnchors, youtubeCommentVectors, youtubeCommentFetches] as const)
    await db.delete(t).where(inArray(t.sessionId, sourceIds));
  await db.delete(youtubeComments).where(inArray(youtubeComments.sessionId, sourceIds));
}

/** Spaces (AutoLogger: shows) were deleted: delete their compilations. */
export async function deleteSpaceMedia(db: DbOrTx, spaceIds: string[]): Promise<void> {
  if (!spaceIds.length) return;
  await db.delete(compilations).where(inArray(compilations.showId, spaceIds));
}

/** The start (seconds on the source timeline) of each recording, by id. */
export async function recordingStarts(db: DbOrTx, ids: string[]): Promise<Map<string, number>> {
  if (!ids.length) return new Map();
  const rows = await db
    .select({ id: audioSegments.id, startSec: audioSegments.startSec })
    .from(audioSegments)
    .where(inArray(audioSegments.id, ids));
  return new Map(rows.map((a) => [a.id, a.startSec]));
}
