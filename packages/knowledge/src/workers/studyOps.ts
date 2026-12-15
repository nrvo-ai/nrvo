// The Study extension ops on Workers (the Postgres module's ../ops/study.ts, without
// knowledge.export): wiki.claims, wiki.communities, wiki.recordGate and wiki.approve, run in the
// space object that holds the wiki. Registered only when the variant turns the extensions on.
// Descriptions, the gate-record rate and the communities computation are shared with Postgres
// (../studyText.ts, ../studyCommunities.ts).

import {
  badRequest,
  conflict,
  defineOp,
  newScopedId,
  notFound,
  snapshot,
  toFtsQuery,
} from '@nrvo/kernel';
import { and, asc, count, eq, gt, inArray, sql } from 'drizzle-orm';
import { sqliteTable, text } from 'drizzle-orm/sqlite-core';
import type { ClaimHit, GateRecord, WikiCommunities } from '../contract/index.ts';
import { communitiesOf } from '../studyCommunities.ts';
import {
  GATE_RECORDS_PER_HOUR,
  WIKI_APPROVE_DESCRIPTION,
  WIKI_CLAIMS_DESCRIPTION,
  WIKI_COMMUNITIES_DESCRIPTION,
  WIKI_RECORD_GATE_DESCRIPTION,
} from '../studyText.ts';
import { hubLineTitle } from '../wikiText.ts';
import { knowledgeWorkerExtensions, knowledgeWorkerHost } from './config.ts';
import {
  wikiApprovals as approvals,
  wikiCitations as citations,
  wikiClaims as claims,
  wikiDocCitations as docCites,
  wikiGateResults as gates,
  wikiLinks as links,
  wikiPages as pages,
} from './schema.ts';
import { isCurrent, skillKindOf, skillReport } from './study.ts';
import {
  hubSnippetSql,
  inLayer,
  layerHome,
  live,
  loadPage,
  ownNames,
  pageHome,
  requireLayer,
} from './wiki.ts';

/** The claims' FTS5 table (claimsFts.sql), for queries only: its migration is custom. */
const claimsFts = sqliteTable('wiki_claims_fts', {
  title: text('title'),
  text: text('text'),
  pageId: text('page_id'),
  anchor: text('anchor'),
});

function skillPage(kind: string): 'skill' | 'agent' {
  const sk = skillKindOf(knowledgeWorkerExtensions(), kind);
  if (!sk) throw badRequest('Only skill and agent pages have gates and approvals.');
  return sk;
}

