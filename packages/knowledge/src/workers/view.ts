// What crosses between a team's objects for the wiki. A space object sends IndexMessages to its
// team object through its outbox after every write and undo of a space page; the team object
// keeps them in its index (wiki_index_pages, wiki_index_links). A space op that needs the team
// (its wiki's names, a team page, backlinks from other spaces, team search hits) asks for a
// TeamView in `prepare`, before its transaction.

import type { Db } from '@nrvo/kernel';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import { normTitle } from '../contract/index.ts';
import type { WikiPage } from '../contract/types.ts';
import { chunks, insertBatched } from './rows.ts';
import { wikiIndexLinks, wikiIndexPages, wikiLinks, wikiPages, wikiUsers } from './schema.ts';
import type { HitDetail, RankedPage, SearchFilter, SearchTheme, SearchWords } from './search.ts';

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

/**
 * What a space op asks its team for (all optional). Names are asked one by one (the link targets
 * of the bodies the op reads or writes), so the answer stays small however large the team is.
 */
export interface TeamViewQuery {
  /** The asking space; null for none. */
  spaceId: string | null;
  /** Normalised names (linkNormOf) to resolve in the team wiki and across the team's spaces. */
  names?: string[];
  /** A title to find in the team wiki (`teamPage`). */
  title?: string;
  /**
   * A page of the asking layer (a page of the asking space, or a team page when the team object
   * asks itself) whose backlinks from outside its own object are wanted, with the names it has
   * in its own layer (normalised).
   */
  backlinksOf?: { id: string; names: string[] };
  /** Pages (team pages or pages of the team's spaces) to describe in `pages`. */
  pageIds?: string[];
  /**
   * The asking space's own names (normalised), for wiki.lint's orphans: `linkedNames` answers
   * those a team page or another space's page links and reaches the asking space by.
   */
  linkedNames?: string[];
  /**
   * wiki.search's team half: the team wiki's pages ranked under `filter` (best first, at most
   * filter.pool) and its themes; `hub` is the hub as given when the space could not resolve it.
   */
  search?: { filter: SearchFilter; hub?: string };
  /** wiki.search's listed team pages: their best section, snippet and hubs. */
  searchDetails?: { ids: string[]; words: SearchWords; themeKind?: string };
}

/** A page of the team, as a space op sees it from the team object. */
export interface TeamPageRef {
  id: string;
  showId: string | null;
  teamId: string | null;
  kind: string;
  title: string;
  aliases: string[];
  /** The names that reach this page in its own wiki (normalised; titles win over aliases). */
  names: string[];
}

/** A page linking another, as wiki.get lists it. */
export interface BacklinkRef {
  id: string;
  title: string;
  kind: string;
  showId: string | null;
}

export interface TeamView {
  /** Of the names asked: those the team wiki has → page id. */
  teamNames: Record<string, string>;
  /**
   * Of the names asked: those exactly one space of the team uses (counting every space) → page
   * id, the asking space's own pages left out (its own names win anyway).
   */
  acrossNames: Record<string, string>;
  /** The team page `title` reaches, whole. */
  teamPage: WikiPage | null;
  /**
   * Pages outside the asking page's object linking `backlinksOf` (team pages and other spaces'
   * pages; for a team page, the spaces' pages without their own page of that name), by title,
   * first 50, and how many in all.
   */
  backlinks: BacklinkRef[];
  backlinkCount: number;
  /** The pages `pageIds` asked for that exist. */
  pages: Record<string, TeamPageRef>;
  /** Of `linkedNames`: those a team page or another space's page links and reaches. */
  linkedNames: string[];
  /** The `search` asked for; hubNames: the hub's names the team resolved (null: not found). */
  search?: { hits: RankedPage[]; themes: SearchTheme[]; hubNames: string[] | null };
  searchDetails?: Record<string, HitDetail>;
  /** True when the team object could not be reached: everything above is empty. */
  unreachable?: boolean;
}

