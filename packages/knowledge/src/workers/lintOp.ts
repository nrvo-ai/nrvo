// wiki.lint on Workers: the Postgres op (../ops/wiki.ts), same lists, counts, narrowing and study
// part, run in the object that holds the wiki. What the lint needs of the team comes from one
// TeamView its `prepare` fetched: the names its links ask for (team pages, then a name one space
// of the team uses) and, for a space, which of its own names pages outside it link (orphans).

import { badRequest, type Ctx, defineOp } from '@nrvo/kernel';
import { and, asc, eq, gte, isNotNull, sql } from 'drizzle-orm';
import {
  normTitle,
  proseSeconds,
  strayLinkBrackets,
  taggableName,
  tagWarnings,
  type WikiCitation,
  type WikiKind,
  type WikiLint,
  wideCitations,
} from '../contract/index.ts';
import { lintListKeys, narrowLint } from '../lintNarrow.ts';
import { STUDY_LINT_NOTE } from '../studyText.ts';
import { citationProblem } from '../wikiText.ts';
import { knowledgeWorkerExtensions, knowledgeWorkerHost, opDescription } from './config.ts';
import { lintToolWords, pageLayoutIssues, sourceEnds, unheardLinks } from './review.ts';
import { wikiCitations as citations, wikiLinks as links, wikiPages as pages } from './schema.ts';
import { studyLint } from './study.ts';
import type { TeamView } from './view.ts';
import {
  inLayer,
  type Layer,
  layerHome,
  live,
  ownNames,
  type PageRow,
  prepareTeamView,
  requireLayer,
  teamPagesLinkedFromSpaces,
  teamSide,
  wikiNames,
} from './wiki.ts';

/** A page's kind, typed as the contract's (the SQLite column is plain text). */
const kindSql = sql<WikiKind>`${pages.kind}`;

/** The citations of a layer's live pages, and those wiki.lint flags (badCitations). */
async function lintCitations(
  ctx: Ctx,
  layer: Layer,
): Promise<{ count: number; bad: WikiLint['badCitations'] }> {
  const cited: { id: string; title: string; kind: WikiKind; cites: WikiCitation[] }[] = [];
  for (const c of await ctx.db
    .select({
      id: pages.id,
      title: pages.title,
      kind: kindSql,
      sessionId: citations.sessionId,
      startSec: citations.startSec,
      endSec: citations.endSec,
      label: citations.label,
    })
    .from(citations)
    .innerJoin(pages, eq(pages.id, citations.fromPageId))
    .where(and(live, inLayer(layer)))
    .orderBy(asc(pages.kind), asc(pages.title), asc(pages.id), asc(citations.ord))) {
    const { id, title, kind, endSec, ...rest } = c;
    let page = cited[cited.length - 1];
    if (page?.id !== id) {
      page = { id, title, kind, cites: [] };
      cited.push(page);
    }
    page.cites.push({ ...rest, ...(endSec != null ? { endSec } : {}) });
  }
  const ids = [...new Set(cited.flatMap((r) => r.cites.map((c) => c.sessionId)))];
  const audioEnd = await sourceEnds(ctx, layer, ids);
  let count = 0;
  const bad: WikiLint['badCitations'] = [];
  for (const r of cited) {
    const problems: WikiLint['badCitations'][number]['citations'] = [];
    for (const c of r.cites) {
      count++;
      const problem = citationProblem(c, audioEnd.get(c.sessionId));
      if (problem) problems.push({ ...c, problem });
    }
    if (problems.length)
      bad.push({ pageId: r.id, title: r.title, kind: r.kind, citations: problems });
  }
  return { count, bad };
}

