// wiki.search: ranked full-text search over a wiki, by page and by the section of the page that
// matches best. Registered by importing `@nrvo/knowledge/ops/search` — Study does; AutoLogger
// doesn't (its `search` op already covers wiki pages next to transcripts, topics and events).

import { defineOp } from '@nrvo/kernel-pg';
import { and, desc, eq, gte, inArray, isNull, or, type SQL, sql } from 'drizzle-orm';
import { knowledgeExtensions, variantDescribed } from '../config.ts';
import { normTitle, plainText, themePageTargets, type WikiSearchHit } from '../contract/index.ts';
import { type MeaningHit, meaningRank, pageSections } from '../meaning.ts';
import { wikiPages as pages } from '../schema.ts';
import { hubCondition, hubLineSql, hubLineTitle, live, requireLayer } from '../wiki.ts';

/** Characters of a section's text ranked and highlighted at most. */
const SECTION_MAX_CHARS = 20_000;

export { pageSections } from '../meaning.ts';

/** Pages scored by meaning per search at most, and pool sizes of each ranking before fusion. */
const PAGES_MAX = 2000;
const POOL = 200;
/** Reciprocal rank fusion: rank r adds 1 / (RRF_K + r). */
const RRF_K = 60;

/** A theme moves up when at least THEME_VOTES of its pages are in the top THEME_DEPTH results. */
const THEME_VOTES = 3;
const THEME_DEPTH = 20;

/**
 * Each theme with at least THEME_VOTES of its `## Pages` in the top THEME_DEPTH results, placed
 * right after the best-ranked of them (several after one page: most pages in the top first),
 * unless it already ranks higher on its own words or meaning. A theme found only this way has
 * matchedBy "community" and its best page's rank.
 */
function placeThemes<
  R extends {
    row: { id: string; title: string; bodyMd: string };
    rank: number;
    matchedBy: WikiSearchHit['matchedBy'];
  },
>(ranked: R[], themes: R['row'][]): R[] {
  const themeIds = new Set(themes.map((t) => t.id));
  const top = ranked.filter((r) => !themeIds.has(r.row.id)).slice(0, THEME_DEPTH);
  const at = new Map(top.map((r, i) => [normTitle(r.row.title), i]));
  const placed = new Map<number, { theme: R; votes: number }[]>();
  const moved = new Set<string>();
  for (const t of themes) {
    const idx = themePageTargets(t.bodyMd).flatMap((x) => {
      const i = at.get(normTitle(x));
      return i === undefined ? [] : [i];
    });
    if (idx.length < THEME_VOTES) continue;
    // After the THEME_VOTES-th of its pages: below several of them, so it rarely displaces the
    // one page a narrow question is after.
    const best = idx.sort((x, y) => x - y)[THEME_VOTES - 1]!;
    const own = ranked.find((r) => r.row.id === t.id);
    const bestRow = top[best]!;
    if (own && ranked.indexOf(own) < ranked.indexOf(bestRow)) continue;
    const theme = (own ?? { row: t, rank: bestRow.rank, matchedBy: 'community' }) as R;
    placed.set(best, [...(placed.get(best) ?? []), { theme, votes: idx.length }]);
    moved.add(t.id);
  }
  if (!moved.size) return ranked;
  const out: R[] = [];
  for (const r of ranked) {
    if (moved.has(r.row.id)) continue;
    out.push(r);
    const i = top.indexOf(r);
    if (i >= 0)
      for (const { theme } of (placed.get(i) ?? []).sort(
        (x, y) => y.votes - x.votes || x.theme.row.title.localeCompare(y.theme.row.title),
      ))
        out.push(theme);
  }
  return out;
}

const excerpt = (t: string) => t.replace(/\s+/g, ' ').trim().slice(0, 200);

