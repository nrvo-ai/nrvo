// Test harness: real Postgres, real ops, actors constructed directly.

import type { OpInput, OpName, OpResult } from '@autologger/contract';
import { type Actor, executeOp, newId, type Surface } from '@nrvo/kernel-pg';
import { activateRun, activeRun, appendRun, insertRun, linesToRun } from '@nrvo/transcripts';
import { sql } from 'drizzle-orm';
import { db, schema } from '../db/client.ts';
import { runMigrations } from '../db/migrate.ts';
import { loadOps } from '../kernel.ts';

let ready: Promise<void> | null = null;

export function setupDb(): Promise<void> {
  ready ??= (async () => {
    await runMigrations();
    await loadOps();
  })();
  return ready;
}

/** Wipe all data between tests (keeps schema). */
export async function resetDb(): Promise<void> {
  await db.execute(
    sql`truncate users, teams, oauth_clients, jobs, workers, knowledge.wiki_pages, knowledge.wiki_uploads, transcripts.stt_runs, transcripts.transcript_edits, transcripts.transcript_turns, transcripts.transcript_spans, transcripts.speakers, transcripts.session_speakers, transcripts.transcript_migrations, transcripts.transcript_segments, media.audio_segments, media.youtube_comments, media.youtube_comment_fetches, media.youtube_comment_anchors, media.youtube_comment_vectors, media.compilations, media.team_youtube_cookies restart identity cascade`,
  );
}

export async function makeUser(
  email: string,
  opts: { status?: 'pending' | 'active' | 'disabled'; superadmin?: boolean } = {},
): Promise<Actor> {
  const id = newId('usr');
  await db.insert(schema.users).values({
    id,
    email,
    name: email.split('@')[0]!,
    status: opts.status ?? 'active',
    isSuperadmin: opts.superadmin ?? false,
  });
  return {
    user: {
      id,
      email,
      name: email.split('@')[0]!,
      isSuperadmin: opts.superadmin ?? false,
      status: opts.status ?? 'active',
    },
    via: 'web',
    clientName: null,
    tokenId: null,
    device: null,
  };
}

export function asAgent(actor: Actor, clientName = 'Test Agent'): Actor {
  return { ...actor, via: 'mcp', clientName };
}

export function call<N extends OpName, I extends OpInput<N>>(
  actor: Actor,
  name: N,
  input: I,
  surface?: Surface,
): Promise<OpResult<N, I>> {
  // The kernel's OpResult is the contract's, built from the registered output maps; TypeScript
  // can't tell the two generic conditional types are equal.
  return executeOp(
    name,
    input,
    actor,
    surface ?? (actor.via === 'mcp' ? 'mcp' : actor.via === 'companion' ? 'companion' : 'web'),
  ) as Promise<OpResult<N, I>>;
}

/** Expect an op to fail with a given error code. */
export async function failsWith(p: Promise<unknown>, code: string): Promise<void> {
  try {
    await p;
  } catch (e) {
    const actual =
      (e as { code?: string }).code ??
      (e instanceof Error && e.name === 'ZodError' ? 'bad_request' : 'unknown');
    if (actual !== code)
      throw new Error(`expected ${code}, got ${actual}: ${(e as Error).message}`);
    return;
  }
  throw new Error(`expected ${code}, but the op succeeded`);
}

/** Owner + team + show + session fixture. */
export async function studio() {
  const owner = await makeUser(`owner-${newId('x')}@example.com`);
  const team = await call(owner, 'teams.create', { name: 'Studio' });
  const show = await call(owner, 'shows.create', { teamId: team.id, name: 'Late Night Talk' });
  const session = await call(owner, 'sessions.create', {
    showId: show.id,
    startTimecode: '01:00:00:00',
  });
  return { owner, team, show, session };
}

/** A transcript line to seed (transcripts v2: stored as an imported run, then resolved). */
export interface SeedLine {
  startSec: number;
  endSec: number;
  speaker?: string;
  text: string;
  words?: { w: string; s: number; e: number }[];
  /** Times are session seconds either way; with an audio segment the run belongs to it. */
  audioSegmentId?: string | null;
}

/**
 * Seed a session transcript: one active imported run per recording (or session-level), each
 * line its own turn (as a transcriber's segments). Returns the turn refs ("@<start>") in order.
 */
export async function seedTranscript(sessionId: string, lines: SeedLine[]): Promise<string[]> {
  const groups = new Map<string | null, SeedLine[]>();
  for (const l of lines) {
    const k = l.audioSegmentId ?? null;
    groups.set(k, [...(groups.get(k) ?? []), l]);
  }
  for (const [audioSegmentId, list] of groups) {
    let offset = 0;
    if (audioSegmentId) {
      const [a] = await db
        .select({ startSec: schema.audioSegments.startSec })
        .from(schema.audioSegments)
        .where(sql`${schema.audioSegments.id} = ${audioSegmentId}`);
      offset = a?.startSec ?? 0;
    }
    const run = linesToRun(
      'test',
      list.map((l) => ({ ...l, speaker: l.speaker ?? 'Speaker 1' })),
      offset,
    );
    await db.transaction(async (tx) => {
      const prev = await activeRun(tx, sessionId, audioSegmentId);
      const merged = prev ? appendRun(prev, run) : run;
      const row = await insertRun(tx, { sessionId, audioSegmentId, kind: 'imported', run: merged });
      await activateRun(tx, row);
    });
  }
  return [...lines].sort((a, b) => a.startSec - b.startSec).map((l) => `@${l.startSec.toFixed(1)}`);
}

/** seedTranscript for rows shaped like the pre-v2 segments table (grouped by their sessionId). */
export async function seedSegments(
  rows:
    | (SeedLine & { sessionId: string; id?: string })
    | (SeedLine & { sessionId: string; id?: string })[],
): Promise<void> {
  const list = Array.isArray(rows) ? rows : [rows];
  const bySession = new Map<string, SeedLine[]>();
  for (const { sessionId, id: _id, ...line } of list)
    bySession.set(sessionId, [...(bySession.get(sessionId) ?? []), line]);
  for (const [sessionId, lines] of bySession) await seedTranscript(sessionId, lines);
}

/** The session's turns (read model), in time order. */
export async function turnsOf(sessionId: string) {
  return db
    .select()
    .from(schema.transcriptTurns)
    .where(sql`${schema.transcriptTurns.sessionId} = ${sessionId}`)
    .orderBy(schema.transcriptTurns.startSec);
}
