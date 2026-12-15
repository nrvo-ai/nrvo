// Layers, ids, access, names, the link/citation indexes, revisions and page reads of the knowledge
// module on Workers (the Postgres module's ../wiki.ts). A layer is a space's wiki (showId set) or
// its team's shared wiki (showId null); each lives in its own object (a space object or the team
// object), so an op only ever touches the layer its object holds. What it needs of the team comes
// from a TeamView its `prepare` fetched (teamSide), never from a call inside the transaction.

import {
  type Actor,
  badRequest,
  type Ctx,
  changes,
  conflict,
  type Db,
  homeOfId,
  newScopedId,
  notFound,
  type ObjectRef,
  type ScopeCtx,
} from '@nrvo/kernel';
import { and, asc, desc, eq, inArray, isNull, ne, sql } from 'drizzle-orm';
import {
  normTitle,
  plainText,
  unresolvedShortCitations,
  type WikiPage,
  type WikiPageSummary,
  wikiCitations,
  wikiLinkTargets,
} from '../contract/index.ts';
import { pageSections } from '../sections.ts';
import { BACKLINK_LIMIT } from '../wikiText.ts';
import { knowledgeWorkerConfig, knowledgeWorkerExtensions, knowledgeWorkerHost } from './config.ts';
import { wikiSectionsFts as sectionsFts } from './ftsTables.ts';
import { layerNames, linkNormOf, type NamedPage, namesOf, uniqueAcross } from './names.ts';
import { chunks, insertBatched } from './rows.ts';
import {
  wikiCitations as citations,
  wikiIndexLinks as indexLinks,
  wikiIndexPages as indexPages,
  wikiLinks as links,
  type PageRow,
  wikiPages as pages,
  wikiRevisions as revisions,
  wikiUsers,
} from './schema.ts';
import { hitDetails, hubNamesHere, rankPages } from './search.ts';
import { indexStudy } from './study.ts';
import {
  type BacklinkRef,
  EMPTY_TEAM_VIEW,
  type TeamPageRef,
  type TeamView,
  type TeamViewQuery,
} from './view.ts';

export type { PageRow };

/** Deleted pages are kept (with their revisions) for undo, but are invisible everywhere else. */
export const live = isNull(pages.deletedAt);

/**
 * The start of a page's first `**Hub:**` line (at the body's start or after a newline, as
 * HUB_LINE's `^` with the m flag), 600 characters of it, or null: hubLineTitle reads the title
 * from it. SQLite has no regular expressions; this keeps whole bodies out of the read.
 */
export const hubSnippetSql = sql<string | null>`case
  when substr(${pages.bodyMd}, 1, 8) = '**Hub:**' then substr(${pages.bodyMd}, 1, 600)
  when instr(${pages.bodyMd}, char(10) || '**Hub:**') > 0
    then substr(${pages.bodyMd}, instr(${pages.bodyMd}, char(10) || '**Hub:**') + 1, 600)
  else null end`;

export interface Layer {
  showId: string | null;
  teamId: string;
}

/** The object that holds a layer: its space's object, or its team's. */
export function layerRef(layer: Layer): ObjectRef {
  const { scopes } = knowledgeWorkerConfig();
  return layer.showId
    ? { kind: scopes.space, id: layer.showId }
    : { kind: scopes.team, id: layer.teamId };
}

/** The object an op on a wiki given as { showId } or { teamId } runs in. */
export function layerHome(scope: { showId?: string | null; teamId?: string | null }): ObjectRef {
  const { scopes } = knowledgeWorkerConfig();
  if (scope.showId) return { kind: scopes.space, id: scope.showId };
  if (scope.teamId) return { kind: scopes.team, id: scope.teamId };
  throw badRequest('Give showId or teamId.');
}

/** A new page id that names its layer's object (`wiki_<kind>.<id>.<random>`). */
export const newPageId = (layer: Layer): string => newScopedId('wiki', layerRef(layer));