variantDescribed(
  defineOp({
    name: 'wiki.search',
    description:
      'Ranked full-text search over a wiki: a show\'s (showId; its team\'s shared wiki is searched too unless includeTeam is false) or the team\'s shared wiki (teamId). English stemming, web search syntax (words ANDed, "quoted phrases", -excluded, or). Pages are ranked by relevance (a title or alias match weighs most; long pages don\'t win just by repeating words), best first. When the server has embeddings, pages are also ranked by meaning — each page cut into its sections and chunks, so a question worded differently from the page (no words in common) still finds it — and the two rankings are fused (paging reaches the top ~400 of the fused list); meaning: false searches words only, and byMeaning in the result says whether meaning was used. Each hit: pageId, title, kind, showId / teamId (the wiki it is in), section (the headings down to the part of the page that matches best, e.g. "Claims"; null before the first heading), snippet (that part as read, links and citations shown as their labels, matches marked «…»), hub (the topic page named on the page\'s **Hub:** [[…]] line: title and pageId, pageId null when no page has that title; hub null when the page has no such line), hubs (theme pages only, which summarise a group of related pages: the hubs the pages under its ## Pages name, with page counts, most first), rank and matchedBy ("words", "meaning" or "both"; a meaning-only hit\'s section and snippet are the chunk it matched; "community" for a theme page found only through its pages). A theme page with 3 or more of the pages under its ## Pages in the top 20 ranks right after the third of them, unless its own words or meaning already rank it above that page — so a broad question also gets the theme that spans it; read it with wiki_get. kinds keeps pages of those kinds; hub (a topic hub\'s title, alias or pageId) keeps the pages whose **Hub:** line names it; updatedSince (ISO date or date-time) keeps pages changed at or after it. Paged: limit (default 10, max 50) and offset; nextOffset is null when there are no more. Read a page with wiki_get; for an exact line to patch use wiki_list find.',
    kind: 'read',
    surfaces: ['web', 'mcp'],
    async run(
      ctx,
      {
        showId,
        teamId,
        query,
        kinds,
        hub,
        updatedSince,
        includeTeam = true,
        meaning = true,
        limit = 10,
        offset = 0,
      },
    ) {
      const layer = await requireLayer(ctx, { showId, teamId }, 'read');
      const byHub = hub ? await hubCondition(ctx, layer, hub) : undefined;
      const teamPages = and(isNull(pages.showId), eq(pages.teamId, layer.teamId));
      const scope: SQL | undefined = layer.showId
        ? includeTeam
          ? or(eq(pages.showId, layer.showId), teamPages)
          : eq(pages.showId, layer.showId)
        : teamPages;
      const q = sql`websearch_to_tsquery('english', ${query})`;
      // Title and aliases weigh most. Aliases are not in the indexed `search` vector, so a page
      // found only by an alias is matched on this vector (a space's wiki is small).
      const head = sql`setweight(to_tsvector('english', ${pages.title} || ' ' || coalesce((select string_agg(a, ' ') from jsonb_array_elements_text(${pages.aliases}) a), '')), 'A')`;
      const rank = sql<number>`ts_rank(${head} || to_tsvector('english', ${pages.bodyMd}), ${q}, 1)`;
      // hub and updatedSince narrow both rankings: the meaning one reads inScope too.
      const inScope = and(
        live,
        scope,
        kinds ? inArray(pages.kind, kinds as never[]) : undefined,
        byHub,
        updatedSince ? gte(pages.updatedAt, new Date(updatedSince)) : undefined,
      );
      const byWords = and(inScope, sql`(${pages.search} @@ ${q} or ${head} @@ ${q})`);
      const columns = {
        id: pages.id,
        title: pages.title,
        kind: pages.kind,
        showId: pages.showId,
        teamId: pages.teamId,
        bodyMd: pages.bodyMd,
      };
      type Row = {
        id: string;
        title: string;
        kind: string;
        showId: string | null;
        teamId: string | null;
        bodyMd: string;
      };

      // By meaning too (when embeddings are on): the words ranking and the meaning ranking
      // (pages by their best chunk) fused by reciprocal rank.
      let fused:
        | { row: Row; rank: number; matchedBy: WikiSearchHit['matchedBy']; meaning?: MeaningHit }[]
        | null = null;
      if (meaning) {
        // Beyond PAGES_MAX pages only the most recently changed are scored by meaning; word
        // matches are read on their own, so none is lost.
        const all = (await ctx.db
          .select(columns)
          .from(pages)
          .where(inScope)
          .orderBy(desc(pages.updatedAt), pages.id)
          .limit(PAGES_MAX)) as Row[];
        // An embedding endpoint that is down or slow costs the meaning ranking, not the search.
        const hits = await meaningRank(ctx, all, query).catch((e: Error) => {
          console.warn(`wiki.search by meaning failed, words only: ${e.message}`);
          return null;
        });
        if (hits) {
          const words = (await ctx.db
            .select(columns)
            .from(pages)
            .where(byWords)
            .orderBy(sql`${rank} desc`, pages.id)
            .limit(POOL)) as Row[];
          const byId = new Map([...all, ...words].map((r) => [r.id, r]));
          const score = new Map<string, { s: number; words: boolean; meaning?: MeaningHit }>();
          for (const [i, w] of words.entries())
            score.set(w.id, { s: 1 / (RRF_K + i + 1), words: true });
          hits.slice(0, POOL).forEach((h, i) => {
            const cur = score.get(h.pageId) ?? { s: 0, words: false };
            score.set(h.pageId, { ...cur, s: cur.s + 1 / (RRF_K + i + 1), meaning: h });
          });
          fused = [...score]
            .filter(([id]) => byId.has(id))
            .sort(([a, x], [b, y]) => y.s - x.s || a.localeCompare(b))
            .map(([id, v]) => ({
              row: byId.get(id)!,
              rank: v.s,
              matchedBy: v.words && v.meaning ? 'both' : v.words ? 'words' : 'meaning',
              ...(v.meaning ? { meaning: v.meaning } : {}),
            }));
        }
      }
      // Theme pages (Study) summarise a community: one ranks right after the best of its pages
      // when several of them rank near the top, so a broad question reaches the theme that
      // spans it, and never above that page, so a narrow one keeps its best page first.
      const themeKind = knowledgeExtensions()?.themeKind;
      const themes = themeKind
        ? ((await ctx.db
            .select(columns)
            .from(pages)
            .where(and(inScope, eq(pages.kind, themeKind as never)))) as Row[])
        : [];
      let ordered = fused;
      if (!ordered && themes.length) {
        // Words only: rank a pool in memory, so the themes can move within it (deep enough for
        // the page asked for).
        const rows = await ctx.db
          .select({ ...columns, rank })
          .from(pages)
          .where(byWords)
          .orderBy(sql`${rank} desc`, pages.id)
          .limit(Math.max(POOL, offset + limit + 1));
        ordered = rows.map(({ rank: r, ...row }) => ({
          row: row as Row,
          rank: Number(r),
          matchedBy: 'words' as const,
        }));
      }
      if (ordered && themes.length) ordered = placeThemes(ordered, themes);

      let listed: NonNullable<typeof fused>;
      let more: boolean;
      if (ordered) {
        listed = ordered.slice(offset, offset + limit);
        more = ordered.length > offset + limit;
      } else {
        const rows = await ctx.db
          .select({ ...columns, rank })
          .from(pages)
          .where(byWords)
          .orderBy(sql`${rank} desc`, pages.id)
          .limit(limit + 1)
          .offset(offset);
        more = rows.length > limit;
        listed = rows.slice(0, limit).map(({ rank: r, ...row }) => ({
          row: row as Row,
          rank: Number(r),
          matchedBy: 'words' as const,
        }));
      }
      const page = listed.map((l) => l.row);
      if (!page.length) return { hits: [], nextOffset: null, byMeaning: Boolean(fused) };

      // The best section of each page, ranked and highlighted by Postgres in one query.
      const sections = page.map((p) => pageSections(p.bodyMd));
      const docs = sections.flatMap((list, p) =>
        list.map((s, i) => ({
          p,
          s: i,
          t: `${s.trail.join(' ')}\n${plainText(s.markdown)}`.slice(0, SECTION_MAX_CHARS),
        })),
      );
      const best = new Map<number, { s: number; snippet: string }>();
      // Each section's vector is built once; only the best section per page is highlighted.
      const ranked = await ctx.db.execute<{ p: number; s: number; snippet: string }>(sql`
        with v as (
          select x.p, x.s, x.t, to_tsvector('english', x.t) as tv
          from jsonb_to_recordset(${JSON.stringify(docs)}::jsonb) as x(p int, s int, t text)
        ), best as (
          select distinct on (v.p) v.p, v.s, v.t from v
          where v.tv @@ ${q}
          order by v.p, ts_rank(v.tv, ${q}, 1) desc, v.s
        )
        select best.p, best.s,
          ts_headline('english', best.t, ${q}, 'StartSel=«,StopSel=»,MaxWords=30,MinWords=10,MaxFragments=1') as snippet
        from best`);
      for (const r of ranked) best.set(Number(r.p), { s: Number(r.s), snippet: r.snippet });

      // Hubs named on the pages' **Hub:** lines, resolved in the hit's own wiki, then the team's
      // (whatever includeTeam says: it is only a link).
      const hubTitles = page.map((p) => hubLineTitle(p.bodyMd));
      const hubScope = layer.showId ? or(eq(pages.showId, layer.showId), teamPages) : teamPages;
      // A theme page has no hub line: it spans the hubs the pages under its ## Pages name.
      const covered = page.map((p) =>
        themeKind && p.kind === themeKind ? themePageTargets(p.bodyMd) : null,
      );
      const memberNorms = [...new Set(covered.flatMap((t) => (t ? t.map(normTitle) : [])))];
      const memberRows = memberNorms.length
        ? await ctx.db
            .select({ titleNorm: pages.titleNorm, showId: pages.showId, hub: hubLineSql })
            .from(pages)
            .where(and(live, hubScope, inArray(pages.titleNorm, memberNorms)))
        : [];
      const themeHubs = covered.map((targets, i) => {
        if (!targets) return null;
        const count = new Map<string, { title: string; pages: number }>();
        for (const target of targets) {
          const n = normTitle(target);
          const row =
            memberRows.find((m) => m.titleNorm === n && m.showId === page[i]!.showId) ??
            memberRows.find((m) => m.titleNorm === n && m.showId === null);
          const hub = row?.hub?.trim();
          if (!hub) continue;
          const cur = count.get(normTitle(hub));
          count.set(normTitle(hub), { title: cur?.title ?? hub, pages: (cur?.pages ?? 0) + 1 });
        }
        return [...count.values()].sort(
          (x, y) => y.pages - x.pages || x.title.localeCompare(y.title),
        );
      });
      const norms = [
        ...new Set([
          ...hubTitles.flatMap((t) => (t ? [normTitle(t)] : [])),
          ...themeHubs.flatMap((list) => (list ?? []).map((h) => normTitle(h.title))),
        ]),
      ];
      const hubRows = norms.length
        ? await ctx.db
            .select({ id: pages.id, titleNorm: pages.titleNorm, showId: pages.showId })
            .from(pages)
            .where(and(live, hubScope, inArray(pages.titleNorm, norms)))
        : [];
      const hubOf = (title: string, inShow: string | null) => {
        const n = normTitle(title);
        // A space page's own wiki first, then the team's.
        const hit =
          hubRows.find((h) => h.titleNorm === n && h.showId === inShow) ??
          hubRows.find((h) => h.titleNorm === n && h.showId === null);
        return { title, pageId: hit?.id ?? null };
      };

      const hits: WikiSearchHit[] = page.map((p, i) => {
        const b = best.get(i);
        const sec = b ? sections[i]![b.s] : undefined;
        const m = listed[i]!.meaning;
        const hub = hubTitles[i];
        // The section the words matched; else the chunk the meaning matched.
        const trail = sec ? sec.trail : (m?.trail ?? []);
        return {
          pageId: p.id,
          title: p.title,
          kind: p.kind,
          showId: p.showId,
          teamId: p.showId ? null : p.teamId,
          section: trail.length ? trail.join(' > ') : null,
          snippet: b?.snippet ?? (m ? excerpt(m.text) : excerpt(plainText(p.bodyMd))),
          hub: hub ? hubOf(hub, p.showId) : null,
          ...(themeHubs[i]
            ? {
                hubs: themeHubs[i]!.map((h) => ({ ...hubOf(h.title, p.showId), pages: h.pages })),
              }
            : {}),
          rank: listed[i]!.rank,
          matchedBy: listed[i]!.matchedBy,
        };
      });
      return { hits, nextOffset: more ? offset + limit : null, byMeaning: Boolean(fused) };
    },
  }),
);