export function registerStudyOps(): void {
  defineOp({
    name: 'wiki.claims',
    description: WIKI_CLAIMS_DESCRIPTION,
    kind: 'read',
    surfaces: ['web', 'mcp'],
    home: (input) => layerHome({ showId: input.showId }),
    async run(ctx, input): Promise<{ claims: ClaimHit[]; nextOffset: number | null }> {
      const layer = await requireLayer(ctx, { showId: input.showId }, 'read');
      const status = input.status ?? ['consensus', 'contested'];
      // Matches by the FTS5 table (title and claim text as one document), best first.
      let rank: Map<string, number> | null = null;
      if (input.query !== undefined) {
        const match = toFtsQuery(input.query);
        if (!match) return { claims: [], nextOffset: null };
        rank = new Map(
          (
            await ctx.db
              .select({
                pageId: claimsFts.pageId,
                anchor: claimsFts.anchor,
                score: sql<number>`-bm25(wiki_claims_fts)`,
              })
              .from(claimsFts)
              .where(sql`wiki_claims_fts match ${match}`)
          ).map((r) => [`${r.pageId}#${r.anchor}`, r.score]),
        );
      }
      const tags = input.tags?.map((t) => t.toLowerCase());
      const where = and(
        live,
        inLayer(layer),
        inArray(claims.status, status),
        tags
          ? sql`exists (select 1 from json_each(${claims.tags}) where value in (${sql.join(
              tags.map((t) => sql`${t}`),
              sql`, `,
            )}))`
          : undefined,
        input.documentId
          ? sql`exists (select 1 from json_each(${claims.docIds}) where value = ${input.documentId})`
          : undefined,
        input.pageId ? eq(pages.id, input.pageId) : undefined,
      );
      const select = ctx.db
        .select({
          pageId: pages.id,
          title: pages.title,
          kind: pages.kind,
          anchor: claims.anchor,
          text: claims.text,
          status: claims.status,
          applies: claims.applies,
          checked: claims.checked,
          tags: claims.tags,
          docIds: claims.docIds,
          sourceCites: claims.sourceCites,
        })
        .from(claims)
        .innerJoin(pages, eq(pages.id, claims.pageId))
        .where(where)
        .orderBy(asc(pages.title), asc(claims.ord), asc(claims.anchor), asc(pages.id));
      type Row = Awaited<typeof select>[number] & { rank: number | null };
      let rows: Row[];
      if (rank) {
        // A query: every matching claim, ranked here (the FTS hits are the space's own claims).
        const scores = rank;
        rows = (await select)
          .flatMap((r) => {
            const score = scores.get(`${r.pageId}#${r.anchor}`);
            return score === undefined ? [] : [{ ...r, rank: score }];
          })
          .sort((a, b) => b.rank - a.rank)
          .slice(input.offset, input.offset + input.limit + 1);
      } else
        rows = (await select.limit(input.limit + 1).offset(input.offset)).map((r) => ({
          ...r,
          rank: null,
        }));
      const more = rows.length > input.limit;
      return {
        claims: rows.slice(0, input.limit).map(({ sourceCites, ...c }) => ({
          ...c,
          status: c.status as ClaimHit['status'],
          link: `[[${c.title}#${c.anchor}]]`,
          sources: c.docIds.length + sourceCites,
        })),
        nextOffset: more ? input.offset + input.limit : null,
      };
    },
  });

  defineOp({
    name: 'wiki.communities',
    description: WIKI_COMMUNITIES_DESCRIPTION,
    kind: 'read',
    surfaces: ['web', 'mcp'],
    home: (input) => layerHome({ showId: input.showId }),
    async run(ctx, input): Promise<WikiCommunities> {
      const layer = await requireLayer(ctx, { showId: input.showId }, 'read');
      if (input.fingerprint && !input.community)
        throw badRequest('fingerprint goes with community: the id it was listed with.');
      const themeKind = knowledgeWorkerExtensions()?.themeKind;
      const where = and(live, inLayer(layer));
      const rows = await ctx.db
        .select({
          id: pages.id,
          title: pages.title,
          kind: pages.kind,
          hub: hubSnippetSql,
          updatedAt: pages.updatedAt,
          // Only a theme's body (its ## Pages) and the main hub's (its ## Topics) are needed.
          bodyMd: sql<string>`case when ${pages.kind} in (${themeKind ?? 'hub'}, 'hub') then ${pages.bodyMd} else '' end`,
        })
        .from(pages)
        .where(where);
      const [linkRows, docRows, recRows] = await Promise.all([
        ctx.db
          .select({ from: links.fromPageId, target: links.targetNorm })
          .from(links)
          .innerJoin(pages, eq(pages.id, links.fromPageId))
          .where(where),
        ctx.db
          .selectDistinct({ page: docCites.fromPageId, source: docCites.docId })
          .from(docCites)
          .innerJoin(pages, eq(pages.id, docCites.fromPageId))
          .where(where),
        ctx.db
          .selectDistinct({ page: citations.fromPageId, source: citations.sessionId })
          .from(citations)
          .innerJoin(pages, eq(pages.id, citations.fromPageId))
          .where(where),
      ]);
      const host = knowledgeWorkerHost();
      return communitiesOf(
        input,
        {
          themeKind,
          rows: rows.map((r) => ({ ...r, hub: r.hub === null ? null : hubLineTitle(r.hub) })),
          names: await ownNames(ctx.db, layer),
          links: linkRows,
          docCites: docRows,
          recCites: recRows,
        },
        async (docIds) =>
          host.documentStates
            ? host.documentStates(ctx, input.showId, docIds)
            : new Map<string, { title: string | null }>(),
        { badRequest, notFound, conflict },
      );
    },
  });

  defineOp({
    name: 'wiki.recordGate',
    description: WIKI_RECORD_GATE_DESCRIPTION,
    kind: 'write',
    surfaces: ['web', 'mcp'],
    home: (input) => pageHome(input.pageId),
    async run(ctx, input): Promise<GateRecord> {
      const { row: page, layer } = await loadPage(ctx, input.pageId, 'write');
      skillPage(page.kind);
      const [row0] = await ctx.db
        .select({ recent: count() })
        .from(gates)
        .where(
          and(eq(gates.pageId, page.id), gt(gates.createdAt, new Date(Date.now() - 3_600_000))),
        );
      const recent = row0?.recent ?? 0;
      if (recent >= GATE_RECORDS_PER_HOUR)
        throw conflict(
          `This page already has ${recent} gate results in the last hour (at most ${GATE_RECORDS_PER_HOUR}): wait before recording more.`,
        );
      const revision = input.revision ?? page.revision;
      if (revision > page.revision)
        throw badRequest(
          `The page is at revision ${page.revision}; there is no revision ${revision}.`,
        );
      const [row] = await ctx.db
        .insert(gates)
        .values({
          id: newScopedId('wgr', pageHome(page.id)),
          pageId: page.id,
          gate: input.gate,
          result: input.result,
          revision,
          runId: input.runId,
          details: input.details ?? '',
          createdBy: ctx.actor.user.id,
          via: ctx.actor.via,
        })
        .returning();
      await ctx.record({
        entity: 'wiki_gate_result',
        entityId: row!.id,
        kind: 'create',
        summary: `Recorded ${input.gate} ${input.result} for “${page.title}”`,
        showId: page.showId,
        teamId: page.teamId,
        before: null,
        after: snapshot(row),
      });
      const report = await skillReport(ctx.db, page.showId, page, await ownNames(ctx.db, layer));
      return {
        id: row!.id,
        pageId: page.id,
        gate: row!.gate,
        result: row!.result,
        revision,
        runId: row!.runId,
        createdAt: row!.createdAt.toISOString(),
        current: isCurrent(row!, page, report.cited),
      };
    },
  });

  defineOp({
    name: 'wiki.approve',
    description: WIKI_APPROVE_DESCRIPTION,
    kind: 'write',
    surfaces: ['web'],
    home: (input) => pageHome(input.pageId),
    async run(ctx, input) {
      const { row: page } = await loadPage(ctx, input.pageId, 'read');
      if (!page.showId) throw badRequest('Team pages are not exported.');
      await knowledgeWorkerHost().requireSpace(ctx, page.showId, 'manage');
      skillPage(page.kind);
      if (input.revision !== page.revision)
        throw conflict(
          `The page is now at revision ${page.revision}: review that revision and approve it.`,
        );
      // Approving a revision again is allowed (after a cited claim or source changed): a new row.
      const [row] = await ctx.db
        .insert(approvals)
        .values({
          id: newScopedId('wap', pageHome(page.id)),
          pageId: page.id,
          revision: input.revision,
          approvedBy: ctx.actor.user.id,
          note: input.note ?? '',
        })
        .returning();
      await ctx.record({
        entity: 'wiki_approval',
        entityId: row!.id,
        kind: 'create',
        summary: `Approved revision ${input.revision} of “${page.title}”`,
        showId: page.showId,
        teamId: page.teamId,
        before: null,
        after: snapshot(row),
      });
      return {
        pageId: page.id,
        revision: row!.revision,
        approvedAt: row!.createdAt.toISOString(),
      };
    },
  });
}