/** The object a page id names; any other id is not found. */
export function pageHome(pageId: string): ObjectRef {
  const home = homeOfId(pageId);
  const { scopes } = knowledgeWorkerConfig();
  if (!home || (home.kind !== scopes.space && home.kind !== scopes.team))
    throw notFound('Wiki page');
  return home;
}

/**
 * Check access to a wiki given as { showId } or { teamId } and return its layer. A space wiki
 * needs space access; the team wiki is read and written by every team member.
 */
export async function requireLayer(
  ctx: ScopeCtx,
  scope: { showId?: string | null; teamId?: string | null },
  need: 'read' | 'write',
): Promise<Layer> {
  const host = knowledgeWorkerHost();
  if (scope.showId) {
    const { teamId } = await host.requireSpace(ctx, scope.showId, need);
    return { showId: scope.showId, teamId };
  }
  if (!scope.teamId) throw badRequest('Give showId or teamId.');
  await host.requireTeamMember(ctx, scope.teamId);
  return { showId: null, teamId: scope.teamId };
}

/** The layer a stored page of this object belongs to. */
export function layerOf(row: Pick<PageRow, 'showId' | 'teamId'>, teamId: string): Layer {
  return row.showId
    ? { showId: row.showId, teamId }
    : { showId: null, teamId: row.teamId ?? teamId };
}

export const sameLayer = (a: Layer, b: Layer) => a.showId === b.showId && a.teamId === b.teamId;

/** Live pages of exactly this layer (a space's own pages, or the team's). */
export const inLayer = (layer: Layer) =>
  layer.showId
    ? eq(pages.showId, layer.showId)
    : and(isNull(pages.showId), eq(pages.teamId, layer.teamId));

/** A live page of this object by id, with access checked; not_found otherwise. */
export async function loadPage(
  ctx: ScopeCtx,
  pageId: string,
  need: 'read' | 'write',
): Promise<{ row: PageRow; layer: Layer }> {
  const [row] = await ctx.db
    .select()
    .from(pages)
    .where(and(eq(pages.id, pageId), live));
  if (!row) throw notFound('Wiki page');
  const layer = await requireLayer(
    ctx,
    row.showId ? { showId: row.showId } : { teamId: row.teamId },
    need,
  );
  return { row, layer };
}

// ── Names ────────────────────────────────────────────────────────────────

/** The normalised target a [[link]] resolves by (with Study's extensions `Page#claim-3` → `page`). */
export const linkNorm = (target: string): string =>
  linkNormOf(target, Boolean(knowledgeWorkerExtensions()));

/** The distinct normalised link targets of some bodies. */
export const linkNormsOf = (...bodies: string[]): string[] => [
  ...new Set(bodies.flatMap((b) => wikiLinkTargets(b).map(linkNorm))),
];

/** Names (titles, then aliases) of the live pages of this layer → page id. */
export async function ownNames(db: Db, layer: Layer): Promise<Map<string, string>> {
  return namesOf(
    await db
      .select({ id: pages.id, title: pages.title, aliases: pages.aliases })
      .from(pages)
      .where(and(live, inLayer(layer))),
  );
}

/**
 * The team side of a layer's names, for the names asked: from the TeamView `prepare` fetched in
 * a space object, or (a team page) from the team object's own pages and index.
 */
export interface TeamSide {
  teamNames: Map<string, string>;
  acrossNames: Map<string, string>;
  view: TeamView;
}

export function teamSide(prepared: TeamView | undefined): TeamSide {
  const view = prepared ?? EMPTY_TEAM_VIEW;
  return {
    teamNames: new Map(Object.entries(view.teamNames)),
    acrossNames: new Map(Object.entries(view.acrossNames)),
    view,
  };
}

