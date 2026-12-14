// The media module's tables hold session and show ids without foreign keys (modules never
// reference a variant's tables): deleting a session, show or team must remove their rows as the
// dropped cascades did, and the media sweep removes rows a racing write left behind (#452).

import { changes, jobs, newId } from '@nrvo/kernel-pg';
import { wikiCitations, wikiLinks, wikiPages } from '@nrvo/knowledge/schema';
import {
  audioSegments,
  compilations,
  youtubeCommentAnchors,
  youtubeCommentFetches,
  youtubeComments,
} from '@nrvo/media/schema';
import { lockLiveTranscript } from '@nrvo/transcripts';
import { sttRuns, transcriptEdits } from '@nrvo/transcripts/schema';
import { eq, inArray, sql } from 'drizzle-orm';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { db } from '../db/client.ts';
import { ORPHAN_BATCH, sweepOrphanRows } from '../worker/orphans.ts';
import { call, failsWith, resetDb, seedTranscript, setupDb, studio } from './harness.ts';

beforeAll(setupDb);
beforeEach(resetDb);

/** A recording with a transcript, a YouTube comment with an anchor and a fetch row. */
async function fillMedia(sessionId: string) {
  const recordingId = newId('aud');
  await db.insert(audioSegments).values({
    id: recordingId,
    sessionId,
    ordinal: 1,
    mimeType: 'audio/webm',
    origin: 'file',
    objectKey: `sessions/${sessionId}/${recordingId}.webm`,
    status: 'transcribed',
    durationSec: 60,
  });
  await seedTranscript(sessionId, [
    { startSec: 1, endSec: 2, speaker: 'A', text: 'hello there', audioSegmentId: recordingId },
  ]);
  const commentRowId = newId('ytc');
  await db.insert(youtubeComments).values({
    id: commentRowId,
    sessionId,
    commentId: `c-${sessionId}`,
    ordinal: 0,
    text: '1:00 great bit',
  });
  await db
    .insert(youtubeCommentAnchors)
    .values({ id: newId('yta'), commentRowId, sessionId, startSec: 60 });
  await db.insert(youtubeCommentFetches).values({ sessionId, storedCount: 1 });
  return recordingId;
}

async function mediaRows(sessionIds: string[], recordingIds: string[]) {
  const count = async (q: Promise<unknown[]>) => (await q).length;
  return {
    recordings: await count(
      db.select().from(audioSegments).where(inArray(audioSegments.sessionId, sessionIds)),
    ),
    comments: await count(
      db.select().from(youtubeComments).where(inArray(youtubeComments.sessionId, sessionIds)),
    ),
    anchors: await count(
      db
        .select()
        .from(youtubeCommentAnchors)
        .where(inArray(youtubeCommentAnchors.sessionId, sessionIds)),
    ),
    fetches: await count(
      db
        .select()
        .from(youtubeCommentFetches)
        .where(inArray(youtubeCommentFetches.sessionId, sessionIds)),
    ),
    recordingRuns: await count(
      db.select().from(sttRuns).where(inArray(sttRuns.audioSegmentId, recordingIds)),
    ),
  };
}

const none = { recordings: 0, comments: 0, anchors: 0, fetches: 0, recordingRuns: 0 };

async function addCompilation(showId: string) {
  const id = newId('cmp');
  await db.insert(compilations).values({ id, showId, title: 'Reel', clips: [], durationSec: 10 });
  return id;
}

describe('deleting a scope deletes its media rows', () => {
  it('sessions.delete removes recordings (and their transcripts) and YouTube comments', async () => {
    const { owner, session } = await studio();
    const recordingId = await fillMedia(session.id);
    expect(await mediaRows([session.id], [recordingId])).toEqual({
      recordings: 1,
      comments: 1,
      anchors: 1,
      fetches: 1,
      recordingRuns: 1,
    });
    await call(owner, 'sessions.delete', { sessionId: session.id });
    expect(await mediaRows([session.id], [recordingId])).toEqual(none);
  });

  it('shows.delete removes compilations; teams.delete removes show pages, links and citations', async () => {
    const { owner, team, show, session } = await studio();
    const show2 = await call(owner, 'shows.create', { teamId: team.id, name: 'Second' });
    const session2 = await call(owner, 'sessions.create', { showId: show2.id });
    const recording2 = await fillMedia(session2.id);
    const compilationId = await addCompilation(show.id);
    const compilation2 = await addCompilation(show2.id);
    const page = await call(owner, 'wiki.upsert', {
      showId: show2.id,
      kind: 'topic',
      title: 'Bits',
      bodyMd: `See [[Dana]] and [the cold open](@${session2.id}:1-2).`,
    });
    expect(await db.select().from(wikiLinks).where(eq(wikiLinks.fromPageId, page.id))).toHaveLength(
      1,
    );
    expect(
      await db.select().from(wikiCitations).where(eq(wikiCitations.fromPageId, page.id)),
    ).toHaveLength(1);

    await call(owner, 'shows.delete', { showId: show.id });
    expect(await db.select().from(compilations).where(eq(compilations.id, compilationId))).toEqual(
      [],
    );
    expect(session.showId).toBe(show.id);

    await call(owner, 'teams.delete', { teamId: team.id });
    expect(await db.select().from(compilations).where(eq(compilations.id, compilation2))).toEqual(
      [],
    );
    expect(await mediaRows([session2.id], [recording2])).toEqual(none);
    expect(await db.select().from(wikiPages).where(eq(wikiPages.showId, show2.id))).toEqual([]);
    expect(await db.select().from(wikiLinks).where(eq(wikiLinks.fromPageId, page.id))).toEqual([]);
    expect(
      await db.select().from(wikiCitations).where(eq(wikiCitations.fromPageId, page.id)),
    ).toEqual([]);
  });
});

