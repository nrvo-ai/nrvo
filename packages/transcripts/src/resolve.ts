// The transcript read model: load the active runs and edits of a session, resolve them into
// words, and store the speaker turns (transcript_turns) that every reader uses. Deterministic:
// the same runs, edits and speaker map always give the same turns.

import { type DbOrTx, newId } from '@nrvo/kernel-pg';
import { and, asc, eq, inArray, ne, sql } from 'drizzle-orm';
import { transcriptsHost } from './config.ts';
import { WORD_FLAGS } from './contract/transcriptRun.ts';
import {
  applyEditsLanes,
  buildTurns,
  type EditLike,
  flatLanes,
  type Lanes,
  mid,
  type RWord,
  reanchorLanes,
  type SpeakerOf,
  sortWords,
  type Turn,
  toLanes,
} from './core.ts';
import {
  sessionSpeakers,
  speakers,
  sttRuns,
  transcriptEdits,
  transcriptSpans,
  transcriptTurns,
} from './schema.ts';

export type RunRow = typeof sttRuns.$inferSelect;
export type EditRow = typeof transcriptEdits.$inferSelect;

/** The speaker key an edit gives its words. */
export const editKey = (e: Pick<EditRow, 'speakerId' | 'speakerLabel'>) =>
  e.speakerId ? `s:${e.speakerId}` : e.speakerLabel !== null ? `l:${e.speakerLabel}` : undefined;

export const toEditLike = (e: EditRow): EditLike => ({
  id: e.id,
  kind: e.kind,
  startSec: e.startSec,
  endSec: e.endSec,
  fromText: e.fromText,
  toText: e.toText,
  key: editKey(e),
  lane: e.lane,
  quiet: e.via === 'worker',
});

/** The default label of a run's cluster: the label the run gave it, else "Speaker <n+1>". */
export function clusterLabel(run: Pick<RunRow, 'speakers'>, cluster: number): string {
  return run.speakers.find((s) => s.cluster === cluster)?.label ?? `Speaker ${cluster + 1}`;
}

export function parseRunKey(key: string): { runId: string; cluster: number } | null {
  const m = /^r:(.+):(\d+)$/.exec(key);
  return m ? { runId: m[1]!, cluster: Number(m[2]) } : null;
}

/**
 * Words of one run in session seconds (offset by its recording's start). A word the run put in
 * no cluster (`spk` -1) takes the speaker of the nearest assigned word in its lane (the previous
 * one, else the next), so a stray unassigned word does not split a turn; it has no speaker only
 * when nothing in its lane is assigned.
 */
export function runWords(run: RunRow, offsetSec: number): RWord[] {
  const w = run.words;
  const out: RWord[] = w.text.map((text, i) => {
    const c = w.conf?.[i];
    const cluster = w.spk?.[i] ?? 0;
    return {
      w: text,
      s: w.start[i]! + offsetSec,
      e: w.end[i]! + offsetSec,
      ...(c === undefined ? {} : { c }),
      k: cluster < 0 ? '' : `r:${run.id}:${cluster}`,
      lane: w.lane?.[i] ?? 0,
      a: run.audioSegmentId,
      ...(run.kind === 'chunk' ? { prov: true } : {}),
      ...((w.flags?.[i] ?? 0) & WORD_FLAGS.turnStart ? { b: true } : {}),
    };
  });
  if (!w.spk?.some((c) => c < 0)) return out;
  const order = out
    .map((_, i) => i)
    .sort((a, b) => out[a]!.lane - out[b]!.lane || out[a]!.s - out[b]!.s);
  const unassigned = (i: number) => (w.spk?.[i] ?? 0) < 0;
  // previous assigned key in the lane, then (for a lane that starts unassigned) the next
  const fill = new Map<number, string>();
  let lane = -1;
  let prev = '';
  for (const i of order) {
    if (out[i]!.lane !== lane) {
      lane = out[i]!.lane;
      prev = '';
    }
    if (unassigned(i)) {
      if (prev) fill.set(i, prev);
    } else prev = out[i]!.k;
  }
  lane = -1;
  let next = '';
  for (const i of [...order].reverse()) {
    if (out[i]!.lane !== lane) {
      lane = out[i]!.lane;
      next = '';
    }
    if (unassigned(i)) {
      if (!fill.has(i) && next) fill.set(i, next);
    } else next = out[i]!.k;
  }
  for (const [i, k] of fill) out[i] = { ...out[i]!, k };
  return out;
}

