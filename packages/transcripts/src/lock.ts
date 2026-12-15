// One writer at a time per session transcript: every op or job that stores edits, switches runs
// or rebuilds the read model takes this lock first (until its transaction ends).

import { type DbOrTx, notFound } from '@nrvo/kernel-pg';
import { sql } from 'drizzle-orm';
import { transcriptsHost } from './config.ts';

export async function lockTranscript(db: DbOrTx, sessionId: string): Promise<void> {
  await db.execute(sql`select pg_advisory_xact_lock(hashtext(${`transcript:${sessionId}`}))`);
}

/**
 * lockTranscript for a write op, then check the source still exists: a delete that committed
 * while the op waited for the lock answers not_found instead of leaving rows behind (#452).
 */
export async function lockLiveTranscript(db: DbOrTx, sessionId: string): Promise<void> {
  await lockTranscript(db, sessionId);
  if (!(await transcriptsHost().source(db, sessionId))) throw notFound('Session');
}
