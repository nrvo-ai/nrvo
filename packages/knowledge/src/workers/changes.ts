// The module's change-log entities on Workers, for the app to register:
// `for (const [name, def] of Object.entries(knowledgeChangeEntities)) registerChangeEntity(name, def)`.
// A wiki page is soft-deleted; an undo re-indexes its links and citations and, for a space page,
// brings the team index in step (through the outbox, like every space write). Gate results and
// approvals (Study) are plain rows; an agent may not undo an approval.

import { type ChangeEntityDef, type Ctx, changes, conflict, forbidden } from '@nrvo/kernel';
import { and, eq, isNull } from 'drizzle-orm';
import { knowledgeWorkerHost } from './config.ts';
import { moveChangeEntities } from './move.ts';
import { wikiApprovals, wikiGateResults, wikiPages } from './schema.ts';
import { pageMessage } from './view.ts';
import { indexWikiLinks } from './wiki.ts';

/** Send the team index the current state of space page `pageId` (a no-op for a team page). */
export async function syncToTeam(
  ctx: Ctx,
  page: { id: string; showId: string | null },
): Promise<void> {
  if (!page.showId) return;
  await knowledgeWorkerHost().sendToTeam(ctx, await pageMessage(ctx.db, page.showId, page.id));
}

const wikiPage: ChangeEntityDef = {
  table: wikiPages,
  softDelete: true,
  // A page moved to another wiki (wiki_move, not undone) lives on there under a new id: its
  // earlier entries here would bring back a second copy.
  async beforeRevert(ctx, c) {
    const [moved] = await ctx.db
      .select({ id: changes.id })
      .from(changes)
      .where(
        and(
          eq(changes.entity, 'wiki_move' as never),
          eq(changes.entityId, c.entityId),
          eq(changes.kind, 'delete'),
          isNull(changes.revertedAt),
        ),
      )
      .limit(1);
    if (moved)
      throw conflict(
        'This page was moved to another wiki since; undo the move first (it is in this change log).',
      );
  },
  reindex: (db, row) =>
    indexWikiLinks(db, row.id as string, row.bodyMd as string, row.sessionId as string | null),
  afterRevert: async (ctx, c) => {
    if (c.showId) await syncToTeam(ctx, { id: c.entityId, showId: c.showId });
  },
};

/**
 * Gate results and approvals (Study's extensions) are plain rows. Approvals are a person's
 * decision: an agent can neither approve (wiki.approve is web only) nor undo or redo one.
 */
const wikiGateResult: ChangeEntityDef = { table: wikiGateResults };
const wikiApproval: ChangeEntityDef = {
  table: wikiApprovals,
  async beforeRevert(ctx: Ctx) {
    if (ctx.actor.via === 'mcp')
      throw forbidden('Approvals are made and undone by a person in the web app.');
  },
};

export const knowledgeChangeEntities: Partial<
  Record<
    'wiki_page' | 'wiki_gate_result' | 'wiki_approval' | 'wiki_move' | 'wiki_move_in',
    ChangeEntityDef
  >
> = {
  wiki_page: wikiPage,
  wiki_gate_result: wikiGateResult,
  wiki_approval: wikiApproval,
  ...moveChangeEntities,
};