/** Where each run's recording starts on the session clock (seconds), by recording id. */
async function recordingOffsets(db: DbOrTx, runs: RunRow[]): Promise<Map<string, number>> {
  const ids = [...new Set(runs.flatMap((r) => (r.audioSegmentId ? [r.audioSegmentId] : [])))];
  return ids.length ? transcriptsHost().recordingStarts(db, ids) : new Map();
}

/** The active runs of a session and their words, in midpoint order. */
export async function loadBase(
  db: DbOrTx,
  sessionId: string,
): Promise<{ runs: RunRow[]; words: RWord[] }> {
  const runs = await db
    .select()
    .from(sttRuns)
    .where(and(eq(sttRuns.sessionId, sessionId), eq(sttRuns.active, true)))
    .orderBy(asc(sttRuns.createdAt), asc(sttRuns.id));
  const offsets = await recordingOffsets(db, runs);
  const words = sortWords(
    runs.flatMap((r) => runWords(r, r.audioSegmentId ? (offsets.get(r.audioSegmentId) ?? 0) : 0)),
  );
  return { runs, words };
}

export async function loadEdits(db: DbOrTx, sessionId: string): Promise<EditRow[]> {
  return db
    .select()
    .from(transcriptEdits)
    .where(eq(transcriptEdits.sessionId, sessionId))
    .orderBy(asc(transcriptEdits.seq), asc(transcriptEdits.id));
}

/** Who a speaker key is: team speaker, label-only mapping, or the run's default label. */
export async function speakerResolver(
  db: DbOrTx,
  sessionId: string,
  runs: RunRow[],
  edits: EditRow[],
): Promise<(key: string) => SpeakerOf> {
  const maps = await db
    .select({
      runId: sessionSpeakers.runId,
      cluster: sessionSpeakers.cluster,
      speakerId: sessionSpeakers.speakerId,
      label: sessionSpeakers.label,
    })
    .from(sessionSpeakers)
    // A suggestion (a voiceprint match below the auto threshold) names nobody until confirmed.
    .where(and(eq(sessionSpeakers.sessionId, sessionId), ne(sessionSpeakers.source, 'suggested')));
  const ids = [
    ...new Set([
      ...maps.flatMap((m) => (m.speakerId ? [m.speakerId] : [])),
      ...edits.flatMap((e) => (e.speakerId ? [e.speakerId] : [])),
    ]),
  ];
  const names = new Map(
    ids.length
      ? (
          await db
            .select({ id: speakers.id, name: speakers.name })
            .from(speakers)
            .where(inArray(speakers.id, ids))
        ).map((s) => [s.id, s.name] as const)
      : [],
  );
  const mapOf = new Map(maps.map((m) => [`${m.runId}:${m.cluster}`, m]));
  const runOf = new Map(runs.map((r) => [r.id, r]));
  const team = (id: string): SpeakerOf => ({
    label: names.get(id) ?? 'Unknown speaker',
    speakerId: id,
    identity: `s:${id}`,
  });
  return (key) => {
    if (key.startsWith('s:')) return team(key.slice(2));
    if (key.startsWith('l:')) return { label: key.slice(2), speakerId: null, identity: key };
    const rk = parseRunKey(key);
    if (!rk) return { label: '', speakerId: null, identity: key };
    const m = mapOf.get(`${rk.runId}:${rk.cluster}`);
    if (m?.speakerId) return team(m.speakerId);
    if (m?.label) return { label: m.label, speakerId: null, identity: `l:${m.label}` };
    const run = runOf.get(rk.runId);
    return { label: run ? clusterLabel(run, rk.cluster) : '', speakerId: null, identity: key };
  };
}

