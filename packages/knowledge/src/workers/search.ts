// wiki.search's work in one object (a space's, or the team's for its shared wiki): pages ranked by
// FTS5 (title and aliases weigh most), and for the pages listed, the best section, its snippet
// and the hubs. A space search runs both halves here and in its team (TeamView `search` and
// `searchDetails`), then merges them (wikiSearch.ts).

import { type Db, homeOfId } from '@nrvo/kernel';
import { and, asc, eq, gte, inArray, sql } from 'drizzle-orm';
import { normTitle, plainText, themePageTargets, type WikiSearchHit } from '../contract/index.ts';
import { hubLineTitle } from '../wikiText.ts';
import { wikiPagesFts as pagesFts, wikiSectionsFts as sectionsFts } from './ftsTables.ts';
import { chunks } from './rows.ts';
import { wikiPages as pages } from './schema.ts';
import { hubSnippetSql, inLayer, type Layer, live, ownNames } from './wiki.ts';

/** The query as FTS5 matches it: every word, then (null below two words) at least half of them. */
export interface SearchWords {
  match: string;
  relaxed: { match: string; words: string[] } | null;
}

export interface SearchFilter extends SearchWords {
  kinds?: string[];
  updatedSince?: string;
  /** Normalised names of the hub whose pages to keep (its title and aliases), or null. */
  hubNames: string[] | null;
  /** Pages ranked at most. */
  pool: number;
  /** The variant's theme kind: themes are listed apart, for placeThemes. */
  themeKind?: string;
}

/** A page found, best first within its object: full (every word) before relaxed matches. */
export interface RankedPage {
  id: string;
  title: string;
  kind: string;
  showId: string | null;
  teamId: string | null;
  /** -bm25 (title and aliases weighted 10, the body 1); a relaxed match scaled by its share of words. */
  rank: number;
  full: boolean;
}

/** A theme page in scope, with its body (its ## Pages). */
export interface SearchTheme {
  id: string;
  title: string;
  kind: string;
  showId: string | null;
  teamId: string | null;
  bodyMd: string;
}

export interface HitDetail {
  section: string | null;
  snippet: string;
  hub: WikiSearchHit['hub'];
  hubs?: WikiSearchHit['hubs'];
}

const BM25 = sql`bm25(wiki_pages_fts, 10.0, 10.0, 1.0)`;

/** Whether a page's hub-line snippet names one of `names`. */
const underHub = (snippet: string | null, names: string[]) => {
  const t = snippet === null ? null : hubLineTitle(snippet);
  return t !== null && names.includes(normTitle(t));
};

/** The pages of `layer` matching the query, best first (full matches, then relaxed), and its themes. */
export async function rankPages(
  db: Db,
  layer: Layer,
  f: SearchFilter,
): Promise<{ hits: RankedPage[]; themes: SearchTheme[] }> {
  const scope = and(
    live,
    inLayer(layer),
    f.kinds ? inArray(pages.kind, f.kinds) : undefined,
    f.updatedSince ? gte(pages.updatedAt, new Date(f.updatedSince)) : undefined,
  );
  const pass = async (expr: string, words: string[] | null, pool: number) => {
    // The relaxed pass counts the query's words a page holds.
    const held = words
      ? sql<number>`(${sql.join(
          words.map(
            (w) =>
              sql`(${pagesFts.rowid} in (select rowid from wiki_pages_fts where wiki_pages_fts match ${`"${w}"`}))`,
          ),
          sql` + `,
        )})`
      : sql<number>`0`;
    const q = db
      .select({
        id: pages.id,
        title: pages.title,
        kind: pages.kind,
        showId: pages.showId,
        teamId: pages.teamId,
        hub: hubSnippetSql,
        score: sql<number>`-${BM25}`,
        held,
      })
      .from(pagesFts)
      .innerJoin(pages, eq(pages.id, pagesFts.pageId))
      .where(
        and(
          sql`wiki_pages_fts match ${expr}`,
          scope,
          words ? sql`${held} * 2 >= ${words.length}` : undefined,
        ),
      )
      .orderBy(...(words ? [sql`${held} desc`] : []), BM25, asc(pages.id));
    // A hub filter reads the hub lines here (SQLite has no regular expressions): every match.
    const rows = f.hubNames ? await q : await q.limit(pool);
    return rows.filter((r) => !f.hubNames || underHub(r.hub, f.hubNames)).slice(0, pool);
  };
  const full = (await pass(f.match, null, f.pool)).map(
    ({ hub: _h, held: _x, score, ...r }): RankedPage => ({ ...r, rank: score, full: true }),
  );
  let relaxed: RankedPage[] = [];
  if (f.relaxed && full.length < f.pool) {
    const { words } = f.relaxed;
    const seen = new Set(full.map((r) => r.id));
    relaxed = (await pass(f.relaxed.match, words, f.pool))
      .filter((r) => !seen.has(r.id))
      .slice(0, f.pool - full.length)
      .map(({ hub: _h, held, score, ...r }) => ({
        ...r,
        rank: (score * held) / words.length,
        full: false,
      }));
  }
  const themes = f.themeKind
    ? (
        await db
          .select({
            id: pages.id,
            title: pages.title,
            kind: pages.kind,
            showId: pages.showId,
            teamId: pages.teamId,
            bodyMd: pages.bodyMd,
            hub: hubSnippetSql,
          })
          .from(pages)
          .where(and(scope, eq(pages.kind, f.themeKind)))
      )
        .filter((t) => !f.hubNames || underHub(t.hub, f.hubNames))
        .map(({ hub: _h, ...t }) => t)
    : [];
  return { hits: [...full, ...relaxed], themes };
}

