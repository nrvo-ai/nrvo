// wiki.search's theme placement, shared by the Postgres module (ops/search.ts) and its Workers
// copy. Pure.

import { normTitle, themePageTargets, type WikiSearchHit } from './contract/index.ts';

/** A theme moves up when at least THEME_VOTES of its pages are in the top THEME_DEPTH results. */
export const THEME_VOTES = 3;
export const THEME_DEPTH = 20;

/**
 * Each theme with at least THEME_VOTES of its `## Pages` in the top THEME_DEPTH results, placed
 * right after the best-ranked of them (several after one page: most pages in the top first),
 * unless it already ranks higher on its own words or meaning. A theme found only this way has
 * matchedBy "community" and its best page's rank.
 */
export function placeThemes<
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
