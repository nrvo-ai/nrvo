// The Study extension ops: agent-side gate results, human approval of skill/agent page revisions,
// and the plugin export. Registered by importing `@nrvo/knowledge/ops/study` — only a
// variant that turns the extensions on does (AutoLogger never imports this file). The variant
// also registers wikiGateResultChangeEntity and wikiApprovalChangeEntity for undo, and runs
// runKnowledgeExport for the export job.

import { createHash } from 'node:crypto';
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
import { detectCommunities } from '../communities.ts';
import { knowledgeExtensions, knowledgeHost } from '../config.ts';
import {
  type ClaimHit,
  type ExportResult,
  type GateRecord,
  normTitle,
  sectionLines,
  themePageTargets,
  themeParentTitle,
  type WikiCommunities,
  type WikiCommunity,
  wikiLinkTargets,
} from '../contract/index.ts';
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
import {
  buildExport,
  gateStates,
  isCurrent,
  linkNorm,
  skillKindOf,
  skillReport,
} from '../study.ts';
import { hubLineSql, layerOf, loadPage, requireSpace, wikiNames } from '../wiki.ts';

/** Gate results a page takes per hour (wiki.recordGate refuses more with conflict). */
export const GATE_RECORDS_PER_HOUR = 30;

function skillPage(kind: string): 'skill' | 'agent' {
  const sk = skillKindOf(knowledgeExtensions(), kind);
  if (!sk) throw badRequest('Only skill and agent pages have gates and approvals.');
  return sk;
}

