// Team voiceprints (transcripts v2 phase 3, speakers): enrolling a run cluster's voice when
// someone names it with consent, sending the prints in the stt profile, and naming clusters the
// service matched to them when a run becomes active. Thresholds: auto-apply from `auto`, suggest
// from `suggest` (the service reports a match from its own suggest threshold up).

import { type DbOrTx, newId } from '@nrvo/kernel-pg';
import { and, asc, desc, eq, inArray, notInArray } from 'drizzle-orm';
import { transcriptsHost } from './config.ts';
import type { SttProfile } from './contract/sttApi.ts';
import type { RunRow } from './resolve.ts';
import { sessionSpeakers, speakers, speakerVoiceprints, sttRuns } from './schema.ts';

export type VoiceprintRow = typeof speakerVoiceprints.$inferSelect;

/** A print as the change log keeps it: never the embedding (forgetting must remove the voice). */
export function voiceprintSnapshot(r: VoiceprintRow) {
  const { embedding: _, ...rest } = r;
  return { ...rest, consentedAt: rest.consentedAt.toISOString() };
}

/** Match scores (cosine, 0–1) as in the service's /healthz `matchThresholds` (tuned in #549). */
export const VOICE_MATCH_DEFAULTS = { auto: 0.65, suggest: 0.45 };
/** Prints kept per speaker (the newest); the stt contract takes at most 50. */
export const MAX_VOICEPRINTS = 50;
/** Prints per speaker sent in a profile (the newest). */
export const PROFILE_VOICEPRINTS = 20;

/** The thresholds the variant configured (TranscriptsHost.speakerMatch), else the defaults. */
export function voiceMatchThresholds(): { auto: number; suggest: number } {
  return transcriptsHost().speakerMatch ?? VOICE_MATCH_DEFAULTS;
}

/**
 * Store the voices of run clusters as prints of a team speaker, consented by `actorId`. Clusters
 * without an embedding (Deepgram and imported runs carry none) are skipped; a cluster already
 * enrolled for the speaker is not stored twice. Keeps the speaker's newest MAX_VOICEPRINTS.
 */
export async function enrollVoices(
  db: DbOrTx,
  o: {
    speakerId: string;
    sessionId: string;
    clusters: { runId: string; cluster: number }[];
    actorId: string | null;
  },
): Promise<VoiceprintRow[]> {
  const runIds = [...new Set(o.clusters.map((c) => c.runId))];
  if (!runIds.length) return [];
  const runs = new Map(
    (
      await db
        .select({ id: sttRuns.id, speakers: sttRuns.speakers, model: sttRuns.speakerModel })
        .from(sttRuns)
        .where(inArray(sttRuns.id, runIds))
    ).map((r) => [r.id, r]),
  );
  const out: VoiceprintRow[] = [];
  for (const { runId, cluster } of o.clusters) {
    const run = runs.get(runId);
    const embedding = run?.speakers.find((s) => s.cluster === cluster)?.embedding;
    if (!run || !embedding) continue;
    const [row] = await db
      .insert(speakerVoiceprints)
      .values({
        id: newId('vpr'),
        speakerId: o.speakerId,
        embedding,
        model: run.model,
        sourceSessionId: o.sessionId,
        runId,
        cluster,
        consentedBy: o.actorId,
      })
      .onConflictDoNothing()
      .returning();
    if (row) out.push(row);
  }
  if (out.length) {
    const keep = await db
      .select({ id: speakerVoiceprints.id })
      .from(speakerVoiceprints)
      .where(eq(speakerVoiceprints.speakerId, o.speakerId))
      .orderBy(desc(speakerVoiceprints.consentedAt), desc(speakerVoiceprints.id))
      .limit(MAX_VOICEPRINTS);
    await db.delete(speakerVoiceprints).where(
      and(
        eq(speakerVoiceprints.speakerId, o.speakerId),
        // The prints this call stored always stay (they share one consent time).
        notInArray(speakerVoiceprints.id, [...keep.map((k) => k.id), ...out.map((p) => p.id)]),
      ),
    );
  }
  return out;
}

/**
 * The `speakers` of a team's stt profile: each team speaker with prints, its newest
 * PROFILE_VOICEPRINTS as `{ v, model }`. Ordered, so the profile hash is stable.
 */
