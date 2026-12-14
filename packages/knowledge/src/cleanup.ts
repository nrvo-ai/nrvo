// What the variant calls when it deletes spaces or sources, in the same transaction: the
// cascades the module's tables no longer get from foreign keys (they point down only).

import type { DbOrTx } from '@nrvo/kernel-pg';
import { inArray } from 'drizzle-orm';
import { wikiPages } from './schema.ts';

/**
 * Spaces (AutoLogger: shows) were deleted: delete their wiki pages, live and soft-deleted, with
 * their revisions, links and citations (those cascade inside the module).
 */
export async function onSpacesDeleted(db: DbOrTx, spaceIds: string[]): Promise<void> {
  if (spaceIds.length) await db.delete(wikiPages).where(inArray(wikiPages.showId, spaceIds));
}

/** Sources (AutoLogger: sessions) were deleted: recaps about them keep their page, unlinked. */
export async function onSourcesDeleted(db: DbOrTx, sourceIds: string[]): Promise<void> {
  if (sourceIds.length)
    await db
      .update(wikiPages)
      .set({ sessionId: null })
      .where(inArray(wikiPages.sessionId, sourceIds));
}
