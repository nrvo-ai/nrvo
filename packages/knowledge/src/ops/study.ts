// The Study extension ops: agent-side gate results, human approval of skill/agent page revisions,
// and the plugin export. Registered by importing `@nrvo/knowledge/ops/study` — only a
// variant that turns the extensions on does (AutoLogger never imports this file). The variant
// also registers wikiGateResultChangeEntity and wikiApprovalChangeEntity for undo, and runs
// runKnowledgeExport for the export job.

import {
  badRequest,
  type Ctx,
  conflict,
  defineOp,
  forbidden,
  newId,
  notFound,
  snapshot,
  unavailable,
} from '@nrvo/kernel-pg';
import { and, asc, count, eq, gt, inArray, isNull, type SQL, sql } from 'drizzle-orm';
import { knowledgeExtensions, knowledgeHost } from '../config.ts';
import type { ClaimHit, ExportResult, GateRecord, WikiCommunities } from '../contract/index.ts';
import type { ExportJob, ExportPushResult } from '../host.ts';
import {
  wikiApprovals as approvals,
  wikiCitations as citations,
  wikiClaims as claims,
  wikiDocCitations as docCites,
  wikiGateResults as gates,
  wikiLinks as links,
  wikiPages as pages,
} from '../schema.ts';
import { buildExport, gateStates, isCurrent, skillKindOf, skillReport } from '../study.ts';
import { communitiesOf } from '../studyCommunities.ts';
import {
  GATE_RECORDS_PER_HOUR,
  WIKI_APPROVE_DESCRIPTION,
  WIKI_CLAIMS_DESCRIPTION,
  WIKI_COMMUNITIES_DESCRIPTION,
  WIKI_RECORD_GATE_DESCRIPTION,
} from '../studyText.ts';
import { hubLineSql, layerOf, loadPage, requireSpace, wikiNames } from '../wiki.ts';

function skillPage(kind: string): 'skill' | 'agent' {
  const sk = skillKindOf(knowledgeExtensions(), kind);
  if (!sk) throw badRequest('Only skill and agent pages have gates and approvals.');
  return sk;
}

