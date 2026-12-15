// The one-time move of pre-v2 transcripts (segments + change-log history) to runs + edits.

import { newId } from '@nrvo/kernel-pg';
import { migrateAll } from '@nrvo/transcripts';
import { eq, sql } from 'drizzle-orm';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { db, schema } from '../db/client.ts';
import { call, resetDb, setupDb, studio, turnsOf } from './harness.ts';

/** Sessions whose runs cannot be stored: their migration (and its fallback) fails. */
const failFor = new Set<string>();
vi.mock('../../../../../packages/transcripts/src/runs.ts', async (orig) => {
  const mod = await orig<typeof import('../../../../../packages/transcripts/src/runs.ts')>();
  return {
    ...mod,
    insertRun: async (...args: Parameters<typeof mod.insertRun>) => {
      if (failFor.has(args[1].sessionId)) throw new Error('storage is broken');
      return mod.insertRun(...args);
    },
  };
});

beforeAll(setupDb);
beforeEach(resetDb);

type Seg = typeof schema.transcriptSegments.$inferInsert;

const words = (text: string, s: number, e: number) => {
  const ws = text.split(' ');
  const step = (e - s) / ws.length;
  return ws.map((w, i) => ({ w, s: s + i * step, e: s + (i + 1) * step }));
};