/** Every name a link on a page of this layer can use (of the names the TeamView was asked). */
export async function wikiNames(
  db: Db,
  layer: Layer,
  side: TeamSide,
): Promise<Map<string, string>> {
  return layerNames({
    own: await ownNames(db, layer),
    team: side.teamNames,
    across: side.acrossNames,
    isTeam: !layer.showId,
  });
}

/** The [[link]] targets of a body that name no page it can link (as written). */
export async function unresolvedTargets(
  db: Db,
  layer: Layer,
  bodyMd: string,
  side: TeamSide,
): Promise<string[]> {
  const targets = wikiLinkTargets(bodyMd);
  if (!targets.length) return [];
  const byName = await wikiNames(db, layer, side);
  return targets.filter((t) => !byName.has(linkNorm(t)));
}

/**
 * For an op's `prepare`: what it needs of the team. In a space object, one RPC to the team object
 * (a team object down answers an empty view marked unreachable: the op goes on without it); in
 * the team object, read here.
 */
export async function prepareTeamView(
  ctx: ScopeCtx,
  layer: Layer,
  q: Omit<TeamViewQuery, 'spaceId'>,
): Promise<TeamView> {
  const query: TeamViewQuery = { spaceId: layer.showId, ...q };
  if (!layer.showId) return teamViewHere(ctx.db, layer.teamId, query);
  try {
    return await knowledgeWorkerHost().teamView(layer.teamId, query);
  } catch (e) {
    console.warn(`team ${layer.teamId} unreachable: ${(e as Error).message}`);
    return { ...EMPTY_TEAM_VIEW, unreachable: true };
  }
}

/** The team index's pages, by space (team objects). */
async function indexedBySpace(db: Db): Promise<Map<string, IndexRow[]>> {
  const bySpace = new Map<string, IndexRow[]>();
  for (const p of await db
    .select({
      id: indexPages.id,
      spaceId: indexPages.spaceId,
      kind: indexPages.kind,
      title: indexPages.title,
      aliases: indexPages.aliases,
    })
    .from(indexPages)) {
    const list = bySpace.get(p.spaceId) ?? [];
    list.push(p);
    bySpace.set(p.spaceId, list);
  }
  return bySpace;
}

interface IndexRow extends NamedPage {
  spaceId: string;
  kind: string;
}

/** The names under which `id` is reached in `byName` (a layer's names). */
export const namesTo = (byName: ReadonlyMap<string, string>, id: string): string[] =>
  [...byName].filter(([, to]) => to === id).map(([n]) => n);

/** Pages linking any of `norms`, by the linking page: team pages here and indexed space pages. */
async function linkersOf(
  db: Db,
  norms: string[],
): Promise<{ team: BacklinkRef[]; spaces: (BacklinkRef & { norm: string })[] }> {
  const team: BacklinkRef[] = [];
  const spaces: (BacklinkRef & { norm: string })[] = [];
  for (const batch of chunks(norms, 90)) {
    team.push(
      ...(await db
        .selectDistinct({
          id: pages.id,
          title: pages.title,
          kind: pages.kind,
          showId: pages.showId,
        })
        .from(links)
        .innerJoin(pages, eq(pages.id, links.fromPageId))
        .where(and(live, isNull(pages.showId), inArray(links.targetNorm, batch)))),
    );
    for (const r of await db
      .select({
        id: indexPages.id,
        title: indexPages.title,
        kind: indexPages.kind,
        showId: indexPages.spaceId,
        norm: indexLinks.targetNorm,
      })
      .from(indexLinks)
      .innerJoin(indexPages, eq(indexPages.id, indexLinks.fromPageId))
      .where(inArray(indexLinks.targetNorm, batch)))
      spaces.push(r);
  }
  return { team, spaces };
}

