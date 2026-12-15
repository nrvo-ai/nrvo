// The module's internal ops on Workers (system only, never on the web or MCP): what crosses
// between a team's objects for the wiki. wiki.applyIndex and wiki.teamView run in the team
// object (a space object's outbox and `prepare` reach them through the app's team object);
// graph.resend runs in a space object and re-sends its whole wiki to the team index.

import { defineOp } from '@nrvo/kernel';
import { and, asc, eq, gt, isNull } from 'drizzle-orm';
import { knowledgeWorkerConfig, knowledgeWorkerHost } from './config.ts';
import { wikiPages as pages } from './schema.ts';
import {
  applyIndexMessage,
  type IndexedPage,
  type IndexMessage,
  indexedPageOf,
  type TeamViewQuery,
} from './view.ts';
import { teamViewHere } from './wiki.ts';

/** graph.resend sends pages in messages of at most this many pages… */
const RESEND_PAGES = 200;
/** …and about this many characters of JSON (an outbox payload is one SQLite value: 2 MB at most). */
const RESEND_CHARS = 500_000;

export function registerInternalOps(): void {
  const { scopes } = knowledgeWorkerConfig();

  defineOp({
    name: 'wiki.applyIndex',
    description: "Apply a space's index message in its team object (a space object's outbox).",
    kind: 'write',
    surfaces: ['internal'],
    home: ({ teamId }) => ({ kind: scopes.team, id: teamId }),
    async run(ctx, { message }) {
      await applyIndexMessage(ctx.db, message as unknown as IndexMessage);
      return { applied: true as const };
    },
  });

  defineOp({
    name: 'wiki.teamView',
    description: 'What a space op needs of its team (a space op’s `prepare`).',
    kind: 'read',
    surfaces: ['internal'],
    home: ({ teamId }) => ({ kind: scopes.team, id: teamId }),
    async run(ctx, { teamId, query }) {
      return teamViewHere(ctx.db, teamId, query as unknown as TeamViewQuery);
    },
  });

  defineOp({
    name: 'graph.resend',
    description:
      "Re-send a space's whole wiki to its team's index, then drop the index's pages the space no longer has. Returns { pages }.",
    kind: 'write',
    surfaces: ['internal'],
    home: ({ spaceId }) => ({ kind: scopes.space, id: spaceId }),
    async run(ctx, { spaceId }) {
      const host = knowledgeWorkerHost();
      const ids: string[] = [];
      let batch: IndexedPage[] = [];
      let chars = 0;
      const flush = async () => {
        if (batch.length)
          await host.sendToTeam(ctx, { kind: 'wiki.resync', spaceId, pages: batch });
        batch = [];
        chars = 0;
      };
      let after = '';
      for (;;) {
        const rows = await ctx.db
          .select({ id: pages.id })
          .from(pages)
          .where(and(eq(pages.showId, spaceId), isNull(pages.deletedAt), gt(pages.id, after)))
          .orderBy(asc(pages.id))
          .limit(RESEND_PAGES);
        for (const r of rows) {
          const page = await indexedPageOf(ctx.db, r.id);
          if (!page) continue;
          ids.push(page.id);
          const size = JSON.stringify(page).length;
          if (batch.length >= RESEND_PAGES || (batch.length && chars + size > RESEND_CHARS))
            await flush();
          batch.push(page);
          chars += size;
        }
        if (rows.length < RESEND_PAGES) break;
        after = rows[rows.length - 1]!.id;
      }
      await flush();
      await host.sendToTeam(ctx, { kind: 'wiki.resyncDone', spaceId, pageIds: ids });
      return { pages: ids.length };
    },
  });
}