export async function profileSpeakers(db: DbOrTx, teamId: string): Promise<SttProfile['speakers']> {
  const rows = await db
    .select({
      speakerId: speakerVoiceprints.speakerId,
      embedding: speakerVoiceprints.embedding,
      model: speakerVoiceprints.model,
    })
    .from(speakerVoiceprints)
    .innerJoin(speakers, eq(speakers.id, speakerVoiceprints.speakerId))
    .where(eq(speakers.teamId, teamId))
    .orderBy(
      asc(speakerVoiceprints.speakerId),
      desc(speakerVoiceprints.consentedAt),
      desc(speakerVoiceprints.id),
    );
  const out: SttProfile['speakers'] = [];
  for (const r of rows) {
    let sp = out.at(-1);
    if (sp?.id !== r.speakerId) {
      sp = { id: r.speakerId, embeddings: [] };
      out.push(sp);
    }
    if (sp.embeddings.length < PROFILE_VOICEPRINTS)
      sp.embeddings.push(r.model ? { v: r.embedding, model: r.model } : r.embedding);
  }
  return out;
}

/**
 * Name the clusters of a newly active run that the service matched to an enrolled voice: from
 * `auto` the cluster is that speaker (source "auto"), from `suggest` it is only suggested (source
 * "suggested": transcripts keep the cluster's label until someone confirms it). Clusters already
 * mapped (carried from the previous run, or named) and speakers already mapped in this run are
 * left alone; a match to a speaker of another team is ignored. Returns the clusters mapped.
 */
export async function applyVoiceMatches(db: DbOrTx, run: RunRow): Promise<number> {
  const { auto, suggest } = voiceMatchThresholds();
  const matched = run.speakers.filter((s) => s.match && s.match.score >= suggest);
  if (!matched.length) return 0;
  const source = await transcriptsHost().source(db, run.sessionId);
  if (!source) return 0;
  const ids = [...new Set(matched.map((s) => s.match!.speakerId))];
  // Speakers of this team that still have a voice: a service that ran with an older profile
  // must not name someone whose voice was forgotten since.
  const ours = new Set(
    (
      await db
        .selectDistinct({ id: speakers.id })
        .from(speakers)
        .innerJoin(speakerVoiceprints, eq(speakerVoiceprints.speakerId, speakers.id))
        .where(and(inArray(speakers.id, ids), eq(speakers.teamId, source.teamId)))
    ).map((r) => r.id),
  );
  const existing = await db
    .select({ cluster: sessionSpeakers.cluster, speakerId: sessionSpeakers.speakerId })
    .from(sessionSpeakers)
    .where(eq(sessionSpeakers.runId, run.id));
  const takenClusters = new Set(existing.map((m) => m.cluster));
  const takenSpeakers = new Set(existing.flatMap((m) => (m.speakerId ? [m.speakerId] : [])));
  let n = 0;
  for (const s of [...matched].sort((a, b) => b.match!.score - a.match!.score)) {
    const { speakerId, score } = s.match!;
    if (!ours.has(speakerId) || takenClusters.has(s.cluster) || takenSpeakers.has(speakerId))
      continue;
    await db.insert(sessionSpeakers).values({
      id: newId('ssp'),
      sessionId: run.sessionId,
      runId: run.id,
      cluster: s.cluster,
      speakerId,
      label: null,
      source: score >= auto ? 'auto' : 'suggested',
      score,
    });
    takenClusters.add(s.cluster);
    takenSpeakers.add(speakerId);
    n++;
  }
  return n;
}

/**
 * Forget a speaker's voice in stored runs too: drop `embedding` from every run cluster that was
 * enrolled for them or is named them (session_speakers), so no copy in the database can enroll
 * it again. Returns the clusters cleared. (The service's original run JSON in object storage
 * keeps its vectors until the run is deleted.)
 */
export async function eraseRunVoices(
  db: DbOrTx,
  speakerId: string,
  enrolled: { runId: string | null; cluster: number | null }[],
): Promise<number> {
  const named = await db
    .select({ runId: sessionSpeakers.runId, cluster: sessionSpeakers.cluster })
    .from(sessionSpeakers)
    .where(eq(sessionSpeakers.speakerId, speakerId));
  const byRun = new Map<string, Set<number>>();
  for (const c of [...enrolled, ...named])
    if (c.runId && c.cluster !== null)
      byRun.set(c.runId, (byRun.get(c.runId) ?? new Set()).add(c.cluster));
  let n = 0;
  for (const [runId, clusters] of byRun) {
    const [run] = await db
      .select({ speakers: sttRuns.speakers })
      .from(sttRuns)
      .where(eq(sttRuns.id, runId));
    if (!run) continue;
    let changed = false;
    const next = run.speakers.map((s) => {
      if (!clusters.has(s.cluster) || s.embedding === undefined) return s;
      changed = true;
      n++;
      const { embedding: _, ...rest } = s;
      return rest;
    });
    if (changed) await db.update(sttRuns).set({ speakers: next }).where(eq(sttRuns.id, runId));
  }
  return n;
}