defineOp({
  name: 'wiki.claims',
  description: WIKI_CLAIMS_DESCRIPTION,
  kind: 'read',
  surfaces: ['web', 'mcp'],
  async run(ctx, input): Promise<{ claims: ClaimHit[]; nextOffset: number | null }> {
    await requireSpace(ctx, input.showId, 'read');
    const status = input.status ?? ['consensus', 'contested'];
    const q = input.query ? sql`websearch_to_tsquery('english', ${input.query})` : null;
    const doc = sql`to_tsvector('english', ${pages.title} || ' ' || ${claims.text})`;
    const rank: SQL<number> | SQL<null> = q
      ? sql<number>`ts_rank(${doc}, ${q}, 1)`
      : sql<null>`null`;
    const where = and(
      eq(pages.showId, input.showId),
      isNull(pages.deletedAt),
      inArray(claims.status, status),
      q ? sql`${doc} @@ ${q}` : undefined,
      input.tags
        ? sql`${claims.tags} ?| array[${sql.join(
            input.tags.map((t) => sql`${t.toLowerCase()}`),
            sql`, `,
          )}]::text[]`
        : undefined,
      input.documentId
        ? sql`${claims.docIds} @> ${JSON.stringify([input.documentId])}::jsonb`
        : undefined,
      input.pageId ? eq(pages.id, input.pageId) : undefined,
    );
    const rows = await ctx.db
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
        rank,
      })
      .from(claims)
      .innerJoin(pages, eq(pages.id, claims.pageId))
      .where(where)
      .orderBy(
        ...(q ? [sql`${rank} desc`] : []),
        asc(pages.title),
        asc(claims.ord),
        asc(claims.anchor),
        asc(pages.id),
      )
      .limit(input.limit + 1)
      .offset(input.offset);
    const more = rows.length > input.limit;
    return {
      claims: rows.slice(0, input.limit).map(({ sourceCites, rank: r, ...c }) => ({
        ...c,
        link: `[[${c.title}#${c.anchor}]]`,
        sources: c.docIds.length + sourceCites,
        rank: r === null ? null : Number(r),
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
  async run(ctx, input): Promise<WikiCommunities> {
    const { teamId } = await requireSpace(ctx, input.showId, 'read');
    if (input.fingerprint && !input.community)
      throw badRequest('fingerprint goes with community: the id it was listed with.');
    const live = and(eq(pages.showId, input.showId), isNull(pages.deletedAt));
    const themeKind = knowledgeExtensions()?.themeKind;
    const rows = await ctx.db
      .select({
        id: pages.id,
        title: pages.title,
        kind: pages.kind,
        hub: hubLineSql,
        updatedAt: pages.updatedAt,
        // Only a theme's body (its ## Pages) and the main hub's (its ## Topics) are needed.
        bodyMd: sql<string>`case when ${pages.kind} in (${themeKind ?? 'hub'}, 'hub') then ${pages.bodyMd} else '' end`,
      })
      .from(pages)
      .where(live);
    const ids = rows.map((r) => r.id);
    const [linkRows, docRows, recRows] = ids.length
      ? await Promise.all([
          ctx.db
            .select({ from: links.fromPageId, target: links.targetNorm })
            .from(links)
            .where(inArray(links.fromPageId, ids)),
          ctx.db
            .selectDistinct({ page: docCites.fromPageId, source: docCites.docId })
            .from(docCites)
            .where(inArray(docCites.fromPageId, ids)),
          ctx.db
            .selectDistinct({ page: citations.fromPageId, source: citations.sessionId })
            .from(citations)
            .where(inArray(citations.fromPageId, ids)),
        ])
      : [[], [], []];
    const host = knowledgeHost();
    return communitiesOf(
      input,
      {
        themeKind,
        rows: rows.map((r) => ({ ...r, hub: r.hub || null })),
        names: await wikiNames(ctx.db, { showId: input.showId, teamId }, true),
        links: linkRows,
        docCites: docRows,
        recCites: recRows,
      },
      async (docIds) =>
        host.documentStates
          ? host.documentStates(ctx.db, input.showId, docIds)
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
  async run(ctx, input): Promise<GateRecord> {
    const page = await loadPage(ctx, input.pageId, 'write');
    skillPage(page.kind);
    const [row0] = await ctx.db
      .select({ recent: count() })
      .from(gates)
      .where(and(eq(gates.pageId, page.id), gt(gates.createdAt, sql`now() - interval '1 hour'`)));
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
        id: newId('wgr'),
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
    const layer = await layerOf(ctx.db, page);
    const report = await skillReport(
      ctx.db,
      page.showId,
      page,
      await wikiNames(ctx.db, layer, false, ctx),
    );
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
  async run(ctx, input) {
    const page = await loadPage(ctx, input.pageId, 'read');
    if (!page.showId) throw badRequest('Team pages are not exported.');
    await requireSpace(ctx, page.showId, 'manage');
    skillPage(page.kind);
    if (input.revision !== page.revision)
      throw conflict(
        `The page is now at revision ${page.revision}: review that revision and approve it.`,
      );
    // Approving a revision again is allowed (after a cited claim or source changed): a new row.
    const [row] = await ctx.db
      .insert(approvals)
      .values({
        id: newId('wap'),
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
    return { pageId: page.id, revision: row!.revision, approvedAt: row!.createdAt.toISOString() };
  },
});

defineOp({
  name: 'knowledge.export',
  description:
    "Export a space's approved skill and agent pages as a Claude Code plugin release (web only; needs manage access). Every page approved at its current revision ships, after the app-side checks (traceability to claims, version pinning, least-privilege tools, quote length, cost notes) and with current passing results of the agent-side gates (evals, trigger, security, validation — wiki_recordGate); one failing page blocks the release (ok false, nothing pushed). Pages never approved are listed (ships false) and left out. A page approved earlier but edited since (or failing a gate) blocks the whole release, the safe default; to ship without it on purpose, pass its id in exclude (the report lists what was excluded). dryRun reports the tree and every issue without pushing. Otherwise a job pushes the branch release/<version> and tag v<version> to the space's repository (never the default branch, never a force-push); wait for it with jobs_list. Files: .claude-plugin/plugin.json (with license and author when the space sets them), skills/<name>/SKILL.md (+ EVALS.md, SECURITY.md), agents/<name>.md (+ docs/agents/<name>/EVALS.md, SECURITY.md), SOURCES.md (each cited claim with its documents), README.md (the skills and agents with their descriptions, install steps, how it was built, the license) and LICENSE (the full license text, only when the space sets a license).",
  kind: 'write',
  surfaces: ['web'],
  async run(ctx, input): Promise<ExportResult> {
    const { teamId } = await requireSpace(ctx, input.showId, 'manage');
    const host = knowledgeHost();
    const space = await host.space(ctx, input.showId);
    if (!space) throw notFound('Space');
    const byName = await wikiNames(ctx.db, { showId: input.showId, teamId }, false, ctx);
    const exclude = new Set(input.exclude ?? []);
    const tree = await buildExport(ctx.db, space, input.version, byName, exclude);
    let jobId: string | null = null;
    if (!input.dryRun && tree.ok) {
      if (!host.enqueueExport || !host.pushExport)
        throw unavailable('Export is not set up for this space (no repository configured).');
      jobId = await host.enqueueExport(ctx.db, {
        spaceId: input.showId,
        teamId,
        version: input.version,
        actorId: ctx.actor.user.id,
        files: tree.files,
      });
    }
    return {
      version: input.version,
      dryRun: input.dryRun,
      ok: tree.ok,
      pages: tree.pages,
      excluded: tree.pages.filter((p) => p.excluded).map((p) => p.pageId),
      files: tree.files.map((f) => ({ path: f.path, bytes: Buffer.byteLength(f.content) })),
      jobId,
    };
  },
});

/**
 * The export job (the variant's worker runs it for the job knowledge.export queued): push the
 * tree checked when the op ran. Returns where it went.
 */
export async function runKnowledgeExport(job: ExportJob): Promise<ExportPushResult> {
  const host = knowledgeHost();
  if (!host.pushExport) throw unavailable('Export is not set up (no pushExport).');
  return host.pushExport(job.spaceId, {
    version: job.version,
    files: job.files,
    message: `Release ${job.version}`,
  });
}

/** Undo of gate results and approvals (the variant registers them with registerChangeEntity). */
export const wikiGateResultChangeEntity = { table: gates } as const;
/**
 * Approvals are a person's decision: an agent can neither approve (wiki.approve is web only) nor
 * undo or redo one through the change log.
 */
export const wikiApprovalChangeEntity = {
  table: approvals,
  async beforeRevert(ctx: Ctx) {
    if (ctx.actor.via === 'mcp')
      throw forbidden('Approvals are made and undone by a person in the web app.');
  },
} as const;

/** Gate states of a page, for a variant's approval screen. */
export { GATE_RECORDS_PER_HOUR, gateStates };
