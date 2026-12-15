// wiki.search on Workers: the Postgres op (../ops/search.ts) by words (FTS5, English stemming;
// search by meaning comes with services/embed: byMeaning is false). A space's search merges its
// own ranking with its team's (includeTeam): full matches first, then pages matching at least
// half the words, each by bm25 score; then theme pages are placed (placeThemes). The work runs
// in `prepare`: a space search needs two round trips to its team (the ranking, then the listed
// team pages' sections), which `run` cannot await.

import { defineOp, homeOfId, notFound, relaxedFtsQuery, toFtsQuery } from '@nrvo/kernel';
import { normTitle, type WikiSearchHit } from '../contract/index.ts';
import { placeThemes } from '../searchThemes.ts';
import { knowledgeWorkerExtensions, knowledgeWorkerHost, opDescription } from './config.ts';
import {
  type HitDetail,
  hitDetails,
  hubNamesHere,
  type RankedPage,
  rankPages,
  type SearchFilter,
  type SearchTheme,
  type SearchWords,
} from './search.ts';
import { layerHome, prepareTeamView, requireLayer } from './wiki.ts';

/** Pages ranked per wiki before merging and placing themes (deeper when paging asks). */
const POOL = 200;

type Row = Omit<SearchTheme, 'bodyMd'> & { bodyMd: string };
type Ranked = { row: Row; rank: number; matchedBy: WikiSearchHit['matchedBy'] };

interface SearchResult {
  hits: WikiSearchHit[];
  nextOffset: number | null;
  byMeaning: boolean;
}

export function registerSearchOp(): void {
  defineOp({
    name: 'wiki.search',
    description: opDescription('wiki.search'),
    kind: 'read',
    surfaces: ['web', 'mcp'],
    home: (input) => layerHome(input),
    async prepare(actor, input): Promise<SearchResult> {
      const c = knowledgeWorkerHost().objectCtx(actor);
      const layer = await requireLayer(c, input, 'read');
      const { query, kinds, hub, updatedSince, includeTeam = true } = input;
      const { limit = 10, offset = 0 } = input;
      const match = toFtsQuery(query);
      if (!match) return { hits: [], nextOffset: null, byMeaning: false };
      const words: SearchWords = { match, relaxed: relaxedFtsQuery(query) };
      const themeKind = knowledgeWorkerExtensions()?.themeKind;
      const filter = (hubNames: string[] | null): SearchFilter => ({
        ...words,
        kinds,
        updatedSince,
        hubNames,
        pool: Math.max(POOL, offset + limit + 1),
        themeKind,
      });
      // The hub: a page of this wiki, else (a space) the team's, else a title as written.
      let hubNames = hub ? await hubNamesHere(c.db, layer, hub) : null;
      const withTeam = Boolean(layer.showId && includeTeam);
      let team: { hits: RankedPage[]; themes: SearchTheme[] } = { hits: [], themes: [] };
      if (withTeam) {
        const view = await prepareTeamView(c, layer, {
          search: { filter: filter(hubNames), ...(hub && !hubNames ? { hub } : {}) },
        });
        if (view.search) team = view.search;
        if (hub && !hubNames) hubNames = view.search?.hubNames ?? null;
      }
      if (hub && !hubNames) {
        if (homeOfId(hub)) throw notFound('Hub page');
        hubNames = [normTitle(hub)];
      }
      const own = await rankPages(c.db, layer, filter(hubNames));
      const merged = [...own.hits, ...team.hits].sort(
        (a, b) => Number(b.full) - Number(a.full) || b.rank - a.rank || a.id.localeCompare(b.id),
      );
      let ordered: Ranked[] = merged.map(({ full: _f, rank, ...row }) => ({
        row: { ...row, bodyMd: '' },
        rank,
        matchedBy: 'words',
      }));
      const themes = [...own.themes, ...team.themes];
      if (themes.length) ordered = placeThemes(ordered, themes);
      const listed = ordered.slice(offset, offset + limit);
      const more = ordered.length > offset + limit;
      if (!listed.length) return { hits: [], nextOffset: null, byMeaning: false };
      // Sections and hubs of the listed pages, each in its own wiki.
      const ownIds = new Set([...own.hits, ...own.themes].map((r) => r.id));
      const mine = listed.filter((l) => ownIds.has(l.row.id)).map((l) => l.row.id);
      const theirs = listed.filter((l) => !ownIds.has(l.row.id)).map((l) => l.row.id);
      const details: Record<string, HitDetail> = {
        ...(await hitDetails(c.db, layer, mine, words, themeKind)),
        ...(theirs.length
          ? ((
              await prepareTeamView(c, layer, {
                searchDetails: { ids: theirs, words, themeKind },
              })
            ).searchDetails ?? {})
          : {}),
      };
      return {
        hits: listed.map(({ row, rank, matchedBy }) => ({
          pageId: row.id,
          title: row.title,
          kind: row.kind,
          showId: row.showId,
          teamId: row.showId ? null : row.teamId,
          ...(details[row.id] ?? { section: null, snippet: '', hub: null }),
          rank,
          matchedBy,
        })),
        nextOffset: more ? offset + limit : null,
        byMeaning: false,
      };
    },
    async run(ctx, input, prepared: SearchResult): Promise<SearchResult> {
      await requireLayer(ctx, input, 'read');
      return prepared;
    },
  });
}