defineOp({
  name: 'wiki.claims',
  description:
    'Search the claims of a space wiki (spaceId = the space id; showId also works) one claim at a time, instead of reading whole practice, pattern and risk pages: query (optional; English stemming, web search syntax — words ANDed, "quoted phrases", -excluded, or) matches the claim text and its page title, best first; without it claims are listed by page title, then in page order. status (default ["consensus", "contested"]; add "superseded" to see replaced advice), tags (claims carrying any of them, e.g. ["cost"]), documentId (claims citing that document, from documents_list) and pageId narrow it. Each hit: pageId, title, kind, anchor (claim-N), link ([[Title#claim-N]], ready to cite in a skill line or another page), text (the claim without its fields and citations), status, applies, checked, tags, docIds (documents it cites), sources (distinct documents plus recording citations) and rank (null without query). Paged: limit (default 20, max 100), offset; nextOffset null when there are no more. Read a claim\'s full line, citations included, with wiki_get { pageId, claims: [anchor] }. Read-only.',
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

/** A main hub holding this share of a community's pages covers it. */
const COVERED_SHARE = 0.5;
/** A source cited by more pages than this adds no co-citation edges (it ties everything). */
const COCITE_MAX_PAGES = 100;
/** The resolution a community's own pages are split at for sub-themes (within). */
const SUB_RESOLUTION = 1;

/** A theme matches a community when they share at least this share of their pages (Jaccard). */
const THEME_MATCH = 0.5;

/**
 * Each community's theme: the theme page whose ## Pages overlap it most (Jaccard, counting pages
 * the theme lists that are gone), at least THEME_MATCH, each theme matched once, best pairs first.
 */
function matchThemes(
  communities: readonly { members: string[] }[],
  themes: readonly { members: Map<string, string>; gone: string[] }[],
): Map<number, { theme: number; overlap: number }> {
  const pairs: { c: number; theme: number; overlap: number }[] = [];
  communities.forEach((c, ci) => {
    const inC = new Set(c.members);
    themes.forEach((t, ti) => {
      let both = 0;
      for (const id of t.members.keys()) if (inC.has(id)) both++;
      const overlap = both / (inC.size + t.members.size + t.gone.length - both);
      if (both && overlap >= THEME_MATCH) pairs.push({ c: ci, theme: ti, overlap });
    });
  });
  pairs.sort((x, y) => y.overlap - x.overlap || x.c - y.c || x.theme - y.theme);
  const out = new Map<number, { theme: number; overlap: number }>();
  const used = new Set<number>();
  for (const p of pairs)
    if (!out.has(p.c) && !used.has(p.theme)) {
      out.set(p.c, { theme: p.theme, overlap: p.overlap });
      used.add(p.theme);
    }
  return out;
}

/** A community's fingerprint: a short hash of its sorted page ids. */
const fingerprintOf = (members: string[]) =>
  createHash('sha256')
    .update([...members].sort().join('\n'))
    .digest('hex')
    .slice(0, 12);

defineOp({
  name: 'wiki.communities',
  description:
    "Find the communities of a space wiki (spaceId = the space id; showId also works): groups of pages more tied to each other than to the rest, by [[links]] (a [[Page#claim-N]] link counts for the page) and by citing the same document or recording (a source cited by n pages ties each pair with weight 1/(n-1)). Computed live (Louvain, each community then split into its connected parts); the main hub page and topic hub pages (pages its ## Topics links to, and pages named on a **Hub:** line that carry none themselves) are left out, and **Hub:** lines are not edges, so communities follow how the content itself groups, whatever the topic map says. Use it to answer or plan questions about the whole space (one community at a time), and to find themes the topic map misses: uncovered: true keeps only communities no single hub covers (their main hub holds under half their pages) — candidates for a new hub, which a person approves; propose them, never create hub pages for them. resolution (default 1; higher gives smaller communities). minSize (default 3) leaves out smaller ones (counted in small). Each community: id (c1, c2… largest first, numbered before the uncovered filter and paging, so the same id names the same community in calls with the same resolution while the wiki is unchanged), fingerprint (a short hash of its page ids: pass it back with community, and a community that changed since answers conflict — list the communities again), size, pages (most connected first, pagesPerCommunity at a time, default 10: pageId, title, kind, hub, weight; nextPageOffset is where the rest starts, null when all are listed), hubs (the topic hubs its pages name, with page counts), mainHub with its share, covered, hubless (pages with no **Hub:** line), documents (up to 5 most cited documents, with titles; recordings not counted) and theme. Theme pages (kind theme) summarise one community each and list its pages under ## Pages; they are not graph nodes. A community's theme is the theme page whose ## Pages overlap it most (at least half): pageId, title, overlap, and what changed since the theme was saved — added (pages the community gained), removed (pages the theme lists that left it or are gone), edited (pages in both saved after the theme, any save) — and stale when any is above 0; null when no theme matches. Themes belong to the resolution they were written with: match with the same resolution (default 1) and minSize. With community, theme also lists addedPages, removedPages (titles) and editedPages. A fresh theme (stale false) summarises its community: read it (wiki_get) before reading the pages. needsTheme: true keeps only communities with no theme or a stale one. within (a top-level id such as c3) lists that community's sub-communities instead: its own pages split again (at resolution 1, whatever resolution gave the top level), ids c3.1, c3.2…, with the same fields, filters and paging (pages, edges and isolated still count the whole wiki; small and modularity are the split's); read one with community c3.2 and its fingerprint (same resolution as the top level). Sub-themes are theme pages with a line **Parent:** [[<the community's theme title>]]: within matches them to the sub-communities; at the top level they are not matched, each community counts its own in subThemes, and one whose parent is no top-level theme is in orphanThemes. orphanThemes: theme pages matching no community at this resolution and minSize (with the ones a theme was written with, its community is gone: the research-wiki skill deletes those; otherwise report them). To read every page of a big community: community (its id) and fingerprint with pageOffset, paging by nextPageOffset (with community, offset above 0 returns no communities). A source cited by more than 100 pages adds no edges. Also pages, edges, isolated (pages with no tie, never in a community), small, modularity (0.3 and above: a clear structure; near 0: none) and total. Paged: limit (default 20, max 50), offset; nextOffset null when there are no more. Choose communities with a small pagesPerCommunity first: a big space has many. Read-only.",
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
        // Only a theme's body is needed: its ## Pages.
        bodyMd: themeKind
          ? sql<string>`case when ${pages.kind} = ${themeKind} then ${pages.bodyMd} else '' end`
          : sql<string>`''`,
      })
      .from(pages)
      .where(live);
    const mainHubs = await ctx.db
      .select({ bodyMd: pages.bodyMd })
      .from(pages)
      .where(and(live, eq(pages.kind, 'hub')));
    const names = await wikiNames(ctx.db, { showId: input.showId, teamId }, true);
    const hubTitle = new Map(rows.map((r) => [r.id, r.hub || null] as const));
    // Topic hubs, with the main hub not graph nodes: the pages the main hub lists under
    // `## Topics` (the topic map, even before any page is filed under them), and pages some page
    // names on its hub line that name none themselves (a page under a hub is content, even when
    // another page names it by mistake).
    const hubIds = new Set<string>();
    for (const { bodyMd } of mainHubs)
      for (const t of wikiLinkTargets(sectionLines(bodyMd, 'Topics').join('\n'))) {
        const id = names.get(linkNorm(t));
        if (id) hubIds.add(id);
      }
    for (const t of hubTitle.values()) {
      const id = t ? names.get(normTitle(t)) : undefined;
      if (id && !hubTitle.get(id)) hubIds.add(id);
    }
    // Theme pages summarise communities: not graph nodes either (their ## Pages would tie
    // everything they cover).
    const nodes = rows.filter((r) => r.kind !== 'hub' && r.kind !== themeKind && !hubIds.has(r.id));
    const byId = new Map(nodes.map((r) => [r.id, r]));
    const ids = [...byId.keys()];
    const themes = rows
      .filter((r) => r.kind === themeKind)
      .map((t) => {
        const members = new Map<string, string>();
        const gone: string[] = [];
        for (const target of themePageTargets(t.bodyMd)) {
          const id = names.get(normTitle(target));
          if (id && byId.has(id)) members.set(id, target);
          else gone.push(target);
        }
        const parent = themeParentTitle(t.bodyMd);
        return {
          id: t.id,
          title: t.title,
          updatedAt: t.updatedAt,
          members,
          gone,
          // A sub-theme names its parent theme: undefined for a top-level theme, null when the
          // parent line names no page.
          parentId: parent === null ? undefined : (names.get(normTitle(parent)) ?? null),
        };
      });

    const weights = new Map<string, number>();
    const tie = (a: string, b: string, w: number) => {
      if (a === b || !byId.has(a) || !byId.has(b)) return;
      const k = a < b ? `${a}\n${b}` : `${b}\n${a}`;
      weights.set(k, (weights.get(k) ?? 0) + w);
    };
    const docsOf = new Map<string, string[]>();
    if (ids.length) {
      const linkRows = await ctx.db
        .select({ from: links.fromPageId, target: links.targetNorm })
        .from(links)
        .where(inArray(links.fromPageId, ids));
      for (const l of linkRows) {
        const to = names.get(l.target);
        if (to) tie(l.from, to, 1);
      }
      const [docRows, recRows] = await Promise.all([
        ctx.db
          .selectDistinct({ page: docCites.fromPageId, source: docCites.docId })
          .from(docCites)
          .where(inArray(docCites.fromPageId, ids)),
        ctx.db
          .selectDistinct({ page: citations.fromPageId, source: citations.sessionId })
          .from(citations)
          .where(inArray(citations.fromPageId, ids)),
      ]);
      const citers = new Map<string, string[]>();
      for (const r of [...docRows.map((d) => ({ ...d, source: `doc:${d.source}` })), ...recRows]) {
        const list = citers.get(r.source);
        if (list) list.push(r.page);
        else citers.set(r.source, [r.page]);
      }
      for (const list of citers.values())
        if (list.length > 1 && list.length <= COCITE_MAX_PAGES)
          for (const [i, a] of list.entries())
            for (const b of list.slice(i + 1)) tie(a, b, 1 / (list.length - 1));
      for (const d of docRows) {
        const list = docsOf.get(d.page);
        if (list) list.push(d.source);
        else docsOf.set(d.page, [d.source]);
      }
    }

    const edges = [...weights].map(([k, w]) => {
      const [a, b] = k.split('\n') as [string, string];
      return { a, b, w };
    });
    const connected = new Set<string>();
    for (const e of edges) connected.add(e.a).add(e.b);
    const { communities, modularity } = detectCommunities([...connected], edges, input.resolution);
    // Each page's tie to the rest of its own community, in one pass over the edges.
    const memberOf = new Map<string, number>();
    communities.forEach((c, i) => {
      for (const id of c) memberOf.set(id, i);
    });
    const inside = new Map<string, number>();
    for (const e of edges)
      if (memberOf.get(e.a) === memberOf.get(e.b)) {
        inside.set(e.a, (inside.get(e.a) ?? 0) + e.w);
        inside.set(e.b, (inside.get(e.b) ?? 0) + e.w);
      }

    const hubRef = (title: string) => ({ title, pageId: names.get(normTitle(title)) ?? null });
    /** Hub counts of a community: what `covered` and the filters need, for every community. */
    const hubsOf = (members: string[]) => {
      const count = new Map<string, { title: string; pages: number }>();
      let hubless = 0;
      for (const id of members) {
        const t = hubTitle.get(id);
        if (!t) {
          hubless++;
          continue;
        }
        const k = names.get(normTitle(t)) ?? normTitle(t);
        const cur = count.get(k);
        count.set(k, { title: cur?.title ?? t, pages: (cur?.pages ?? 0) + 1 });
      }
      const hubs = [...count.values()]
        .sort((x, y) => y.pages - x.pages || x.title.localeCompare(y.title))
        .map((h) => ({ ...hubRef(h.title), pages: h.pages }));
      const main = hubs[0];
      const share = main ? Math.round((main.pages / members.length) * 1000) / 1000 : 0;
      return { hubs, hubless, main, share };
    };
    const kept = communities
      .filter((c) => c.length >= input.minSize)
      .map((members, i) => ({
        id: `c${i + 1}`,
        fingerprint: fingerprintOf(members),
        members,
        ...hubsOf(members),
      }));
    const topThemes = themes.filter((t) => t.parentId === undefined);
    const topMatch = matchThemes(kept, topThemes);
    const themeIdOf = (i: number) => {
      const m = topMatch.get(i);
      return m ? topThemes[m.theme]!.id : null;
    };

    // One level down (`within`, or a sub-community id such as c2.3): the community's own pages
    // split again, matched against the sub-themes whose **Parent:** is the community's theme.
    let units = kept;
    let unitThemes = topThemes;
    let unitModularity = modularity;
    let unitSmall = communities.length - kept.length;
    let unitInside = inside;
    const parentOf = input.community?.includes('.') ? input.community.split('.')[0] : undefined;
    if (input.within && input.community && parentOf !== input.within)
      throw badRequest(
        `community ${input.community} is not a sub-community of ${input.within}: with within, ask for one of its ids (${input.within}.1, ${input.within}.2…).`,
      );
    const withinId = input.within ?? parentOf;
    if (withinId) {
      const pi = kept.findIndex((c) => c.id === withinId);
      if (pi < 0)
        throw notFound(
          `No community ${withinId} with these settings: ids come from a call with the same resolution, and change when the wiki does.`,
        );
      const parent = kept[pi]!;
      const inParent = new Set(parent.members);
      const subEdges = edges.filter((e) => inParent.has(e.a) && inParent.has(e.b));
      const subNodes = new Set<string>();
      for (const e of subEdges) subNodes.add(e.a).add(e.b);
      const sub = detectCommunities([...subNodes], subEdges, SUB_RESOLUTION);
      const subOf = new Map<string, number>();
      sub.communities.forEach((c, i) => {
        for (const id of c) subOf.set(id, i);
      });
      unitInside = new Map<string, number>();
      for (const e of subEdges)
        if (subOf.get(e.a) === subOf.get(e.b)) {
          unitInside.set(e.a, (unitInside.get(e.a) ?? 0) + e.w);
          unitInside.set(e.b, (unitInside.get(e.b) ?? 0) + e.w);
        }
      units = sub.communities
        .filter((c) => c.length >= input.minSize)
        .map((members, i) => ({
          id: `${parent.id}.${i + 1}`,
          fingerprint: fingerprintOf(members),
          members,
          ...hubsOf(members),
        }));
      const parentTheme = themeIdOf(pi);
      unitThemes = parentTheme ? themes.filter((t) => t.parentId === parentTheme) : [];
      unitModularity = sub.modularity;
      unitSmall = sub.communities.length - units.length;
    }
    const themeOf = matchThemes(units, unitThemes);
    const themeState = (i: number) => {
      const m = themeOf.get(i);
      if (!m) return null;
      const c = units[i]!;
      const t = unitThemes[m.theme]!;
      const inC = new Set(c.members);
      const added = c.members.filter((id) => !t.members.has(id));
      const removed = [
        ...[...t.members].filter(([id]) => !inC.has(id)).map(([, title]) => title),
        ...t.gone,
      ];
      const edited = c.members.filter(
        (id) => t.members.has(id) && byId.get(id)!.updatedAt > t.updatedAt,
      );
      return { t, overlap: m.overlap, added, removed, edited };
    };
    const states = units.map((_, i) => themeState(i));
    const stale = (i: number) => {
      const st = states[i];
      return !st || st.added.length + st.removed.length + st.edited.length > 0;
    };
    const listed = units.filter(
      (c, i) =>
        (!input.uncovered || c.share < COVERED_SHARE) &&
        (!input.needsTheme || stale(i)) &&
        (!input.community || c.id === input.community),
    );
    if (input.community && !listed.length)
      throw notFound(
        `No community ${input.community} with these settings: ids come from a call with the same resolution, and change when the wiki does.`,
      );
    if (input.fingerprint && listed[0]!.fingerprint !== input.fingerprint)
      throw conflict(
        `Community ${input.community} is no longer the one fingerprint ${input.fingerprint} named: the wiki changed since. List the communities again and pick from the new list.`,
      );
    const shown = listed.slice(input.offset, input.offset + input.limit);
    const indexOf = new Map(units.map((c, i) => [c, i]));
    const pageRef = (id: string) => ({ pageId: id, title: byId.get(id)!.title });

    // Page lists and documents only for the communities returned.
    const docIds = new Set<string>();
    const detailed = shown.map((c) => {
      const ordered = c.members
        .map((id) => ({ id, weight: Math.round((unitInside.get(id) ?? 0) * 100) / 100 }))
        .sort(
          (x, y) =>
            y.weight - x.weight || byId.get(x.id)!.title.localeCompare(byId.get(y.id)!.title),
        );
      const from = input.pageOffset;
      const to = from + input.pagesPerCommunity;
      const docCount = new Map<string, number>();
      for (const id of c.members)
        for (const d of docsOf.get(id) ?? []) docCount.set(d, (docCount.get(d) ?? 0) + 1);
      const top = [...docCount].sort(([a, x], [b, y]) => y - x || a.localeCompare(b)).slice(0, 5);
      for (const [d] of top) docIds.add(d);
      return {
        c,
        top,
        pages: ordered.slice(from, to).map(({ id, weight }) => {
          const r = byId.get(id)!;
          return {
            pageId: id,
            title: r.title,
            kind: r.kind,
            hub: hubTitle.get(id) ?? null,
            weight,
          };
        }),
        nextPageOffset: ordered.length > to ? to : null,
      };
    });
    const host = knowledgeHost();
    const docStates =
      docIds.size && host.documentStates
        ? await host.documentStates(ctx.db, input.showId, [...docIds])
        : new Map<string, { title: string | null }>();
    const themeOut = (i: number): WikiCommunity['theme'] => {
      const st = states[i];
      if (!st) return null;
      const changes = st.added.length + st.removed.length + st.edited.length;
      return {
        pageId: st.t.id,
        title: st.t.title,
        overlap: Math.round(st.overlap * 1000) / 1000,
        added: st.added.length,
        removed: st.removed.length,
        edited: st.edited.length,
        stale: changes > 0,
        // Which pages, for the one community asked for: what a theme writer re-reads.
        ...(input.community
          ? {
              addedPages: st.added.map(pageRef),
              removedPages: st.removed,
              editedPages: st.edited.map(pageRef),
            }
          : {}),
      };
    };
    return {
      pages: ids.length,
      edges: edges.length,
      isolated: ids.length - connected.size,
      small: unitSmall,
      modularity: Math.round(unitModularity * 1000) / 1000,
      total: listed.length,
      communities: detailed.map(({ c, top, pages: list, nextPageOffset }) => ({
        id: c.id,
        fingerprint: c.fingerprint,
        size: c.members.length,
        pages: list,
        nextPageOffset,
        hubs: c.hubs,
        mainHub: c.main ? { title: c.main.title, pageId: c.main.pageId, share: c.share } : null,
        covered: c.share >= COVERED_SHARE,
        hubless: c.hubless,
        documents: top.map(([documentId, n]) => ({
          documentId,
          title: docStates.get(documentId)?.title ?? null,
          pages: n,
        })),
        theme: themeOut(indexOf.get(c)!),
        // Top level only: sub-themes filed under this community's theme (read them with within).
        ...(withinId
          ? {}
          : {
              subThemes: (() => {
                const id = themeIdOf(indexOf.get(c)!);
                return id ? themes.filter((t) => t.parentId === id).length : 0;
              })(),
            }),
      })),
      ...(themeKind
        ? {
            // Themes of this level matching no community; at the top level also sub-themes
            // whose parent is no top-level theme.
            orphanThemes: [
              ...unitThemes.filter((_, i) => ![...themeOf.values()].some((m) => m.theme === i)),
              ...(withinId
                ? []
                : themes.filter(
                    (t) => t.parentId !== undefined && !topThemes.some((p) => p.id === t.parentId),
                  )),
            ].map((t) => ({ pageId: t.id, title: t.title })),
          }
        : {}),
      nextOffset: listed.length > input.offset + input.limit ? input.offset + input.limit : null,
    };
  },
});

defineOp({
  name: 'wiki.recordGate',
  description:
    'Record the result of an agent-side check of a skill or agent page (pageId from wiki_list / wiki_get): gate "evals" (the page\'s ## Evals cases run with claude plugin eval), "trigger" (the description makes Claude pick the skill up when it should, and not otherwise), "security" (the review checklist from the wiki\'s risk pages: untrusted input reaching tools, secrets, permissions, exfiltration, pinned dependencies) or "validation" (the plugin validator on the exported tree); result pass, pass_with_notes or fail; runId names your run so it can be traced; revision is the page revision you checked (default its current one: wiki_get revision). A result counts for export only while it is current: it checked the page\'s current revision and is newer than every claim the page cites (editing the page or a cited claim makes it stale: run it again). details: what you ran and found (shown to the person approving). Writes one row, undoable from the change log. Returns the record with `current`.',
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
  description:
    "Approve a skill or agent page revision for export (web only; needs manage access to the space). The revision must be the page's current one; export ships it while it stays current. Undoable from the change log.",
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
export { gateStates };