export const EMPTY_TEAM_VIEW: TeamView = {
  teamNames: {},
  acrossNames: {},
  teamPage: null,
  backlinks: [],
  backlinkCount: 0,
  pages: {},
  linkedNames: [],
};

// ── Feeding and applying the index ───────────────────────────────────────

/** A live space page of this object as the team index keeps it; null when deleted or absent. */
export async function indexedPageOf(db: Db, pageId: string): Promise<IndexedPage | null> {
  const [p] = await db
    .select()
    .from(wikiPages)
    .where(and(eq(wikiPages.id, pageId), isNull(wikiPages.deletedAt)));
  if (!p?.showId) return null;
  const norms = await db
    .select({ n: wikiLinks.targetNorm })
    .from(wikiLinks)
    .where(eq(wikiLinks.fromPageId, pageId));
  const [user] = p.updatedBy
    ? await db.select().from(wikiUsers).where(eq(wikiUsers.id, p.updatedBy))
    : [];
  return {
    id: p.id,
    spaceId: p.showId,
    kind: p.kind,
    title: p.title,
    aliases: p.aliases,
    sessionId: p.sessionId,
    revision: p.revision,
    updatedAt: p.updatedAt.toISOString(),
    updatedBy: user ?? null,
    linkNorms: norms.map((r) => r.n),
  };
}

/** The message that brings the team index in step with space page `pageId` of this object. */
export async function pageMessage(db: Db, spaceId: string, pageId: string): Promise<IndexMessage> {
  const page = await indexedPageOf(db, pageId);
  return page ? { kind: 'wiki.page', page } : { kind: 'wiki.pageGone', spaceId, pageId };
}

async function putPage(db: Db, p: IndexedPage): Promise<void> {
  const row = {
    spaceId: p.spaceId,
    kind: p.kind,
    title: p.title,
    titleNorm: normTitle(p.title),
    aliases: p.aliases,
    sessionId: p.sessionId,
    revision: p.revision,
    updatedAt: new Date(p.updatedAt),
    updatedBy: p.updatedBy?.id ?? null,
  };
  await db
    .insert(wikiIndexPages)
    .values({ id: p.id, ...row })
    .onConflictDoUpdate({ target: wikiIndexPages.id, set: row });
  if (p.updatedBy)
    await db
      .insert(wikiUsers)
      .values(p.updatedBy)
      .onConflictDoUpdate({ target: wikiUsers.id, set: { name: p.updatedBy.name } });
  await db.delete(wikiIndexLinks).where(eq(wikiIndexLinks.fromPageId, p.id));
  await insertBatched(
    db,
    wikiIndexLinks,
    [...new Set(p.linkNorms)].map((targetNorm) => ({ fromPageId: p.id, targetNorm })),
  );
}

async function dropPages(db: Db, ids: string[]): Promise<void> {
  for (const batch of chunks(ids, 90)) {
    await db.delete(wikiIndexLinks).where(inArray(wikiIndexLinks.fromPageId, batch));
    await db.delete(wikiIndexPages).where(inArray(wikiIndexPages.id, batch));
  }
}

/**
 * Apply one index message in the team object. Idempotent: a page message replaces the page's
 * rows; `wiki.resyncDone` drops the space's rows whose page the space no longer has.
 */
export async function applyIndexMessage(db: Db, m: IndexMessage): Promise<void> {
  switch (m.kind) {
    case 'wiki.page':
      return putPage(db, m.page);
    case 'wiki.pageGone':
      return dropPages(db, [m.pageId]);
    case 'wiki.resync':
      for (const p of m.pages) await putPage(db, p);
      return;
    case 'wiki.resyncDone': {
      const keep = new Set(m.pageIds);
      const held = await db
        .select({ id: wikiIndexPages.id })
        .from(wikiIndexPages)
        .where(eq(wikiIndexPages.spaceId, m.spaceId));
      return dropPages(
        db,
        held.map((r) => r.id).filter((id) => !keep.has(id)),
      );
    }
  }
}