/** The resolved words of a session by lane: active runs with the applied edits on top. */
export async function resolvedWords(
  db: DbOrTx,
  sessionId: string,
): Promise<{ runs: RunRow[]; edits: EditRow[]; lanes: Lanes }> {
  const { runs, words } = await loadBase(db, sessionId);
  const edits = await loadEdits(db, sessionId);
  const applied = edits.filter((e) => e.status === 'applied').map(toEditLike);
  return { runs, edits, lanes: applyEditsLanes(toLanes(words), applied) };
}

const sameTurn = (a: Turn, b: typeof transcriptTurns.$inferSelect) =>
  a.startSec === b.startSec &&
  a.endSec === b.endSec &&
  a.lane === b.lane &&
  a.speaker === b.speaker &&
  a.speakerId === b.speakerId &&
  a.speakerKey === b.speakerKey &&
  a.text === b.text &&
  a.edited === b.edited &&
  a.provisional === b.provisional &&
  a.audioSegmentId === b.audioSegmentId &&
  JSON.stringify(a.words) === JSON.stringify(b.words);

/**
 * Rebuild a session's turns from its active runs, applied edits and speaker map, writing only
 * turns that changed (unchanged turns keep their row and updated_at). Returns how many turns were
 * written or removed. Callers publish `invalidate transcript`.
 */
export async function resolveTranscript(
  db: DbOrTx,
  sessionId: string,
): Promise<{ turns: number; written: number; removed: number }> {
  const { runs, edits, lanes } = await resolvedWords(db, sessionId);
  const speakerOf = await speakerResolver(db, sessionId, runs, edits);
  const turns = buildTurns(sessionId, flatLanes(lanes), speakerOf);
  const existing = new Map(
    (await db.select().from(transcriptTurns).where(eq(transcriptTurns.sessionId, sessionId))).map(
      (t) => [t.id, t] as const,
    ),
  );
  const keep = new Set(turns.map((t) => t.id));
  const stale = [...existing.keys()].filter((id) => !keep.has(id));
  if (stale.length)
    for (let i = 0; i < stale.length; i += 1000)
      await db.delete(transcriptTurns).where(inArray(transcriptTurns.id, stale.slice(i, i + 1000)));
  const now = new Date();
  const changed = turns.filter((t) => {
    const old = existing.get(t.id);
    return !old || !sameTurn(t, old);
  });
  for (let i = 0; i < changed.length; i += 500) {
    const rows = changed.slice(i, i + 500).map((t) => ({ ...t, sessionId, updatedAt: now }));
    await db
      .insert(transcriptTurns)
      .values(rows)
      .onConflictDoUpdate({
        target: transcriptTurns.id,
        set: {
          audioSegmentId: sqlExcluded('audio_segment_id'),
          startSec: sqlExcluded('start_sec'),
          endSec: sqlExcluded('end_sec'),
          lane: sqlExcluded('lane'),
          speaker: sqlExcluded('speaker'),
          speakerId: sqlExcluded('speaker_id'),
          speakerKey: sqlExcluded('speaker_key'),
          text: sqlExcluded('text'),
          words: sqlExcluded('words'),
          edited: sqlExcluded('edited'),
          provisional: sqlExcluded('provisional'),
          updatedAt: sqlExcluded('updated_at'),
        },
      });
  }
  return { turns: turns.length, written: changed.length, removed: stale.length };
}

const sqlExcluded = (col: string) => sql.raw(`excluded.${col}`);

/**
 * Re-anchor every edit of a session onto its current active runs (after a run switch), store
 * their new status and span, then rebuild the turns.
 */
export async function reanchorSession(
  db: DbOrTx,
  sessionId: string,
): Promise<{ applied: number; conflict: number; satisfied: number }> {
  const { words } = await loadBase(db, sessionId);
  const edits = await loadEdits(db, sessionId);
  const { result } = reanchorLanes(toLanes(words), edits.map(toEditLike));
  const counts = { applied: 0, conflict: 0, satisfied: 0 };
  const now = new Date();
  for (const e of edits) {
    const r = result.get(e.id)!;
    counts[r.status]++;
    if (r.status !== e.status || r.startSec !== e.startSec || r.endSec !== e.endSec)
      await db
        .update(transcriptEdits)
        .set({ status: r.status, startSec: r.startSec, endSec: r.endSec, updatedAt: now })
        .where(eq(transcriptEdits.id, e.id));
  }
  await resolveTranscript(db, sessionId);
  return counts;
}