describe('the media sweep removes orphan rows (#452)', () => {
  it('finds rows naming deleted sessions, shows and recordings, and deletes them unless dry run', async () => {
    const { session } = await studio();
    const live = await fillMedia(session.id);
    // Rows a racing write left behind: they name a session, show and recording that are gone.
    const goneSession = 'ses_gone';
    const goneShow = 'shw_gone';
    const goneRecording = await fillMedia(goneSession);
    await db.delete(audioSegments).where(eq(audioSegments.id, goneRecording));
    const strayRecording = 'aud_gone';
    await db
      .update(sttRuns)
      .set({ audioSegmentId: strayRecording })
      .where(eq(sttRuns.sessionId, session.id));
    await addCompilation(goneShow);
    const old = sql`now() - interval '2 hours'`;
    await db.insert(jobs).values({ id: newId('job'), kind: 'embed', sessionId: goneSession });
    await db.execute(
      sql`update kernel.jobs set created_at = ${old} where session_id = ${goneSession}`,
    );
    // A job queued under an hour ago is left alone: the 1-hour guard covers a write that is
    // racing a delete right now (the delete has already removed everything older).
    const fresh = newId('job');
    await db.insert(jobs).values({ id: fresh, kind: 'embed', showId: 'shw_uncommitted' });
    await db.insert(changes).values({
      id: newId('chg'),
      at: new Date(Date.now() - 3 * 3600_000),
      via: 'worker',
      op: 'test',
      entity: 'event',
      entityId: 'evt_x',
      kind: 'create',
      summary: 'stray',
      showId: goneShow,
      sessionId: goneSession,
    });

    const found = await sweepOrphanRows(db, true);
    expect(found).toMatchObject({
      sessionIds: [goneSession],
      showIds: [goneShow],
      recordingIds: [strayRecording, goneRecording].sort(),
    });
    // Dry run: nothing deleted.
    expect((await mediaRows([goneSession], [])).comments).toBe(1);

    await sweepOrphanRows(db, false);
    expect(await mediaRows([goneSession], [goneRecording])).toEqual(none);
    expect(await db.select().from(compilations).where(eq(compilations.showId, goneShow))).toEqual(
      [],
    );
    expect(
      await db.select().from(sttRuns).where(eq(sttRuns.audioSegmentId, strayRecording)),
    ).toEqual([]);
    expect(await db.select().from(jobs).where(eq(jobs.sessionId, goneSession))).toEqual([]);
    expect(await db.select().from(changes).where(eq(changes.sessionId, goneSession))).toEqual([]);
    expect(await db.select().from(jobs).where(eq(jobs.id, fresh))).toHaveLength(1);
    // Live rows stay.
    expect((await mediaRows([session.id], [live])).recordings).toBe(1);
    // Nothing left to find (the fresh job's show is not counted until the job is an hour old).
    expect(await sweepOrphanRows(db, true)).toMatchObject({
      sessionIds: [],
      showIds: [],
      recordingIds: [],
    });
  });
});

describe('orphan sweep follow-ups', () => {
  it('re-anchors a live session whose recording went without its transcript rows', async () => {
    const { owner, session } = await studio();
    const recordingId = newId('aud');
    await db.insert(audioSegments).values({
      id: recordingId,
      sessionId: session.id,
      ordinal: 1,
      mimeType: 'audio/webm',
      origin: 'file',
      objectKey: `sessions/${session.id}/${recordingId}.webm`,
      status: 'transcribed',
      durationSec: 60,
    });
    const [ref] = await seedTranscript(session.id, [
      { startSec: 1, endSec: 4, text: 'my guest is doctor ing', audioSegmentId: recordingId },
    ]);
    await call(owner, 'transcript.edit', {
      sessionId: session.id,
      edits: [{ at: ref!, find: 'doctor ing', replace: 'Dr. Ng' }],
    });
    // The recording row goes without deleteRecordings (as a raced write could leave it).
    await db.delete(audioSegments).where(eq(audioSegments.id, recordingId));
    await db.transaction((tx) => sweepOrphanRows(tx, false));
    expect(await db.select().from(sttRuns).where(eq(sttRuns.audioSegmentId, recordingId))).toEqual(
      [],
    );
    const edits = await db
      .select({ status: transcriptEdits.status })
      .from(transcriptEdits)
      .where(eq(transcriptEdits.sessionId, session.id));
    expect(edits.map((e) => e.status)).toEqual(['conflict']);
  });

  it('a transcript write that waited for a delete answers not_found', async () => {
    await failsWith(
      db.transaction((tx) => lockLiveTranscript(tx, 'ses_deleted_meanwhile')),
      'not_found',
    );
  });

  it('removes at most one batch of orphan ids per sweep', async () => {
    await db.insert(youtubeCommentFetches).values(
      Array.from({ length: ORPHAN_BATCH + 5 }, (_, i) => ({
        sessionId: `ses_gone_${String(i).padStart(4, '0')}`,
        storedCount: 0,
      })),
    );
    const first = await db.transaction((tx) => sweepOrphanRows(tx, false));
    expect(first.sessionIds).toHaveLength(ORPHAN_BATCH);
    expect(Object.keys(first.scanMs)).toContain('media.youtube_comment_fetches.session_id');
    const second = await db.transaction((tx) => sweepOrphanRows(tx, false));
    expect(second.sessionIds).toHaveLength(5);
    expect((await db.transaction((tx) => sweepOrphanRows(tx, true))).sessionIds).toEqual([]);
  });
});
