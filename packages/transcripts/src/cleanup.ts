// What the variant calls when it deletes sources or recordings, in the same transaction: the
// cascades the module's tables no longer get from foreign keys (they point down only, or within
// the module).

import type { DbOrTx } from '@nrvo/kernel-pg';
import { inArray } from 'drizzle-orm';
import { lockTranscript } from './lock.ts';
import {
  sessionSpeakers,
  sttRuns,
  transcriptEdits,
  transcriptMigrations,
  transcriptSegments,
  transcriptSpans,
  transcriptTurns,
} from './schema.ts';

/**
 * Sources (AutoLogger: sessions) were deleted: delete everything of their transcripts — runs
 * (with their speaker names and spans), edits, the read model, the pre-v2 segments and the
 * migration state. Team speakers stay (they belong to the team).
 */
export async function deleteSourceTranscripts(db: DbOrTx, sourceIds: string[]): Promise<void> {
  if (!sourceIds.length) return;
  // Wait for any writer of these transcripts (transcribe, import, edit) to commit first, so none
  // stores rows for a source after they are deleted (#452). Sorted: no lock-order deadlocks.
  for (const id of [...new Set(sourceIds)].sort()) await lockTranscript(db, id);
  for (const t of [
    transcriptSpans,
    sessionSpeakers,
    transcriptTurns,
    transcriptEdits,
    transcriptSegments,
    transcriptMigrations,
    sttRuns,
  ] as const)
    await db.delete(t).where(inArray(t.sessionId, sourceIds));
}

/**
 * Recordings (AutoLogger: audio segments) were deleted: delete their runs (with their speaker
 * names and spans), their turns and their pre-v2 segments. Edits stay, anchored by time: the
 * caller re-anchors the source (reanchorSession) so edits over the lost words become conflicts.
 */
export async function deleteRecordingTranscripts(
  db: DbOrTx,
  recordingIds: string[],
): Promise<void> {
  if (!recordingIds.length) return;
  await db.delete(sttRuns).where(inArray(sttRuns.audioSegmentId, recordingIds));
  await db.delete(transcriptTurns).where(inArray(transcriptTurns.audioSegmentId, recordingIds));
  await db
    .delete(transcriptSegments)
    .where(inArray(transcriptSegments.audioSegmentId, recordingIds));
}
