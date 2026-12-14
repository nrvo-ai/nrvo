// Recording (audio segment) helpers for the variant's ops and jobs.

import { type DbOrTx, jobs } from '@nrvo/kernel-pg';
import { and, eq, sql } from 'drizzle-orm';
import { audioSegments } from './schema.ts';

/** Next ordinal and the session time where the existing (non-failed) segments end. */
export async function nextSegmentSlot(
  tx: DbOrTx,
  sessionId: string,
): Promise<{ ordinal: number; endSec: number }> {
  const [r] = await tx
    .select({
      ordinal: sql<number>`coalesce(max(${audioSegments.ordinal}), 0)::int + 1`,
      endSec: sql<number>`coalesce(sum(${audioSegments.durationSec}) filter (where ${audioSegments.status} <> 'failed'), 0)::float`,
    })
    .from(audioSegments)
    .where(eq(audioSegments.sessionId, sessionId));
  return { ordinal: r?.ordinal ?? 1, endSec: r?.endSec ?? 0 };
}

/**
 * Segment states whose audio is in storage (waveform jobs, the backfill, media.rewaveform). A
 * failed segment is one whose transcription failed; its audio is stored.
 */
export const STORED = ['ready', 'transcribing', 'transcribed', 'failed'] as const;

/** The queued or running job of `kind` (default transcribe) for one audio segment, or null. */
export async function activeTranscribeJob(
  tx: DbOrTx,
  segmentId: string,
  kind: 'transcribe' | 'waveform' = 'transcribe',
) {
  const [row] = await tx
    .select()
    .from(jobs)
    .where(
      and(
        eq(jobs.kind, kind),
        sql`${jobs.status} in ('queued','running')`,
        sql`${jobs.payload}->>'segmentId' = ${segmentId}`,
      ),
    )
    .limit(1);
  return row ?? null;
}