/** Rebuild a session's spans (non-speech, quality) from its active runs. */
export async function rebuildSpans(db: DbOrTx, sessionId: string): Promise<void> {
  const { runs } = await loadBase(db, sessionId);
  await db.delete(transcriptSpans).where(eq(transcriptSpans.sessionId, sessionId));
  const offsets = await recordingOffsets(db, runs);
  const rows = runs.flatMap((r) => {
    const off = r.audioSegmentId ? (offsets.get(r.audioSegmentId) ?? 0) : 0;
    return r.spans.map((s) => ({
      id: newId('tsp'),
      sessionId,
      runId: r.id,
      kind: s.kind,
      startSec: s.start + off,
      endSec: s.end + off,
      conf: s.conf ?? null,
      value: s.value ?? null,
      speakerKey: s.spk === undefined ? null : `r:${r.id}:${s.spk}`,
    }));
  });
  for (let i = 0; i < rows.length; i += 1000)
    await db.insert(transcriptSpans).values(rows.slice(i, i + 1000));
}

/**
 * Carry a recording's cluster → speaker map from its previously active run to the new one: each
 * mapped old cluster goes to the new cluster whose words overlap its words the most in time, when
 * that covers at least half of the old cluster's talk time (source "auto").
 */
export async function carrySpeakerMap(
  db: DbOrTx,
  sessionId: string,
  oldRun: RunRow,
  newRun: RunRow,
): Promise<number> {
  // Suggestions stay with their run: the new run gets its own matches.
  const maps = await db
    .select()
    .from(sessionSpeakers)
    .where(and(eq(sessionSpeakers.runId, oldRun.id), ne(sessionSpeakers.source, 'suggested')));
  if (!maps.length) return 0;
  const spans = (run: RunRow) => {
    const out = new Map<number, [number, number][]>();
    run.words.text.forEach((_, i) => {
      const c = run.words.spk?.[i] ?? 0;
      if (c < 0) return;
      out.set(c, [...(out.get(c) ?? []), [run.words.start[i]!, run.words.end[i]!]]);
    });
    return out;
  };
  const olds = spans(oldRun);
  const news = spans(newRun);
  const taken = new Set(
    (
      await db
        .select({ cluster: sessionSpeakers.cluster })
        .from(sessionSpeakers)
        .where(eq(sessionSpeakers.runId, newRun.id))
    ).map((m) => m.cluster),
  );
  let carried = 0;
  for (const m of maps) {
    const mine = olds.get(m.cluster) ?? [];
    const total = mine.reduce((n, [s, e]) => n + (e - s), 0);
    if (total <= 0) continue;
    let best: { cluster: number; overlap: number } | undefined;
    for (const [cluster, theirs] of news) {
      if (taken.has(cluster)) continue;
      let overlap = 0;
      // Both lists are in time order: merge-walk them.
      let j = 0;
      for (const [s, e] of mine) {
        while (j < theirs.length && theirs[j]![1] <= s) j++;
        for (let k = j; k < theirs.length && theirs[k]![0] < e; k++)
          overlap += Math.max(0, Math.min(e, theirs[k]![1]) - Math.max(s, theirs[k]![0]));
      }
      if (!best || overlap > best.overlap) best = { cluster, overlap };
    }
    if (!best || best.overlap < total / 2) continue;
    taken.add(best.cluster);
    await db.insert(sessionSpeakers).values({
      id: newId('ssp'),
      sessionId,
      runId: newRun.id,
      cluster: best.cluster,
      speakerId: m.speakerId,
      label: m.label,
      source: 'auto',
      score: Math.min(1, best.overlap / total),
    });
    carried++;
  }
  return carried;
}

/** Midpoint of a word: re-exported for callers that place edits. */
export { mid };
