// Transcript tables (packages/transcripts) hold session and recording ids without a foreign key
// (modules point down only): deleting a session, show, team or recording must delete their
// transcript rows as the cascades did.

import { newId } from '@nrvo/kernel-pg';
import {
  sttRuns,
  transcriptEdits,
  transcriptSegments,
  transcriptTurns,
} from '@nrvo/transcripts/schema';
import { eq, inArray } from 'drizzle-orm';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { db, schema } from '../db/client.ts';
import { call, resetDb, seedTranscript, setupDb, studio } from './harness.ts';

beforeAll(setupDb);
beforeEach(resetDb);

type Owner = Awaited<ReturnType<typeof studio>>['owner'];

/** A transcript with an edit and a legacy segment, so every table has rows for the session. */
async function fill(owner: Owner, sessionId: string) {
  await seedTranscript(sessionId, [{ startSec: 0, endSec: 4, text: 'hello there everyone' }]);
  await call(owner, 'transcript.edit', {
    sessionId,
    edits: [{ at: 0, find: 'hello', replace: 'Hello' }],
  });
  await db.insert(transcriptSegments).values({
    id: newId('seg'),
    sessionId,
    startSec: 0,
    endSec: 4,
    text: 'hello there everyone',
  });
}

async function rowsOf(sessionIds: string[]) {
  const count = async (t: typeof sttRuns | typeof transcriptTurns | typeof transcriptEdits) =>
    (await db.select({ id: t.id }).from(t).where(inArray(t.sessionId, sessionIds))).length;
  return {
    runs: await count(sttRuns),
    turns: await count(transcriptTurns),
    edits: await count(transcriptEdits),
    legacy: (
      await db
        .select({ id: transcriptSegments.id })
        .from(transcriptSegments)
        .where(inArray(transcriptSegments.sessionId, sessionIds))
    ).length,
  };
}

const none = { runs: 0, turns: 0, edits: 0, legacy: 0 };

describe('deleting a scope deletes its transcripts', () => {
  it('sessions.delete, shows.delete and teams.delete leave no transcript rows behind', async () => {
    const { owner, team, show, session } = await studio();
    const other = await call(owner, 'sessions.create', { showId: show.id });
    const show2 = await call(owner, 'shows.create', { teamId: team.id, name: 'Second' });
    const session2 = await call(owner, 'sessions.create', { showId: show2.id });
    for (const s of [session, other, session2]) await fill(owner, s.id);

    expect(await rowsOf([session.id])).toEqual({ runs: 1, turns: 1, edits: 1, legacy: 1 });
    await call(owner, 'sessions.delete', { sessionId: session.id });
    expect(await rowsOf([session.id])).toEqual(none);

    await call(owner, 'shows.delete', { showId: show.id });
    expect(await rowsOf([other.id])).toEqual(none);

    expect((await rowsOf([session2.id])).runs).toBe(1);
    await call(owner, 'teams.delete', { teamId: team.id });
    expect(await rowsOf([session2.id])).toEqual(none);
  });

  it("media.delete deletes the recording's runs and turns; edits stay, re-anchored", async () => {
    const { owner, session } = await studio();
    const audId = newId('aud');
    await db.insert(schema.audioSegments).values({
      id: audId,
      sessionId: session.id,
      ordinal: 1,
      startSec: 0,
      mimeType: 'audio/mpeg',
      origin: 'file',
      objectKey: 'k',
      status: 'transcribed',
    });
    await seedTranscript(session.id, [
      { startSec: 0, endSec: 4, text: 'hello there everyone', audioSegmentId: audId },
    ]);
    await call(owner, 'transcript.edit', {
      sessionId: session.id,
      edits: [{ at: 0, find: 'hello', replace: 'Hello' }],
    });
    await call(owner, 'media.delete', { segmentId: audId });
    const runs = await db.select().from(sttRuns).where(eq(sttRuns.audioSegmentId, audId));
    const turns = await db
      .select()
      .from(transcriptTurns)
      .where(eq(transcriptTurns.audioSegmentId, audId));
    expect({ runs: runs.length, turns: turns.length }).toEqual({ runs: 0, turns: 0 });
    const [edit] = await db
      .select()
      .from(transcriptEdits)
      .where(eq(transcriptEdits.sessionId, session.id));
    expect(edit?.status).toBe('conflict');
  });
});