/** Of `norms`: those some live team page, or an indexed page outside `spaceId`, links. */
async function linkedOf(db: Db, norms: string[], spaceId: string): Promise<Set<string>> {
  const out = new Set<string>();
  for (const batch of chunks(norms, 90)) {
    for (const r of await db
      .selectDistinct({ norm: links.targetNorm })
      .from(links)
      .innerJoin(pages, eq(pages.id, links.fromPageId))
      .where(and(live, isNull(pages.showId), inArray(links.targetNorm, batch))))
      out.add(r.norm);
    for (const r of await db
      .selectDistinct({ norm: indexLinks.targetNorm })
      .from(indexLinks)
      .innerJoin(indexPages, eq(indexPages.id, indexLinks.fromPageId))
      .where(and(ne(indexPages.spaceId, spaceId), inArray(indexLinks.targetNorm, batch))))
      out.add(r.norm);
  }
  return out;
}

/**
 * The team pages some space page links (team objects): by a team name the linking page's space
 * has no page of its own for (wiki.lint's orphans of the team wiki).
 */
export async function teamPagesLinkedFromSpaces(db: Db, teamId: string): Promise<Set<string>> {
  const teamAll = await ownNames(db, { showId: null, teamId });
  const bySpace = await indexedBySpace(db);
  const shadowed = new Map(
    [...bySpace].map(([s, list]) => [s, new Set(namesOf(list).keys())] as const),
  );
  const { spaces } = await linkersOf(db, [...teamAll.keys()]);
  const out = new Set<string>();
  for (const p of spaces) if (!shadowed.get(p.showId!)?.has(p.norm)) out.add(teamAll.get(p.norm)!);
  return out;
}

const byTitle = (a: BacklinkRef, b: BacklinkRef) =>
  a.title.localeCompare(b.title) || a.id.localeCompare(b.id);