const excerpt = (t: string) => t.replace(/\s+/g, ' ').trim().slice(0, 200);

/** Page ids of `layer` by normalised title (live pages; titles only, as Postgres's hubs). */
async function idsByTitle(db: Db, layer: Layer, norms: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const batch of chunks(norms, 90))
    for (const r of await db
      .select({ id: pages.id, titleNorm: pages.titleNorm })
      .from(pages)
      .where(and(live, inLayer(layer), inArray(pages.titleNorm, batch))))
      out.set(r.titleNorm, r.id);
  return out;
}

/**
 * For pages of `layer` listed by a search: the section that matches best (full matches, then
 * relaxed), its snippet with matches marked «…», the hub its **Hub:** line names (resolved in
 * this wiki) and, for a theme, the hubs of the pages under its ## Pages.
 */
export async function hitDetails(
  db: Db,
  layer: Layer,
  ids: string[],
  words: SearchWords,
  themeKind: string | undefined,
): Promise<Record<string, HitDetail>> {
  if (!ids.length) return {};
  const rows: { id: string; kind: string; bodyMd: string }[] = [];
  for (const batch of chunks(ids, 90))
    rows.push(
      ...(await db
        .select({ id: pages.id, kind: pages.kind, bodyMd: pages.bodyMd })
        .from(pages)
        .where(and(live, inArray(pages.id, batch)))),
    );
  const best = new Map<string, { trail: string; snippet: string }>();
  for (const expr of [words.match, words.relaxed?.match]) {
    const want = ids.filter((id) => !best.has(id));
    if (!expr || !want.length) continue;
    for (const batch of chunks(want, 90))
      for (const r of await db
        .select({
          pageId: sectionsFts.pageId,
          trail: sectionsFts.trail,
          snippet: sql<string>`snippet(wiki_sections_fts, -1, '«', '»', '…', 30)`,
        })
        .from(sectionsFts)
        .where(and(sql`wiki_sections_fts match ${expr}`, inArray(sectionsFts.pageId, batch)))
        .orderBy(sql`bm25(wiki_sections_fts)`, asc(sectionsFts.s)))
        if (!best.has(r.pageId)) best.set(r.pageId, r);
  }
  // A theme page has no hub line: it spans the hubs the pages under its ## Pages name.
  const covered = new Map(
    rows.flatMap((r) =>
      themeKind && r.kind === themeKind ? [[r.id, themePageTargets(r.bodyMd)] as const] : [],
    ),
  );
  const memberNorms = [...new Set([...covered.values()].flat().map(normTitle))];
  const memberHub = new Map<string, string | null>();
  for (const batch of chunks(memberNorms, 90))
    for (const m of await db
      .select({ titleNorm: pages.titleNorm, hub: hubSnippetSql })
      .from(pages)
      .where(and(live, inLayer(layer), inArray(pages.titleNorm, batch))))
      memberHub.set(m.titleNorm, m.hub === null ? null : hubLineTitle(m.hub));
  const themeHubs = new Map<string, { title: string; pages: number }[]>();
  for (const [id, targets] of covered) {
    const count = new Map<string, { title: string; pages: number }>();
    for (const target of targets) {
      const hub = memberHub.get(normTitle(target));
      if (!hub) continue;
      const cur = count.get(normTitle(hub));
      count.set(normTitle(hub), { title: cur?.title ?? hub, pages: (cur?.pages ?? 0) + 1 });
    }
    themeHubs.set(
      id,
      [...count.values()].sort((x, y) => y.pages - x.pages || x.title.localeCompare(y.title)),
    );
  }
  const hubTitles = new Map(rows.map((r) => [r.id, hubLineTitle(r.bodyMd)]));
  const hubIds = await idsByTitle(db, layer, [
    ...new Set([
      ...[...hubTitles.values()].flatMap((t) => (t ? [normTitle(t)] : [])),
      ...[...themeHubs.values()].flat().map((h) => normTitle(h.title)),
    ]),
  ]);
  const hubOf = (title: string) => ({ title, pageId: hubIds.get(normTitle(title)) ?? null });
  const out: Record<string, HitDetail> = {};
  for (const r of rows) {
    const b = best.get(r.id);
    const hub = hubTitles.get(r.id);
    const hubs = themeHubs.get(r.id);
    out[r.id] = {
      section: b?.trail ? b.trail : null,
      snippet: b ? b.snippet : excerpt(plainText(r.bodyMd)),
      hub: hub ? hubOf(hub) : null,
      ...(hubs ? { hubs: hubs.map((h) => ({ ...hubOf(h.title), pages: h.pages })) } : {}),
    };
  }
  return out;
}

/**
 * The names (title and aliases, normalised) of the hub `hub` names in `layer`: a page id of this
 * wiki, or a title or alias one of its pages carries. Null when it names no page here.
 */
export async function hubNamesHere(db: Db, layer: Layer, hub: string): Promise<string[] | null> {
  const id = homeOfId(hub) ? hub : (await ownNames(db, layer)).get(normTitle(hub));
  if (!id) return null;
  const [row] = await db
    .select({ titleNorm: pages.titleNorm, aliases: pages.aliases })
    .from(pages)
    .where(and(live, inLayer(layer), eq(pages.id, id)));
  return row ? [...new Set([row.titleNorm, ...row.aliases.map(normTitle)])] : null;
}