describe('transcripts v2 migration', () => {
  it('turns segment history into a run plus edits that reproduce the transcript', async () => {
    const { owner, show, session } = await studio();
    const seg = (startSec: number, endSec: number, speaker: string, text: string): Seg => ({
      id: newId('seg'),
      sessionId: session.id,
      startSec,
      endSec,
      speaker,
      text,
      words: words(text, startSec, endSec),
    });
    // As transcribed.
    const a = seg(0, 4, 'Speaker 1', 'welcome to the show doctor ing');
    const b = seg(5, 9, 'Speaker 2', 'thanks for having me here');
    const c = seg(10, 14, 'Speaker 1', 'so how did you start? well I was ten');
    // Now: a fixed, Speaker 2 renamed, c split into question and answer.
    const now = [
      { ...a, text: 'welcome to the show Dr. Ng', edited: true },
      { ...b, speaker: 'Dana Kim', edited: true },
      {
        ...c,
        endSec: 12,
        text: 'so how did you start?',
        words: words('so how did you start?', 10, 12),
      },
      seg(12, 14, 'Dana Kim', 'well I was ten'),
    ];
    await db.insert(schema.transcriptSegments).values(now);
    const log = (entityId: string, kind: 'update' | 'create', op: string, before: unknown) => ({
      id: newId('chg'),
      via: 'mcp' as const,
      op,
      entity: 'transcript_segment' as const,
      entityId,
      kind,
      summary: 'test',
      sessionId: session.id,
      showId: show.id,
      before,
      after: {},
    });
    await db
      .insert(schema.changes)
      .values([
        log(a.id!, 'update', 'transcript.updateSegments', a),
        log(b.id!, 'update', 'transcript.renameSpeaker', b),
        log(c.id!, 'update', 'transcript.splitSegment', c),
        log(now[3]!.id!, 'create', 'transcript.splitSegment', null),
      ]);

    const dry = await migrateAll({ dryRun: true });
    expect(dry.map((r) => r.outcome)).toEqual(['edits']);
    expect(await turnsOf(session.id)).toEqual([]);

    const [res] = await migrateAll();
    expect(res).toMatchObject({ outcome: 'edits', textEdits: 1, speakerNames: 1, speakerEdits: 1 });
    expect((await turnsOf(session.id)).map((t) => [t.speaker, t.text])).toEqual([
      ['Speaker 1', 'welcome to the show Dr. Ng'],
      ['Dana Kim', 'thanks for having me here'],
      ['Speaker 1', 'so how did you start?'],
      ['Dana Kim', 'well I was ten'],
    ]);
    // Done once: a second pass finds nothing to move.
    expect(await migrateAll()).toEqual([]);

    // The edits survive a new transcription with shifted timings.
    await call(owner, 'transcript.import', {
      sessionId: session.id,
      format: 'json',
      mode: 'replace',
      content: JSON.stringify([
        {
          startSec: 0.5,
          endSec: 4.5,
          speaker: 'Speaker 1',
          text: 'welcome to the show doctor ing',
        },
      ]),
    });
    expect((await turnsOf(session.id))[0]!.text).toBe('welcome to the show Dr. Ng');
  });

  it('records a failing session and goes on with the others; reads move a session first', async () => {
    const { owner, session } = await studio();
    const other = await call(owner, 'sessions.create', { showId: session.showId });
    const legacy = (sessionId: string, text: string) =>
      db.insert(schema.transcriptSegments).values({
        id: newId('seg'),
        sessionId,
        startSec: 0,
        endSec: 3,
        speaker: 'Speaker 1',
        text,
        words: words(text, 0, 3),
      });
    await legacy(session.id, 'this one fails');
    await legacy(other.id, 'this one moves');
    failFor.add(session.id);
    const results = await migrateAll();
    failFor.clear();
    expect(results.map((r) => [r.sessionId, r.outcome]).sort()).toEqual(
      [
        [session.id, 'failed'],
        [other.id, 'unchanged'],
      ].sort(),
    );
    const [state] = await db
      .select()
      .from(schema.transcriptMigrations)
      .where(eq(schema.transcriptMigrations.sessionId, session.id));
    expect(state).toMatchObject({ state: 'failed', attempts: 1 });
    expect(state!.error).toContain('storage is broken');
    // The next read moves it (the failure was transient).
    const text = await call(owner, 'transcript.text', { sessionId: session.id });
    expect(text.text).toContain('this one fails');
    const [after] = await db
      .select()
      .from(schema.transcriptMigrations)
      .where(eq(schema.transcriptMigrations.sessionId, session.id));
    expect(after).toMatchObject({ state: 'done', attempts: 2 });
  });

  it('moves a session over several recordings with merge and split history, keeping embeddings current', async () => {
    const { owner, show, session } = await studio();
    const audio = async (ordinal: number, startSec: number) => {
      const id = newId('aud');
      await db.insert(schema.audioSegments).values({
        id,
        sessionId: session.id,
        ordinal,
        startSec,
        mimeType: 'audio/mpeg',
        origin: 'file',
        objectKey: `k/${id}`,
        status: 'transcribed',
      });
      return id;
    };
    const a1 = await audio(0, 0);
    const a2 = await audio(1, 100);
    const seg = (audioSegmentId: string, startSec: number, endSec: number, text: string): Seg => ({
      id: newId('seg'),
      sessionId: session.id,
      audioSegmentId,
      startSec,
      endSec,
      speaker: 'Speaker 1',
      text,
      words: words(text, startSec, endSec),
      updatedAt: new Date('2026-01-01T00:00:00Z'),
    });
    // Recording 1: two lines merged into one. Recording 2: one line split in two.
    const m1 = seg(a1, 0, 2, 'hello there');
    const m2 = seg(a1, 2, 4, 'my friend');
    const merged = {
      ...m1,
      endSec: 4,
      text: 'hello there my friend',
      words: words('hello there my friend', 0, 4),
    };
    const s1 = seg(a2, 100, 104, 'first part second part');
    const split1 = { ...s1, endSec: 102, text: 'first part', words: words('first part', 100, 102) };
    const split2 = seg(a2, 102, 104, 'second part');
    await db.insert(schema.transcriptSegments).values([merged, split1, split2]);
    const log = (
      entityId: string,
      kind: 'update' | 'create' | 'delete',
      op: string,
      before: unknown,
    ) => ({
      id: newId('chg'),
      via: 'mcp' as const,
      op,
      entity: 'transcript_segment' as const,
      entityId,
      kind,
      summary: 'test',
      sessionId: session.id,
      showId: show.id,
      before,
      after: {},
    });
    await db
      .insert(schema.changes)
      .values([
        log(m1.id!, 'update', 'transcript.mergeSegments', m1),
        log(m2.id!, 'delete', 'transcript.mergeSegments', m2),
        log(s1.id!, 'update', 'transcript.splitSegment', s1),
        log(split2.id!, 'create', 'transcript.splitSegment', null),
      ]);
    // An embedding that was current before the move.
    await db.insert(schema.sessionEmbeddings).values({
      sessionId: session.id,
      model: 'm',
      transcriptAt: new Date('2026-01-01T00:00:00Z'),
    });
    // The first read moves it.
    const turns = await call(owner, 'transcript.get', { sessionId: session.id });
    // The words and recordings carry over; where lines break follows the original
    // transcription (merges and splits were only re-segmenting, which turns now derive).
    const textOf = (a: string) =>
      turns
        .filter((t) => t.audioSegmentId === a)
        .map((t) => t.text)
        .join(' ');
    expect([textOf(a1), textOf(a2)]).toEqual(['hello there my friend', 'first part second part']);
    const runs = await call(owner, 'transcript.runs', { sessionId: session.id });
    expect(runs.filter((r) => r.active)).toHaveLength(2);
    // Still current: a move alone triggers no re-embed.
    const [emb] = await db.execute<{ same: boolean }>(sql`
      select e.transcript_at = (select max(updated_at) from transcript_turns where session_id = ${session.id}) as same
      from session_embeddings e where e.session_id = ${session.id}`);
    expect(emb!.same).toBe(true);
  });
});
