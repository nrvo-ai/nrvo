// How undo works for the transcripts module's change-log entities. The variant registers them
// with the kernel (registerChangeEntity), adding what its clients refetch afterwards; this file
// owns everything that touches the module's tables.

import {
  type ChangeEntityDef,
  type ChangeRow,
  type Ctx,
  changes,
  conflict,
  recordRevert,
} from '@nrvo/kernel-pg';
import { and, eq, gt, sql } from 'drizzle-orm';
import { transcriptsHost } from './config.ts';
import { lockTranscript } from './lock.ts';
import { resolveTranscript } from './resolve.ts';
import { activateRun, deactivateRun } from './runs.ts';
import {
  sessionSpeakers,
  speakerVoiceprints,
  sttRuns,
  transcriptEdits,
  transcriptSegments,
} from './schema.ts';
import { voiceprintSnapshot } from './voiceprints.ts';

/** The module's change-log entities. */
export type TranscriptChangeEntity =
  | 'transcript_segment'
  | 'transcript_edit'
  | 'session_speaker'
  | 'stt_run'
  | 'speaker_voiceprint';

/** Undoing these rewrites a session transcript: under its transcript lock. */
export const TRANSCRIPT_REWRITE_ENTITIES: ReadonlySet<string> = new Set([
  'transcript_edit',
  'session_speaker',
  'stt_run',
]);

/**
 * A transcript edit's "item" is the words it covers: like a newer change to the same item, a
 * later edit over any of those words (still in place, in the same lane) must be undone first.
 */
export async function refuseIfEditedSince(ctx: Ctx, c: ChangeRow): Promise<void> {
  const edits = transcriptEdits;
  // Undo of a create: the edit as it is; redo (undo of a delete): the edit about to come back.
  const [row] = await ctx.db.select().from(edits).where(eq(edits.id, c.entityId));
  const snap = (c.kind === 'delete' ? c.before : null) as {
    sessionId: string;
    seq: number;
    lane: number;
    startSec: number;
    endSec: number;
  } | null;
  const own = row ?? snap;
  if (!own) return;
  const [later] = await ctx.db
    .select({ id: edits.id })
    .from(edits)
    .where(
      and(
        eq(edits.sessionId, own.sessionId),
        eq(edits.lane, own.lane ?? 0),
        gt(edits.seq, own.seq),
        sql`${edits.id} <> ${c.entityId}`,
        sql`${edits.startSec} <= ${own.endSec} and ${edits.endSec} >= ${own.startSec}`,
      ),
    )
    .limit(1);
  if (later)
    throw conflict(
      'A later edit changed these words again; undo that one first (or the whole later call with changes_revertGroup).',
    );
}

/**
 * Undo a run switch (transcript.import, transcript.setActiveRun): the run active before it
 * becomes active again (none: the recording has no transcript again). The run switched away
 * from is kept (inactive), so redo (undoing the undo) switches back the same way. Edits are
 * re-anchored either way. Returns the undo's change id; the caller tells clients.
 */
export async function undoRunSwitch(ctx: Ctx, c: ChangeRow): Promise<string> {
  if (c.sessionId) await lockTranscript(ctx.db, c.sessionId);
  const before = (c.before ?? {}) as { activeRunId?: string | null };
  const after = (c.after ?? {}) as { activeRunId?: string | null };
  const [current] = after.activeRunId
    ? await ctx.db.select().from(sttRuns).where(eq(sttRuns.id, after.activeRunId))
    : [];
  if (current && !current.active)
    throw conflict('The transcript was switched to another run since; undo that first.');
  const [target] = before.activeRunId
    ? await ctx.db.select().from(sttRuns).where(eq(sttRuns.id, before.activeRunId))
    : [];
  if (before.activeRunId && !target) throw conflict('That earlier transcription no longer exists.');
  if (target) await activateRun(ctx.db, target);
  else if (current) await deactivateRun(ctx.db, current);
  await ctx.db.update(changes).set({ revertedAt: new Date() }).where(eq(changes.id, c.id));
  return ctx.record({
    entity: 'stt_run',
    entityId: target?.id ?? c.entityId,
    kind: 'update',
    summary: `Undid: ${c.summary}`,
    showId: c.showId,
    teamId: c.teamId,
    sessionId: c.sessionId,
    before: { activeRunId: after.activeRunId ?? null },
    after: { activeRunId: before.activeRunId ?? null },
    revertOf: c.id,
  });
}

/**
 * The module's entities for registerChangeEntity: the table each lives in and the special undo
 * paths. `rebuilds`: after an undo the session's transcript is rebuilt (rebuildTranscripts).
 */
export const transcriptChangeEntities: Record<
  TranscriptChangeEntity,
  Pick<ChangeEntityDef<Set<string> | undefined>, 'table' | 'revert' | 'beforeRevert'> & {
    rebuilds: boolean;
  }
> = {
  // Pre-v2 segment edits stay in the log as history only: the segments table is no longer read.
  transcript_segment: {
    table: transcriptSegments,
    rebuilds: false,
    revert: async () => {
      throw conflict(
        'This transcript change was made before transcripts were rebuilt as edits and can no longer be undone here; correct the text with transcript_edit instead.',
      );
    },
  },
  // Transcript edits and speaker names: undo removes or restores the row, then the session's
  // transcript is rebuilt.
  transcript_edit: {
    table: transcriptEdits,
    rebuilds: true,
    async beforeRevert(ctx, c) {
      if (c.sessionId) await lockTranscript(ctx.db, c.sessionId);
      await refuseIfEditedSince(ctx, c);
    },
  },
  session_speaker: {
    table: sessionSpeakers,
    rebuilds: true,
    async beforeRevert(ctx, c) {
      if (c.sessionId) await lockTranscript(ctx.db, c.sessionId);
    },
  },
  // Enrolled voices: undoing an enrollment deletes the print; a forgotten voice is never
  // restored by undo (biometric data comes back only with a new consent: enroll it again).
  speaker_voiceprint: {
    table: speakerVoiceprints,
    rebuilds: false,
    // Its own revert, so no snapshot ever holds the embedding (voicePrintSnapshot).
    async revert(ctx, c) {
      if (c.kind !== 'create')
        throw conflict(
          'A forgotten voice is not restored by undo. Name the speaker again with enrollVoice: true (transcript_edit) to enroll it anew.',
        );
      const [gone] = await ctx.db
        .delete(speakerVoiceprints)
        .where(eq(speakerVoiceprints.id, c.entityId))
        .returning();
      // The enrollment was a mistake: take the voice out of the service's profile now.
      const source = gone ? await transcriptsHost().source(ctx.db, gone.sourceSessionId) : null;
      if (source) transcriptsHost().voiceprintsChanged?.(ctx, source.teamId);
      return recordRevert(ctx, c, {
        before: gone ? voiceprintSnapshot(gone) : null,
        after: null,
      });
    },
  },
  // Run switches are undone by undoRunSwitch (which takes the lock itself).
  stt_run: {
    table: sttRuns,
    rebuilds: false,
    async beforeRevert(ctx, c) {
      if (c.sessionId) await lockTranscript(ctx.db, c.sessionId);
    },
  },
};

/** Rebuild the transcripts of sessions an undo changed (the caller tells their clients). */
export async function rebuildTranscripts(ctx: Ctx, ids: Iterable<string>): Promise<void> {
  for (const id of ids) await resolveTranscript(ctx.db, id);
}