export function registerLintOp(): void {
  defineOp({
    name: 'wiki.lint',
    description: opDescription('wiki.lint') + (knowledgeWorkerExtensions() ? STUDY_LINT_NOTE : ''),
    kind: 'read',
    surfaces: ['web', 'mcp'],
    home: (input) => layerHome(input),
    async prepare(actor, input): Promise<TeamView> {
      const c = knowledgeWorkerHost().objectCtx(actor);
      const layer = await requireLayer(c, input, 'read');
      // Every name the layer's links ask for, and (a space) its own names, for the orphans.
      const targets = await c.db
        .selectDistinct({ norm: links.targetNorm })
        .from(links)
        .innerJoin(pages, eq(pages.id, links.fromPageId))
        .where(and(live, inLayer(layer)));
      return prepareTeamView(c, layer, {
        names: targets.map((t) => t.norm),
        ...(layer.showId ? { linkedNames: [...(await ownNames(c.db, layer)).keys()] } : {}),
      });
    },
    async run(ctx, input, view): Promise<WikiLint> {
      const { showId, teamId, countsOnly, only, pageIds, updatedSince } = input;
      const layer = await requireLayer(ctx, { showId, teamId }, 'read');
      const ext = knowledgeWorkerExtensions();
      if (only) {
        const known = lintListKeys(ext);
        const unknown = only.filter((k) => !known.includes(k));
        if (unknown.length)
          throw badRequest(
            `only: unknown key${unknown.length > 1 ? 's' : ''} ${unknown.map((k) => `"${k}"`).join(', ')}; the lists are ${known.join(', ')}`,
          );
      }
      const rows = await ctx.db
        .select({ id: pages.id, title: pages.title, kind: kindSql })
        .from(pages)
        .where(and(live, inLayer(layer)))
        .orderBy(asc(pages.kind), asc(pages.title));
      const own = await ownNames(ctx.db, layer);
      const byName = await wikiNames(ctx.db, layer, teamSide(view));
      // The link index of the layer's live pages, in each body's order (no bodies are parsed).
      const targetsOf = new Map<string, { target: string; norm: string }[]>();
      for (const l of await ctx.db
        .select({ from: links.fromPageId, target: links.target, norm: links.targetNorm })
        .from(links)
        .innerJoin(pages, eq(pages.id, links.fromPageId))
        .where(and(live, inLayer(layer)))
        .orderBy(asc(links.fromPageId), asc(links.ord))) {
        const list = targetsOf.get(l.from) ?? [];
        list.push(l);
        targetsOf.set(l.from, list);
      }
      const linked = new Set<string>();
      // A theme page (Study) lists every page of its community: those links don't make a page
      // reachable, and nothing links a theme, so themes are never orphans.
      const themeKind = ext?.themeKind;
      const unresolved: WikiLint['unresolved'] = [];
      let linkCount = 0;
      let unresolvedLinks = 0;
      for (const r of rows) {
        const missing: string[] = [];
        for (const t of targetsOf.get(r.id) ?? []) {
          linkCount++;
          const target = byName.get(t.norm);
          if (!target) missing.push(t.target);
          else if (target !== r.id && r.kind !== themeKind) linked.add(target);
        }
        if (missing.length) {
          unresolvedLinks += missing.length;
          unresolved.push({ pageId: r.id, title: r.title, kind: r.kind, targets: missing });
        }
      }
      // A space page is also linked from team pages and other spaces' pages that reach it (the
      // team object answered which of its names); a team page from the spaces' pages that reach
      // it (here, from the team index).
      if (layer.showId) for (const n of view?.linkedNames ?? []) linked.add(own.get(n)!);
      else for (const id of await teamPagesLinkedFromSpaces(ctx.db, layer.teamId)) linked.add(id);
      const orphans = rows
        .filter(
          (r) =>
            r.kind !== 'session' &&
            r.kind !== 'question' &&
            r.kind !== 'hub' &&
            r.kind !== themeKind &&
            !linked.has(r.id),
        )
        .map((r) => ({ pageId: r.id, title: r.title, kind: r.kind }));
      const cites = await lintCitations(ctx, layer);
      // Bodies are parsed only for what the link and citation indexes can't show.
      const strayBrackets: WikiLint['strayBrackets'] = [];
      const rawSeconds: WikiLint['proseSeconds'] = [];
      const wide: WikiLint['wideCitations'] = [];
      const tool: WikiLint['toolWords'] = [];
      const tagged: WikiLint['tagWarnings'] = [];
      const untaggable: WikiLint['untaggableNames'] = [];
      const layouts: WikiLint['layout'] = [];
      const holders = new Map<string, WikiLint['nameClashes'][number]['pages']>();
      const bodies: Pick<PageRow, 'id' | 'title' | 'kind' | 'bodyMd' | 'sessionId'>[] = [];
      for (const p of await ctx.db
        .select({
          id: pages.id,
          title: pages.title,
          kind: kindSql,
          aliases: pages.aliases,
          bodyMd: pages.bodyMd,
          sessionId: pages.sessionId,
        })
        .from(pages)
        .where(and(live, inLayer(layer)))
        .orderBy(asc(pages.kind), asc(pages.title))) {
        const excerpts = strayLinkBrackets(p.bodyMd);
        if (excerpts.length)
          strayBrackets.push({ pageId: p.id, title: p.title, kind: p.kind, excerpts });
        const seconds = proseSeconds(p.bodyMd);
        if (seconds.length)
          rawSeconds.push({ pageId: p.id, title: p.title, kind: p.kind, excerpts: seconds });
        const spans = wideCitations(p.bodyMd, p.sessionId);
        if (spans.length)
          wide.push({ pageId: p.id, title: p.title, kind: p.kind, excerpts: spans });
        const words = lintToolWords(p.bodyMd);
        if (words.length)
          tool.push({ pageId: p.id, title: p.title, kind: p.kind, excerpts: words });
        const blocks = tagWarnings(p.bodyMd, p.sessionId);
        if (blocks.length) tagged.push({ pageId: p.id, title: p.title, kind: p.kind, blocks });
        const issues = pageLayoutIssues(p.bodyMd, p.kind, p.sessionId);
        if (issues.length) layouts.push({ pageId: p.id, title: p.title, kind: p.kind, issues });
        for (const [n, as] of [
          [p.title, 'title'] as const,
          ...p.aliases.map((a) => [a, 'alias'] as const),
        ]) {
          const list = holders.get(normTitle(n)) ?? [];
          if (!list.some((h) => h.pageId === p.id))
            list.push({ pageId: p.id, title: p.title, kind: p.kind, as });
          holders.set(normTitle(n), list);
        }
        const short = [p.title, ...p.aliases].filter((n) => !taggableName(n));
        if (short.length)
          untaggable.push({ pageId: p.id, title: p.title, kind: p.kind, names: short });
        bodies.push(p);
      }
      const nameClashes: WikiLint['nameClashes'] = [...holders]
        .filter(([, list]) => list.length > 1)
        .map(([name, list]) => ({ name, resolvesTo: own.get(name)!, pages: list }));
      const unheard = await unheardLinks(ctx, layer, bodies, byName);
      // Pages naming a source that no longer exists (or, without the host's sources, any).
      const host = knowledgeWorkerHost();
      const existing = new Set(
        host.sourceRefs ? (await host.sourceRefs(ctx, layer.teamId)).keys() : [],
      );
      const goneSessions = (
        await ctx.db
          .select({
            id: pages.id,
            title: pages.title,
            kind: kindSql,
            sessionId: pages.sessionId,
          })
          .from(pages)
          .where(and(live, inLayer(layer), isNotNull(pages.sessionId)))
      )
        .filter((p) => !existing.has(p.sessionId!))
        .map((p) => ({ pageId: p.id, title: p.title, kind: p.kind, sessionId: p.sessionId! }));
      const result: WikiLint = {
        goneSessions,
        unresolved,
        orphans,
        badCitations: cites.bad,
        strayBrackets,
        proseSeconds: rawSeconds,
        wideCitations: wide,
        toolWords: tool,
        tagWarnings: tagged,
        untaggableNames: untaggable,
        nameClashes,
        layout: layouts,
        unheardLinks: unheard.list,
        counts: {
          pages: rows.length,
          links: linkCount,
          unresolvedLinks,
          orphans: orphans.length,
          citations: cites.count,
          badCitations: cites.bad.reduce((n, p) => n + p.citations.length, 0),
          strayBrackets: strayBrackets.reduce((n, p) => n + p.excerpts.length, 0),
          proseSeconds: rawSeconds.reduce((n, p) => n + p.excerpts.length, 0),
          wideCitations: wide.reduce((n, p) => n + p.excerpts.length, 0),
          toolWords: tool.reduce((n, p) => n + p.excerpts.length, 0),
          tagWarnings: tagged.reduce((n, p) => n + p.blocks.length, 0),
          untaggableNames: untaggable.reduce((n, p) => n + p.names.length, 0),
          nameClashes: nameClashes.length,
          unheardLinks: unheard.total,
          goneSessions: goneSessions.length,
          layout: layouts.reduce((n, p) => n + p.issues.length, 0),
        },
      };
      // Study extensions (off for AutoLogger: the result keeps its exact shape).
      if (ext) result.study = await studyLint(ctx.db, layer.showId, bodies, byName);
      // Narrowing: item lists only (counts stay those of the whole wiki).
      let keepPage: ((id: string) => boolean) | null = null;
      if (pageIds || updatedSince) {
        const wanted = new Set(pageIds ?? []);
        const fresh = updatedSince
          ? new Set(
              (
                await ctx.db
                  .select({ id: pages.id })
                  .from(pages)
                  .where(and(live, inLayer(layer), gte(pages.updatedAt, new Date(updatedSince))))
              ).map((r) => r.id),
            )
          : null;
        keepPage = (id) => (!pageIds || wanted.has(id)) && (!fresh || fresh.has(id));
      }
      if (countsOnly || only || keepPage)
        narrowLint(result, {
          countsOnly: countsOnly === true,
          only: only ? new Set(only) : null,
          keepPage,
          titles: new Map(bodies.map((b) => [b.title, b.id])),
        });
      return result;
    },
  });
}
