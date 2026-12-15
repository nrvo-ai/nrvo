// What crosses between a team's objects for the wiki. A space object sends IndexMessages to its
// team object through its outbox after every write and undo of a space page; the team object
// keeps them in its index (wiki_index_pages, wiki_index_links). A space op that needs the team
// (its wiki's names, a team page, backlinks from other spaces, team search hits) asks for a
// TeamView in `prepare`, before its transaction.

import type { WikiPage } from '../contract/types.ts';

/** A space page as the team index keeps it. */
export interface IndexedPage {
  id: string;
  spaceId: string;
  kind: string;
  title: string;
  aliases: string[];
  sessionId: string | null;
  revision: number;
  /** ISO time. */
  updatedAt: string;
  updatedBy: { id: string; name: string } | null;
  /** The page's link targets, normalised (linkNormOf). */
  linkNorms: string[];
}

export type IndexMessage =
  | { kind: 'wiki.page'; page: IndexedPage }
  | { kind: 'wiki.pageGone'; spaceId: string; pageId: string }
  | { kind: 'wiki.resync'; spaceId: string; pages: IndexedPage[] }
  | { kind: 'wiki.resyncDone'; spaceId: string; pageIds: string[] };

export const INDEX_MESSAGES = ['wiki.page', 'wiki.pageGone', 'wiki.resync', 'wiki.resyncDone'];

/** What a space op asks its team for (all optional). */
export interface TeamViewQuery {
  /** The asking space (its own pages are left out of `acrossNames`); null for none. */
  spaceId: string | null;
  /** A title to find in the team wiki (`teamPage`). */
  title?: string;
  /** A page id whose backlinks from the team wiki and other spaces are wanted. */
  backlinksOf?: string;
}

/** A page linking another, as wiki.get lists it. */
export interface BacklinkRef {
  id: string;
  title: string;
  kind: string;
  showId: string | null;
}

export interface TeamView {
  /** The team wiki's names → page id. */
  teamNames: Record<string, string>;
  /** Names exactly one space of the team uses (the asking space left out) → page id. */
  acrossNames: Record<string, string>;
  /** The team page `title` reaches, whole. */
  teamPage: WikiPage | null;
  /** Pages of the team wiki and of other spaces linking `backlinksOf`, by title, first 50. */
  backlinks: BacklinkRef[];
  backlinkCount: number;
  /** Every space page named above, as the index has it. */
  pages: Record<string, IndexedPage>;
}

export const EMPTY_TEAM_VIEW: TeamView = {
  teamNames: {},
  acrossNames: {},
  teamPage: null,
  backlinks: [],
  backlinkCount: 0,
  pages: {},
};
