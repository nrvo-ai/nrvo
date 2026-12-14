// Kernel rows that hold AutoLogger scope ids without a foreign key (the kernel never references
// a variant's tables): change-log entries and jobs of sessions and shows. Deleting a session,
// show or team deletes them too, as the foreign-key cascade did before the kernel moved out —
// the knowledge module's wiki rows of those shows and sessions (see onSpacesDeleted), and the
// transcripts module's rows of those sessions (deleteSourceTranscripts) and the media module's
// (deleteSourceMedia, deleteSpaceMedia).

import { changes, jobs } from '@nrvo/kernel-pg';
import { onSourcesDeleted, onSpacesDeleted } from '@nrvo/knowledge';
import { deleteSourceMedia, deleteSpaceMedia } from '@nrvo/media';
import { deleteSourceTranscripts } from '@nrvo/transcripts';
import { inArray, or } from 'drizzle-orm';
import type { DbOrTx } from './client.ts';

/** Ids per statement: well under Postgres's 65535 bind parameters, even for a big team. */
const CHUNK = 1000;

export async function deleteScopeRows(
  db: DbOrTx,
  scope: { sessionIds?: string[]; showIds?: string[] },
): Promise<void> {
  const sessionIds = scope.sessionIds ?? [];
  const showIds = scope.showIds ?? [];
  for (let i = 0; i < Math.max(sessionIds.length, showIds.length); i += CHUNK)
    await deleteScopeChunk(db, sessionIds.slice(i, i + CHUNK), showIds.slice(i, i + CHUNK));
}

async function deleteScopeChunk(db: DbOrTx, sessionIds: string[], showIds: string[]) {
  if (!sessionIds.length && !showIds.length) return;
  const of = (t: typeof changes | typeof jobs) =>
    or(
      sessionIds.length ? inArray(t.sessionId, sessionIds) : undefined,
      showIds.length ? inArray(t.showId, showIds) : undefined,
    );
  await db.delete(changes).where(of(changes));
  await db.delete(jobs).where(of(jobs));
  // Wiki pages of deleted shows go; recaps of deleted sessions stay, unlinked (the knowledge
  // module's cascades, which no longer come from foreign keys).
  await onSpacesDeleted(db, showIds);
  await onSourcesDeleted(db, sessionIds);
  // The transcripts module's rows of deleted sessions (runs, edits, read model, legacy
  // segments), likewise.
  await deleteSourceTranscripts(db, sessionIds);
  // The media module's rows: recordings (their transcript rows go through the media host's
  // recordingsDeleted) and YouTube comments of deleted sessions, compilations of deleted shows.
  await deleteSourceMedia(db, sessionIds);
  await deleteSpaceMedia(db, showIds);
}