/** A TeamView read in the team object (wiki.teamView, and the team wiki's own ops). */
export async function teamViewHere(db: Db, teamId: string, q: TeamViewQuery): Promise<TeamView> {
  const team: Layer = { showId: null, teamId };
  const asked = new Set(q.names ?? []);
  const teamAll = await ownNames(db, team);
  const teamNames = Object.fromEntries([...teamAll].filter(([n]) => asked.has(n)));
  const bySpace = await indexedBySpace(db);
  const spaceOf = new Map([...bySpace].flatMap(([s, list]) => list.map((p) => [p.id, s] as const)));
  const across = uniqueAcross(bySpace);
  const acrossNames = Object.fromEntries(
    [...across].filter(([n, id]) => asked.has(n) && spaceOf.get(id) !== q.spaceId),
  );
  let teamPage: WikiPage | null = null;
  if (q.title) {
    const id = teamAll.get(normTitle(q.title));
    const [row] = id
      ? await db
          .select()
          .from(pages)
          .where(and(live, eq(pages.id, id)))
      : [];
    if (row)
      teamPage = {
        ...(await summaries(db, [row]))[0]!,
        bodyMd: row.bodyMd,
        backlinks: [],
        backlinkCount: 0,
      };
  }
  let backlinks: BacklinkRef[] = [];
  if (q.backlinksOf) {
    const { id, names } = q.backlinksOf;
    if (q.spaceId) {
      // A space page: reached from the team wiki and other spaces by a name only its space uses
      // that the team wiki doesn't take.
      const remote = names.filter((n) => across.get(n) === id && !teamAll.has(n));
      const l = await linkersOf(db, remote);
      backlinks = [...l.team, ...l.spaces.filter((p) => p.showId !== q.spaceId)];
    } else {
      // A team page (asked in the team object, which lists the team's own linking pages itself):
      // reached from each space without its own page of that name.
      const l = await linkersOf(db, names);
      const shadowed = new Map(
        [...bySpace].map(([s, list]) => [s, new Set(namesOf(list).keys())] as const),
      );
      backlinks = l.spaces.filter((p) => !shadowed.get(p.showId!)?.has(p.norm));
    }
    const seen = new Set<string>();
    backlinks = backlinks
      .filter((p) => p.id !== id && !seen.has(p.id) && seen.add(p.id))
      .map(({ id, title, kind, showId }) => ({ id, title, kind, showId }))
      .sort(byTitle);
  }
  const described: Record<string, TeamPageRef> = {};
  if (q.pageIds?.length) {
    for (const batch of chunks(q.pageIds, 90))
      for (const r of await db
        .select()
        .from(pages)
        .where(and(live, inArray(pages.id, batch))))
        described[r.id] = {
          id: r.id,
          showId: null,
          teamId: r.teamId,
          kind: r.kind,
          title: r.title,
          aliases: r.aliases,
          names: namesTo(teamAll, r.id),
        };
    const want = new Set(q.pageIds);
    for (const [spaceId, list] of bySpace)
      for (const p of list)
        if (want.has(p.id))
          described[p.id] = {
            id: p.id,
            showId: spaceId,
            teamId: null,
            kind: p.kind,
            title: p.title,
            aliases: p.aliases,
            names: namesTo(namesOf(list), p.id),
          };
  }
  let linkedNames: string[] = [];
  if (q.linkedNames?.length && q.spaceId) {
    // Names that reach the asking space from outside: one only its space uses, not taken by the
    // team wiki (as backlinks).
    const remote = q.linkedNames.filter((n) => {
      const id = across.get(n);
      return id !== undefined && spaceOf.get(id) === q.spaceId && !teamAll.has(n);
    });
    const linked = await linkedOf(db, remote, q.spaceId);
    linkedNames = remote.filter((n) => linked.has(n));
  }
  let search: TeamView['search'];
  if (q.search) {
    const { filter, hub } = q.search;
    let hubNames = filter.hubNames;
    if (hub)
      hubNames = (await hubNamesHere(db, team, hub)) ?? (homeOfId(hub) ? null : [normTitle(hub)]);
    // A hub page id no wiki here has: nothing (the asking space answers not_found).
    search =
      hub && !hubNames
        ? { hits: [], themes: [], hubNames: null }
        : { ...(await rankPages(db, team, { ...filter, hubNames })), hubNames };
  }
  const searchDetails = q.searchDetails
    ? await hitDetails(
        db,
        team,
        q.searchDetails.ids,
        q.searchDetails.words,
        q.searchDetails.themeKind,
      )
    : undefined;
  return {
    ...EMPTY_TEAM_VIEW,
    teamNames,
    acrossNames,
    teamPage,
    linkedNames,
    ...(search ? { search } : {}),
    ...(searchDetails ? { searchDetails } : {}),
    backlinks: backlinks.slice(0, BACKLINK_LIMIT),
    backlinkCount: backlinks.length,
    pages: described,
  };
}

// ── Writers and summaries ────────────────────────────────────────────────

/** Remember the writer's name here (users live in the account object): summaries name them. */
export async function noteWriter(db: Db, actor: Actor): Promise<void> {
  const name = actor.user.name || actor.user.email;
  await db
    .insert(wikiUsers)
    .values({ id: actor.user.id, name })
    .onConflictDoUpdate({ target: wikiUsers.id, set: { name } });
}

/** Users as records show them, from the names writers left here. */
export async function userRefs(
  db: Db,
  ids: (string | null | undefined)[],
): Promise<Map<string, { id: string; name: string }>> {
  const unique = [...new Set(ids.filter((x): x is string => Boolean(x)))];
  const out = new Map<string, { id: string; name: string }>();
  for (const batch of chunks(unique, 90))
    for (const u of await db.select().from(wikiUsers).where(inArray(wikiUsers.id, batch)))
      out.set(u.id, u);
  return out;
}

export async function summaries(db: Db, rows: PageRow[]): Promise<WikiPageSummary[]> {
  const users = await userRefs(
    db,
    rows.map((r) => r.updatedBy),
  );
  return rows.map((r) => ({
    id: r.id,
    showId: r.showId,
    teamId: r.teamId,
    kind: r.kind as WikiPageSummary['kind'],
    title: r.title,
    aliases: r.aliases,
    sessionId: r.sessionId,
    revision: r.revision,
    updatedAt: r.updatedAt.toISOString(),
    updatedBy: r.updatedBy ? (users.get(r.updatedBy) ?? null) : null,
  }));
}

