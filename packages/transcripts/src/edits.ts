// Storing transcript edits: turn wanted changes into transcript_edits rows (applied to an
// in-memory word list as they are made, so later changes in the same call see earlier ones),
// and the speaker targets they name. Ops record the rows in the change log; the worker's rule
// edits and the v2 data migration store them without.

import { changes, type DbOrTx, newId } from '@nrvo/kernel-pg';
import { and, eq, sql } from 'drizzle-orm';
import { secondsToClock } from './clock.ts';
import { transcriptsHost } from './config.ts';
import { applyEdit, type EditLike, type Lanes, type RWord, textEdits, wordsIn } from './core.ts';
import type { EditRow } from './resolve.ts';

import { speakers, transcriptEdits } from './schema.ts';

/** A speaker an edit assigns: a team speaker, or (generic "Speaker 3") just a label. */
export interface SpeakerTarget {
  speakerId: string | null;
  label: string;
}

/** Labels that stay labels (no team speaker): the transcriber's own "Speaker 3". */
export const GENERIC_SPEAKER = /^speaker\s+([a-z]|\d+)$/i;

/** The team speaker called `name` (any case), created when missing; generic labels stay labels. */
export async function speakerTarget(
  db: DbOrTx,
  teamId: string,
  name: string,
  createdBy: string | null,
): Promise<SpeakerTarget> {
  const label = name.trim();
  if (GENERIC_SPEAKER.test(label)) return { speakerId: null, label };
  const [found] = await db
    .select({ id: speakers.id, name: speakers.name })
    .from(speakers)
    .where(and(eq(speakers.teamId, teamId), sql`lower(${speakers.name}) = lower(${label})`));
  if (found) return { speakerId: found.id, label: found.name };
  const [made] = await db
    .insert(speakers)
    .values({ id: newId('spk'), teamId, name: label, createdBy })
    .onConflictDoNothing()
    .returning({ id: speakers.id, name: speakers.name });
  if (made) return { speakerId: made.id, label: made.name };
  // Created concurrently.
  return speakerTarget(db, teamId, name, createdBy);
}

export const keyOfTarget = (t: SpeakerTarget) =>
  t.speakerId ? `s:${t.speakerId}` : `l:${t.label}`;

/** Writes edits for one session, keeping its words (by lane, midpoint order) in step. */
export class EditWriter {
  readonly rows: EditRow[] = [];
  private db: DbOrTx;
  private sessionId: string;
  lanes: Lanes;
  private by: { userId: string | null; via: EditRow['via'] };
  /** The label of a word's speaker key (for from_speaker). */
  private labelOf: (key: string) => string;
  constructor(
    db: DbOrTx,
    sessionId: string,
    lanes: Lanes,
    by: { userId: string | null; via: EditRow['via'] },
    labelOf: (key: string) => string,
  ) {
    this.db = db;
    this.sessionId = sessionId;
    this.lanes = lanes;
    this.by = by;
    this.labelOf = labelOf;
  }

  /** The words of one lane (midpoint order). */
  words(lane: number): RWord[] {
    return this.lanes.get(lane) ?? [];
  }

  private async store(
    lane: number,
    draft: Omit<EditLike, 'id'> & { fromSpeaker?: string | null; target?: SpeakerTarget },
  ) {
    const [row] = await this.db
      .insert(transcriptEdits)
      .values({
        id: newId('ted'),
        sessionId: this.sessionId,
        startSec: draft.startSec,
        endSec: draft.endSec,
        kind: draft.kind,
        lane,
        fromText: draft.fromText,
        toText: draft.kind === 'text' ? (draft.toText ?? '') : null,
        fromSpeaker: draft.fromSpeaker ?? null,
        speakerId: draft.target?.speakerId ?? null,
        speakerLabel: draft.target?.label ?? null,
        createdBy: this.by.userId,
        via: this.by.via,
      })
      .returning();
    this.lanes.set(
      lane,
      applyEdit(this.words(lane), {
        ...draft,
        id: row!.id,
        key: draft.target ? keyOfTarget(draft.target) : undefined,
        quiet: this.by.via === 'worker',
      }),
    );
    this.rows.push(row!);
    return row!;
  }

  /** Replace words [i0, i1) of a lane with `newTokens`: one edit per changed stretch. */
  async text(lane: number, i0: number, i1: number, newTokens: string[]): Promise<EditRow[]> {
    const out: EditRow[] = [];
    // Each draft's span refers to the words before any of them is applied; they never overlap.
    const drafts = textEdits(this.words(lane), i0, i1, newTokens);
    for (const d of drafts) out.push(await this.store(lane, d));
    return out;
  }

  /** Give words [i0, i1) of a lane to `target` (skipped when they all have it already). */
  async speaker(
    lane: number,
    i0: number,
    i1: number,
    target: SpeakerTarget,
  ): Promise<EditRow | null> {
    if (i1 <= i0) return null;
    const key = keyOfTarget(target);
    const list = this.words(lane).slice(i0, i1);
    if (list.every((w) => w.k === key)) return null;
    const mid = (w: RWord) => (w.s + w.e) / 2;
    return this.store(lane, {
      kind: 'speaker',
      startSec: mid(list[0]!),
      endSec: mid(list[list.length - 1]!),
      fromText: list.map((w) => w.w).join(' '),
      toText: null,
      fromSpeaker: this.labelOf(list[0]!.k),
      target,
    });
  }

  /** Words of a lane whose midpoint lies in [s, e]. */
  range(lane: number, s: number, e: number): [number, number] {
    return wordsIn(this.words(lane), s, e);
  }
}

/**
 * Change-log entries for edits the worker made (the show's rules at transcription): attributed to
 * the job's actor via "worker", one group per call, undoable one by one like any edit.
 */
export async function recordWorkerEdits(
  db: DbOrTx,
  rows: EditRow[],
  opts: { sessionId: string; actorId: string | null; op?: string },
): Promise<void> {
  if (!rows.length) return;
  const session = await transcriptsHost().source(db, opts.sessionId);
  if (!session) return;
  const groupId = newId('grp');
  await db.insert(changes).values(
    rows.map((e) => ({
      id: newId('chg'),
      at: sql`clock_timestamp()`,
      actorId: opts.actorId,
      via: 'worker' as const,
      op: opts.op ?? 'transcribe',
      entity: 'transcript_edit' as const,
      entityId: e.id,
      kind: 'create' as const,
      summary: `Show rule at ${secondsToClock(e.startSec)}: "${e.fromText.slice(0, 60)}" → "${(e.toText ?? '').slice(0, 60)}"`,
      sessionId: opts.sessionId,
      showId: session.showId,
      before: null,
      after: JSON.parse(JSON.stringify(e)),
      groupId,
    })),
  );
}
