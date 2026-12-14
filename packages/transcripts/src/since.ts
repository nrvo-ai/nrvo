// What changed in sources' transcripts after a time: applied edits (with their range) and run
// switches (a re-transcription, a switch back to an older run, a run deactivated: the whole
// transcript). The knowledge module asks for it, through its host, to tell a page whose
// citations a later edit touched.

import type { DbOrTx } from '@nrvo/kernel-pg';
import { and, eq, gt, inArray, isNull, or, sql } from 'drizzle-orm';
import { sttRuns, transcriptEdits } from './schema.ts';

export interface TranscriptChange {
  sourceId: string;
  /** `edit`: words or a speaker in [startSec, endSec]; `retranscribed`: the whole transcript. */
  kind: 'edit' | 'retranscribed';
  startSec: number | null;
  endSec: number | null;
  at: Date;
}

/**
 * Applied edits and run switches of these sources after `since`, oldest first. A run counts by
 * when it became or stopped being the transcript (`switched_at`), so switching back to an older
 * run is reported too; an active run never switched since that column was added counts by when
 * it was made.
 */
export async function transcriptChangesSince(
  db: DbOrTx,
  sourceIds: string[],
  since: Date,
): Promise<TranscriptChange[]> {
  if (!sourceIds.length) return [];
  const edits = await db
    .select({
      sourceId: transcriptEdits.sessionId,
      startSec: transcriptEdits.startSec,
      endSec: transcriptEdits.endSec,
      at: transcriptEdits.createdAt,
    })
    .from(transcriptEdits)
    .where(
      and(
        inArray(transcriptEdits.sessionId, sourceIds),
        gt(transcriptEdits.createdAt, since),
        // Applied only: a conflict changed nothing, a satisfied edit found the words already so.
        eq(transcriptEdits.status, 'applied'),
      ),
    );
  const runs = await db
    .select({
      sourceId: sttRuns.sessionId,
      // Decoded like created_at (a timestamptz → Date).
      at: sql<Date>`coalesce(${sttRuns.switchedAt}, ${sttRuns.createdAt})`.mapWith(
        sttRuns.createdAt,
      ),
    })
    .from(sttRuns)
    .where(
      and(
        inArray(sttRuns.sessionId, sourceIds),
        eq(sttRuns.status, 'done'),
        or(
          gt(sttRuns.switchedAt, since),
          and(isNull(sttRuns.switchedAt), eq(sttRuns.active, true), gt(sttRuns.createdAt, since)),
        ),
      ),
    );
  return [
    ...edits.map((e) => ({ ...e, kind: 'edit' as const })),
    ...runs.map((r) => ({ ...r, kind: 'retranscribed' as const, startSec: null, endSec: null })),
  ].sort((a, b) => a.at.getTime() - b.at.getTime());
}