/**
 * A page whole, with the pages of this object linking it (by any name it has here). Links from
 * the team wiki and other spaces come from the team index (TeamView.backlinks) when given.
 */
export async function fullPage(
  db: Db,
  row: PageRow,
  layer: Layer,
  opts: { backlinks?: boolean; view?: TeamView } = {},
): Promise<WikiPage> {
  const [summary] = await summaries(db, [row]);
  const own = await ownNames(db, layer);
  const names = [...own].filter(([, id]) => id === row.id).map(([n]) => n);
  const local = names.length
    ? await db
        .selectDistinct({
          id: pages.id,
          title: pages.title,
          kind: pages.kind,
          showId: pages.showId,
        })
        .from(links)
        .innerJoin(pages, eq(pages.id, links.fromPageId))
        .where(and(live, ne(pages.id, row.id), inArray(links.targetNorm, names.slice(0, 90))))
        .orderBy(asc(pages.title), asc(pages.id))
    : [];
  const remote = opts.view?.backlinks ?? [];
  const all = [...local, ...remote].sort(
    (a, b) => a.title.localeCompare(b.title) || a.id.localeCompare(b.id),
  );
  return {
    ...summary!,
    bodyMd: row.bodyMd,
    backlinks:
      opts.backlinks === false ? [] : (all.slice(0, BACKLINK_LIMIT) as WikiPage['backlinks']),
    backlinkCount: local.length + (opts.view?.backlinkCount ?? 0),
  };
}

// ── Indexes ──────────────────────────────────────────────────────────────

/**
 * Re-index a page's [[links]] and source citations from its body (and Study's document citations
 * and claims). Every write of `bodyMd` calls this (upsert, patch, restore, merge, undo); a soft
 * delete keeps the rows, which readers skip by joining live pages.
 */
export async function indexWikiLinks(
  db: Db,
  pageId: string,
  bodyMd: string,
  sessionId?: string | null,
): Promise<void> {
  await db.delete(links).where(eq(links.fromPageId, pageId));
  const ext = knowledgeWorkerExtensions();
  let targets = wikiLinkTargets(bodyMd);
  // Study: `[[Page#claim-3]]` links the page; one row per page however many claims it links.
  if (ext) {
    const seen = new Set<string>();
    targets = targets.filter((t) => !seen.has(linkNorm(t)) && seen.add(linkNorm(t)));
  }
  await insertBatched(
    db,
    links,
    targets.map((target, i) => ({
      fromPageId: pageId,
      targetNorm: linkNorm(target),
      target,
      ord: i + 1,
    })),
  );
  await db.delete(citations).where(eq(citations.fromPageId, pageId));
  await insertBatched(
    db,
    citations,
    wikiCitations(bodyMd, sessionId).map((c, i) => ({
      fromPageId: pageId,
      ord: i + 1,
      sessionId: c.sessionId,
      startSec: c.startSec,
      endSec: c.endSec ?? null,
      label: c.label,
    })),
  );
  await indexSections(db, pageId, bodyMd);
  if (ext) await indexStudy(db, pageId);
}

/** Characters of a section's text indexed at most (as Postgres ranks at most). */
const SECTION_MAX_CHARS = 20_000;

/** Re-index a page's sections for wiki.search (wiki_sections_fts). */
async function indexSections(db: Db, pageId: string, bodyMd: string): Promise<void> {
  await db.delete(sectionsFts).where(eq(sectionsFts.pageId, pageId));
  await insertBatched(
    db,
    sectionsFts,
    pageSections(bodyMd).map((sec, s) => ({
      trail: sec.trail.join(' > '),
      text: plainText(sec.markdown).slice(0, SECTION_MAX_CHARS),
      pageId,
      s,
    })),
  );
}

/** Reject short citations without a source (`[label](@1664-1760)`) on a page that has none. */
export function checkShortCitations(bodyMd: string, sessionId: string | null): void {
  const bad = unresolvedShortCitations(bodyMd, sessionId);
  if (bad.length)
    throw badRequest(
      `${bad.slice(0, 3).join(', ')}${bad.length > 3 ? ` and ${bad.length - 3} more` : ''}: short citations without a session id only work on a page with a sessionId; write [label](@<sessionId>:<startSec>-<endSec>) here.`,
    );
}

// ── Revisions ────────────────────────────────────────────────────────────

export async function addRevision(ctx: Ctx, row: PageRow): Promise<void> {
  await ctx.db.insert(revisions).values({
    pageId: row.id,
    revision: row.revision,
    title: row.title,
    kind: row.kind,
    bodyMd: row.bodyMd,
    aliases: row.aliases,
    authorId: ctx.actor.user.id,
    via: ctx.actor.via,
  });
}

/**
 * Next revision number for a page. Undo restores `pages.revision` to an older value but keeps the
 * revision rows, so the next one follows the highest stored revision, not the page's counter.
 */
export async function nextRevision(db: Db, row: PageRow): Promise<number> {
  const [r] = await db
    .select({ max: sql<number | null>`max(${revisions.revision})` })
    .from(revisions)
    .where(eq(revisions.pageId, row.id));
  return Math.max(row.revision, r?.max ?? 0) + 1;
}

/**
 * With `baseRevision` (the revision an edit started from), fail with conflict — naming the
 * current revision and its last change — when the page has moved on since. The object runs one
 * transaction at a time, so the row read is the row saved over.
 */
export async function lockAtRevision(
  ctx: Ctx,
  row: PageRow,
  baseRevision: number | undefined,
): Promise<PageRow> {
  if (baseRevision === undefined) return row;
  const [current] = await ctx.db
    .select()
    .from(pages)
    .where(and(eq(pages.id, row.id), live));
  if (!current) throw notFound('Wiki page');
  if (current.revision === baseRevision) return current;
  const [last] = await ctx.db
    .select({
      actorId: changes.actorId,
      via: changes.via,
      clientName: changes.clientName,
      at: changes.at,
    })
    .from(changes)
    .where(and(eq(changes.entity, 'wiki_page'), eq(changes.entityId, row.id)))
    .orderBy(desc(changes.at), desc(changes.id))
    .limit(1);
  const actorId = last?.actorId ?? current.updatedBy;
  const name = actorId ? (await userRefs(ctx.db, [actorId])).get(actorId)?.name : undefined;
  const by =
    last?.via === 'mcp'
      ? ` by ${last.clientName ?? 'an agent'}${name ? ` (acting for ${name})` : ''}`
      : name
        ? ` by ${name}`
        : '';
  // Agents get the time and what to do next; the web editor shows its own options.
  const at = (last?.at ?? current.updatedAt)?.toISOString();
  const agent = ctx.actor.via === 'mcp';
  throw conflict(
    `The page “${current.title}” changed since revision ${baseRevision}: it is now revision ${current.revision}, last changed${by}${agent && at ? ` at ${at}` : ''}. Nothing was saved.` +
      (agent
        ? ` Read it again (wiki_get), redo your edit on the current text and send baseRevision ${current.revision}.`
        : ''),
  );
}

/** A live page of this layer by title or alias (normTitle). */
export async function findByTitle(
  db: Db,
  layer: Layer,
  title: string,
): Promise<PageRow | undefined> {
  const id = (await ownNames(db, layer)).get(normTitle(title));
  if (!id) return undefined;
  const [row] = await db
    .select()
    .from(pages)
    .where(and(live, eq(pages.id, id)));
  return row;
}
