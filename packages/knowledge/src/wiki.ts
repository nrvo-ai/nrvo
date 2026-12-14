// Wiki pages: layers (a space's wiki or its team's), names and link resolution, the link and
// citation indexes, revisions and page reads. The ops are in ops/wiki.ts; everything outside the
// module's tables goes through the host (knowledgeHost()).

import {
  badRequest,
  type Ctx,
  changes,
  conflict,
  type DbOrTx,
  notFound,
  requireScope,
  users,
} from '@nrvo/kernel-pg';
import type { UserRef } from '@nrvo/kernel-pg/contract';
import { and, asc, desc, eq, inArray, isNull, ne, or, type SQL, sql } from 'drizzle-orm';
import { knowledgeConfig, knowledgeExtensions, knowledgeHost } from './config.ts';
import {
  normTitle,
  unresolvedShortCitations,
  type WikiPage,
  type WikiPageSummary,
  type WikiSavedCitations,
  wikiCitationSpans,
  wikiCitations,
  wikiLinkTargets,
} from './contract/index.ts';
import {
  wikiCitations as citations,
  wikiLinks as links,
  wikiPages as pages,
  wikiRevisions as revisions,
} from './schema.ts';
import { indexStudy, linkNorm } from './study.ts';

/** The hub line's target, as a Postgres regular expression (newline-sensitive). */
const HUB_LINE_RE = String.raw`(?n)^\*\*Hub:\*\*\s*\[\[([^][|#\n]+)`;
const SPACES_RE = String.raw`\s+`;
/** The title a page's hub line names (trimmed; null without one), as SQL: no body is loaded. */
export const hubLineSql = sql<
  string | null
>`btrim(substring(${pages.bodyMd} from ${HUB_LINE_RE}::text))`;
/** The same hub line in JavaScript. */
const HUB_LINE = /^\*\*Hub:\*\*\s*\[\[([^[\]|#\n]+)/m;
/** The title a page's `**Hub:** [[…]]` line names, trimmed; null without one. */
export const hubLineTitle = (bodyMd: string): string | null =>
  HUB_LINE.exec(bodyMd)?.[1]?.trim() ?? null;
/**
 * The normalized title (normTitle) a page's `**Hub:** [[…]]` line names, as SQL: the hub line is a
 * convention of variants with topic hubs (Study). Whitespace runs collapse to one space before
 * the ends are trimmed, as normTitle does. Evaluated per row, which a space's wiki is small
 * enough for.
 */
export const hubNorm = sql<
  string | null
>`lower(btrim(regexp_replace(substring(${pages.bodyMd} from ${HUB_LINE_RE}::text), ${SPACES_RE}::text, ' ', 'g')))`;

const PAGE_ID = /^wiki_[a-z0-9]+$/;

/**
 * wiki.list / wiki.search `hub`: the pages whose hub line names that hub — given as its pageId or
 * a title or alias of a page in the wiki (any of its names then matches), else as written.
 */
export async function hubCondition(ctx: Ctx, layer: Layer, hub: string): Promise<SQL> {
  const page = PAGE_ID.test(hub)
    ? (
        await ctx.db
          .select()
          .from(pages)
          .where(and(live, eq(pages.id, hub)))
      )[0]
    : await findByTitle(ctx, layer, hub, false);
  if (page) {
    const at = await layerOf(ctx.db, page);
    // A hub of another team is not found, whoever asks; another show of this team needs read.
    if (at.teamId !== layer.teamId) throw notFound('Hub page');
    if (!sameLayer(at, layer) && page.showId)
      await requireSpace(ctx, page.showId, 'read').catch(() => {
        throw notFound('Hub page');
      });
  }
  const names = page
    ? [page.titleNorm, ...page.aliases.map(normTitle)]
    : PAGE_ID.test(hub)
      ? []
      : [normTitle(hub)];
  if (!names.length) throw notFound('Hub page');
  return inArray(hubNorm, [...new Set(names)]);
}

/** Users as records show them: name, else email. */
export async function userRefs(
  db: DbOrTx,
  ids: (string | null | undefined)[],
): Promise<Map<string, UserRef>> {
  const unique = [...new Set(ids.filter((x): x is string => Boolean(x)))];
  if (unique.length === 0) return new Map();
  const rows = await db
    .select({ id: users.id, name: users.name, email: users.email })
    .from(users)
    .where(inArray(users.id, unique));
  return new Map(rows.map((r) => [r.id, { id: r.id, name: r.name || r.email }]));
}

export type PageRow = typeof pages.$inferSelect;

/** Deleted pages are kept (with their revisions) for undo, but are invisible everywhere else. */
export const live = isNull(pages.deletedAt);

export { normTitle };

/**
 * Which wiki a page lives in: a show's (showId set; teamId is the show's team) or the team's shared
 * wiki (showId null). A show page's [[links]] resolve to its show's pages first, then the team's;
 * a team page's to team pages, then to pages of the team's shows for names only one show uses.
 */
export interface Layer {
  showId: string | null;
  teamId: string;
}

export const sameLayer = (a: Layer, b: Layer) => a.showId === b.showId && a.teamId === b.teamId;

/** Live pages of exactly this layer (a show's own pages, or the team's). */
export const inLayer = (layer: Layer) =>
  layer.showId
    ? eq(pages.showId, layer.showId)
    : and(isNull(pages.showId), eq(pages.teamId, layer.teamId));

/** The layer of a stored page. */
export async function layerOf(
  db: Ctx['db'],
  row: Pick<PageRow, 'showId' | 'teamId'>,
): Promise<Layer> {
  if (row.teamId) return { showId: null, teamId: row.teamId };
  const teamId = await knowledgeHost().spaceTeam(db, row.showId!);
  if (!teamId) throw notFound('Show');
  return { showId: row.showId, teamId };
}

/** Require access to a space (AutoLogger: show); returns its team. */
export async function requireSpace(
  ctx: Ctx,
  spaceId: string,
  need: 'read' | 'write' | 'manage',
): Promise<{ teamId: string }> {
  const { info } = await requireScope(
    ctx,
    { kind: knowledgeConfig().scopes.space, id: spaceId },
    need,
  );
  // A write holds the space until commit, so it cannot leave a page in a space deleted
  // meanwhile; a delete that committed first answers not_found.
  if (need !== 'read' && !(await knowledgeHost().lockSpace(ctx.db, spaceId)))
    throw notFound('Show');
  return { teamId: info.teamId };
}

/** Require access to a source (AutoLogger: session); returns its space and team. */
export async function requireSource(
  ctx: Ctx,
  sourceId: string,
  need: 'read' | 'write',
): Promise<{ showId: string; teamId: string }> {
  const { info } = await requireScope(
    ctx,
    { kind: knowledgeConfig().scopes.source, id: sourceId },
    need,
  );
  return { showId: info.parent?.id ?? '', teamId: info.teamId };
}

/** Every team member reads and writes the team's shared wiki. */
export async function requireTeamMember(ctx: Ctx, teamId: string): Promise<void> {
  await requireScope(ctx, { kind: knowledgeConfig().scopes.team, id: teamId }, 'read');
}

/**
 * Check access to a wiki given as { showId } or { teamId } and return its layer. A show wiki
 * needs show access; the team wiki is read and written by every team member.
 */
export async function requireLayer(
  ctx: Ctx,
  scope: { showId?: string | null; teamId?: string | null },
  need: 'read' | 'write',
): Promise<Layer> {
  if (scope.showId) {
    const { teamId } = await requireSpace(ctx, scope.showId, need);
    return { showId: scope.showId, teamId };
  }
  if (!scope.teamId) throw badRequest('Give showId or teamId.');
  await requireTeamMember(ctx, scope.teamId);
  return { showId: null, teamId: scope.teamId };
}

/** Normalised title or alias → page id over the given pages (titles win over aliases). */
export function namesOf(
  rows: { id: string; title: string; aliases: string[] }[],
): Map<string, string> {
  const byName = new Map<string, string>();
  for (const r of rows) byName.set(normTitle(r.title), r.id);
  for (const r of rows)
    for (const a of r.aliases) if (!byName.has(normTitle(a))) byName.set(normTitle(a), r.id);
  return byName;
}

export async function summaries(ctx: Ctx, rows: PageRow[]): Promise<WikiPageSummary[]> {
  const users = await userRefs(
    ctx.db,
    rows.map((r) => r.updatedBy),
  );
  return rows.map((r) => ({
    id: r.id,
    showId: r.showId,
    teamId: r.teamId,
    kind: r.kind,
    title: r.title,
    aliases: r.aliases,
    sessionId: r.sessionId,
    revision: r.revision,
    updatedAt: r.updatedAt.toISOString(),
    updatedBy: r.updatedBy ? (users.get(r.updatedBy) ?? null) : null,
  }));
}

/**
 * Every title and alias a [[link]] on a page of this layer can name (normalised like the web's
 * link resolver) → the page id it resolves to. In a show: the show's pages, then the team's for
 * names the show doesn't use. On a team page: the team's pages, then pages of the team's shows for
 * names exactly one show uses (a show hub, a recap, a bit), so the team wiki can link down; a name
 * two shows use is ambiguous and stays unresolved. Titles win over aliases within each wiki. With
 * `own`, only the layer's own pages (for title lookups and clashes).
 */
export async function wikiNames(
  db: Ctx['db'],
  layer: Layer,
  own = false,
  /** When given, other shows' pages resolve only for shows this actor can read. */
  reader?: Ctx,
): Promise<Map<string, string>> {
  const teamLayer: Layer = { showId: null, teamId: layer.teamId };
  const select = (l: Layer) =>
    db
      .select({ id: pages.id, title: pages.title, aliases: pages.aliases })
      .from(pages)
      .where(and(live, inLayer(l)));
  const mine = namesOf(await select(layer));
  if (own) return mine;
  // Below the layer's own names: the team wiki's (for a show), then names exactly one show of the
  // team uses — a team page links down to a show page, a show page across to another show's.
  const across = await teamShowNames(db, layer.teamId, reader);
  if (!layer.showId) return new Map([...across, ...mine]);
  return new Map([...across, ...namesOf(await select(teamLayer)), ...mine]);
}

/**
 * The names of the team's show pages that a team page's [[links]] reach (and a show page's, across
 * to another show): per show its titles and aliases (titles first), keeping only names that
 * resolve in exactly one show. Uniqueness counts every show; with `reader`, names of shows that
 * actor cannot read are then left out, so a link never reveals a page they can't see.
 */
export async function teamShowNames(
  db: Ctx['db'],
  teamId: string,
  reader?: Ctx,
): Promise<Map<string, string>> {
  const rows = await db
    .select({ id: pages.id, showId: pages.showId, title: pages.title, aliases: pages.aliases })
    .from(pages)
    .where(and(live, inArray(pages.showId, await knowledgeHost().teamSpaces(db, teamId))));
  const byShow = new Map<string, typeof rows>();
  for (const r of rows) byShow.set(r.showId!, [...(byShow.get(r.showId!) ?? []), r]);
  const found = new Map<string, string | null>();
  for (const list of byShow.values())
    for (const [n, id] of namesOf(list)) found.set(n, found.has(n) ? null : id);
  let readable: Set<string> | undefined;
  if (reader) readable = new Set(await knowledgeHost().readableSpaces(reader, teamId));
  const showOf = new Map(rows.map((r) => [r.id, r.showId!]));
  return new Map(
    [...found].filter(
      (e): e is [string, string] => e[1] !== null && (!readable || readable.has(showOf.get(e[1])!)),
    ),
  );
}

/**
 * The names under which pages of OTHER shows of the team reach show page `pageId` of `layer`:
 * names only its show uses that the team wiki doesn't take (team pages win a name).
 */
export async function crossShowNames(
  db: Ctx['db'],
  layer: Layer,
  pageId: string,
): Promise<string[]> {
  const across = await teamShowNames(db, layer.teamId);
  const team = await wikiNames(db, { showId: null, teamId: layer.teamId }, true);
  return [...across].filter(([n, id]) => id === pageId && !team.has(n)).map(([n]) => n);
}

/**
 * Re-index a page's [[links]] and session citations from its body. Every write of `bodyMd` calls
 * this (upsert, patch, restore, undo); a soft delete keeps the rows, which readers skip by joining
 * live pages. `sessionId` is the page's own session, which short citations (`[label](@1664-1760)`)
 * resolve to.
 */
export async function indexWikiLinks(
  db: Ctx['db'],
  pageId: string,
  bodyMd: string,
  sessionId?: string | null,
) {
  await db.delete(links).where(eq(links.fromPageId, pageId));
  const ext = knowledgeExtensions();
  let targets = wikiLinkTargets(bodyMd);
  // Study: `[[Page#claim-3]]` links the page; one row per page however many claims it links.
  if (ext) {
    const seen = new Set<string>();
    targets = targets.filter((t) => !seen.has(linkNorm(t)) && seen.add(linkNorm(t)));
  }
  if (targets.length)
    await db.insert(links).values(
      targets.map((target, i) => ({
        fromPageId: pageId,
        targetNorm: ext ? linkNorm(target) : normTitle(target),
        target,
        ord: i + 1,
      })),
    );
  await db.delete(citations).where(eq(citations.fromPageId, pageId));
  const cites = wikiCitations(bodyMd, sessionId);
  if (cites.length)
    await db.insert(citations).values(
      cites.map((c, i) => ({
        fromPageId: pageId,
        ord: i + 1,
        sessionId: c.sessionId,
        startSec: c.startSec,
        endSec: c.endSec ?? null,
        label: c.label,
      })),
    );
  if (ext) await indexStudy(db, pageId);
}

/** Reject short citations without a session (`[label](@1664-1760)`) on a page that has none. */
export function checkShortCitations(bodyMd: string, sessionId: string | null) {
  const bad = unresolvedShortCitations(bodyMd, sessionId);
  if (bad.length)
    throw badRequest(
      `${bad.slice(0, 3).join(', ')}${bad.length > 3 ? ` and ${bad.length - 3} more` : ''}: short citations without a session id only work on a page with a sessionId; write [label](@<sessionId>:<startSec>-<endSec>) here.`,
    );
}

/** `<show code>-<episode>`, e.g. `HH-28`: a session named by its show's code and episode number. */
export const EPISODE_REF = /^([A-Za-z0-9]{1,16})-([0-9]{1,6})$/;

/**
 * The body with short citations that name a session by show code and episode
 * (`[label](@HH-28:3173-3228)`) rewritten to its session id (`@ses_…:3173-3228`), when exactly one
 * session of the team's shows has that code and episode number; other refs are left as written
 * (and reported as unknown_session).
 */
export async function resolveEpisodeRefs(
  ctx: Ctx,
  layer: Layer,
  bodyMd: string,
  pageSessionId: string | null,
): Promise<{ bodyMd: string; refs: NonNullable<WikiSavedCitations['episodeRefs']> }> {
  const spans = wikiCitationSpans(bodyMd, pageSessionId).filter((c) =>
    EPISODE_REF.test(c.sessionId),
  );
  if (!spans.length) return { bodyMd, refs: [] };
  const byRef = await episodeRefIds(ctx, layer.teamId);
  const resolved = new Map<string, string>();
  let out = bodyMd;
  for (const c of [...spans].reverse()) {
    const [, code, ep] = EPISODE_REF.exec(c.sessionId)!;
    const id = byRef.get(`${code!.toUpperCase()}-${Number(ep)}`);
    if (!id) continue;
    resolved.set(c.sessionId, id);
    // The ref is the link target, after any label text that might repeat it.
    const span = out.slice(c.start, c.end);
    const at = span.lastIndexOf(`@${c.sessionId}:`);
    const written = `${span.slice(0, at)}@${id}:${span.slice(at + c.sessionId.length + 2)}`;
    out = out.slice(0, c.start) + written + out.slice(c.end);
  }
  return {
    bodyMd: out,
    refs: [...resolved].reverse().map(([ref, sessionId]) => ({ ref, sessionId })),
  };
}

/**
 * `CODE-EPISODE` (code upper-cased, episode without leading zeros) → session id, over the sessions
 * of the team's shows the actor can read; null when two sessions share it.
 */
export function episodeRefIds(ctx: Ctx, teamId: string): Promise<Map<string, string | null>> {
  return knowledgeHost().sourceRefs(ctx, teamId);
}

/**
 * Index the links and citations of pages written before those indexes existed: pages (live or
 * deleted) whose body contains `[[` but that have no wiki_links rows, or contains `/sessions/` but
 * have no wiki_citations rows. Runs at API startup; idempotent, and one query when nothing is
 * pending. Uses the shared JS parsers so the index matches what the ops write (a SQL regex port
 * would differ on Unicode whitespace and case). Pages whose markers yield nothing (e.g. only
 * inside code) stay without rows and are re-read on each run, which is harmless.
 * Returns how many pages got rows.
 */
export async function backfillWikiLinks(db: DbOrTx, batchSize = 200): Promise<number> {
  let after = '';
  let indexed = 0;
  for (;;) {
    const batch = await db.transaction(async (tx) => {
      // Re-checked inside the transaction (and locked), so a page an op indexes meanwhile is skipped.
      const rows = await tx
        .select({ id: pages.id, bodyMd: pages.bodyMd, sessionId: pages.sessionId })
        .from(pages)
        .where(
          and(
            sql`${pages.id} > ${after}`,
            or(
              sql`${pages.bodyMd} like '%[[%' and not exists (select 1 from ${links} where ${links.fromPageId} = ${pages.id})`,
              sql`${pages.bodyMd} like '%/sessions/%' and not exists (select 1 from ${citations} where ${citations.fromPageId} = ${pages.id})`,
            ),
          ),
        )
        .orderBy(asc(pages.id))
        .limit(batchSize)
        .for('update');
      for (const r of rows) {
        await indexWikiLinks(tx, r.id, r.bodyMd, r.sessionId);
        if (wikiLinkTargets(r.bodyMd).length || wikiCitations(r.bodyMd, r.sessionId).length)
          indexed++;
      }
      return rows;
    });
    if (batch.length < batchSize) return indexed;
    after = batch[batch.length - 1]!.id;
  }
}

/** The [[link]] targets of a body that name no live page it can link (as written). */
export async function unresolvedTargets(
  db: Ctx['db'],
  layer: Layer,
  bodyMd: string,
  reader?: Ctx,
): Promise<string[]> {
  const targets = wikiLinkTargets(bodyMd);
  if (!targets.length) return [];
  const byName = await wikiNames(db, layer, false, reader);
  return targets.filter((t) => !byName.has(linkNorm(t)));
}

/** First paragraph of a body, skipping headings, capped at 400 characters. */
/**
 * A metadata line, which a summary skips like a heading (#430): it starts with a bold label,
 * e.g. `**Show:** Your Mom's House · **Host:** …` or `- **Date:** 2024-03-01`.
 */
export const METADATA_LINE = /^\s*(?:[-*+]\s+)?(\*\*|__)[^*_\n]{1,40}?(?::\1|\1\s*:)/;

export function firstParagraph(bodyMd: string): string {
  for (const block of bodyMd.split(/\n\s*\n/)) {
    const text = block
      .split('\n')
      .filter(
        (l) => !/^\s*#/.test(l) && !METADATA_LINE.test(l) && !/^\s*(?:-{3,}|\*{3,})\s*$/.test(l),
      )
      .join(' ')
      .replace(/<!--[\s\S]*?-->/g, '')
      .trim();
    if (text) return text.length > 400 ? `${text.slice(0, 399)}…` : text;
  }
  return '';
}

/** At most this many backlinks are listed on a page; backlinkCount has the full number. */
export const BACKLINK_LIMIT = 50;

export async function fullPage(
  ctx: Ctx,
  row: PageRow,
  opts: { backlinks?: boolean } = {},
): Promise<WikiPage> {
  const [summary] = await summaries(ctx, [row]);
  const linking = await linkingTo(ctx, row);
  if (!linking) return { ...summary!, bodyMd: row.bodyMd, backlinks: [], backlinkCount: 0 };
  const where = and(live, linking);
  const backlinks =
    opts.backlinks === false
      ? []
      : await ctx.db
          .select({ id: pages.id, title: pages.title, kind: pages.kind, showId: pages.showId })
          .from(pages)
          .where(where)
          .orderBy(asc(pages.title), asc(pages.id))
          .limit(BACKLINK_LIMIT);
  const [{ count } = { count: 0 }] = await ctx.db
    .select({ count: sql<number>`count(*)::int` })
    .from(pages)
    .where(where);
  return { ...summary!, bodyMd: row.bodyMd, backlinks, backlinkCount: count };
}

/**
 * Condition on `pages` for the live pages whose [[links]] resolve to `row` (itself excluded), from
 * the link index; undefined when nothing links it. Links resolve as in the renderer and
 * wiki.lint: by normTitle, titles winning over aliases — resolved here, at read time, so renames
 * and alias changes need no reindex. A show page is linked from its show, from team pages, and
 * from pages of the team's other shows the actor can read by a name only its show uses. A team page is
 * linked from team pages and from pages of the team's shows (those the actor can read) whose show
 * has no page of that name itself.
 */
export async function linkingTo(ctx: Ctx, row: PageRow): Promise<SQL | undefined> {
  const layer = await layerOf(ctx.db, row);
  const byName = await wikiNames(ctx.db, layer);
  const names = [...byName].filter(([, id]) => id === row.id).map(([n]) => n);
  if (!names.length) return undefined;
  const linkers = ctx.db
    .select({ id: links.fromPageId })
    .from(links)
    .where(inArray(links.targetNorm, names));
  if (layer.showId) {
    // Team pages link down to a show page by a name the team wiki doesn't take and no other show uses.
    const fromTeam = [...(await wikiNames(ctx.db, { showId: null, teamId: layer.teamId }))]
      .filter(([, id]) => id === row.id)
      .map(([n]) => n);
    const across = await crossShowNames(ctx.db, layer, row.id);
    const readable = across.length ? await knowledgeHost().readableSpaces(ctx, layer.teamId) : [];
    return and(
      ne(pages.id, row.id),
      or(
        and(eq(pages.showId, layer.showId), inArray(pages.id, linkers)),
        across.length
          ? and(
              ne(pages.showId, layer.showId),
              inArray(pages.showId, readable),
              inArray(
                pages.id,
                ctx.db
                  .select({ id: links.fromPageId })
                  .from(links)
                  .where(inArray(links.targetNorm, across)),
              ),
            )
          : undefined,
        fromTeam.length
          ? and(
              isNull(pages.showId),
              eq(pages.teamId, layer.teamId),
              inArray(
                pages.id,
                ctx.db
                  .select({ id: links.fromPageId })
                  .from(links)
                  .where(inArray(links.targetNorm, fromTeam)),
              ),
            )
          : undefined,
      ),
    );
  }
  const fromShows = await ctx.db
    .select({ id: pages.id, showId: pages.showId, norm: links.targetNorm })
    .from(links)
    .innerJoin(pages, eq(pages.id, links.fromPageId))
    .where(
      and(
        live,
        inArray(pages.showId, await knowledgeHost().readableSpaces(ctx, layer.teamId)),
        inArray(links.targetNorm, names),
      ),
    );
  const shadowed = await shadowedNames(ctx.db, [...new Set(fromShows.map((r) => r.showId!))]);
  const ids = [
    ...new Set(fromShows.filter((r) => !shadowed.get(r.showId!)?.has(r.norm)).map((r) => r.id)),
  ];
  return and(
    ne(pages.id, row.id),
    or(
      and(isNull(pages.showId), eq(pages.teamId, layer.teamId), inArray(pages.id, linkers)),
      ids.length ? inArray(pages.id, ids) : undefined,
    ),
  );
}

/** Per show: the names its own pages take, which hide team pages of those names in its links. */
export async function shadowedNames(
  db: Ctx['db'],
  showIds: string[],
): Promise<Map<string, Set<string>>> {
  const out = new Map<string, Set<string>>();
  if (!showIds.length) return out;
  for (const p of await db
    .select({ showId: pages.showId, title: pages.title, aliases: pages.aliases })
    .from(pages)
    .where(and(live, inArray(pages.showId, showIds)))) {
    const set = out.get(p.showId!) ?? new Set<string>();
    set.add(normTitle(p.title));
    for (const a of p.aliases) set.add(normTitle(a));
    out.set(p.showId!, set);
  }
  return out;
}

export async function loadPage(ctx: Ctx, pageId: string, need: 'read' | 'write') {
  const [row] = await ctx.db
    .select()
    .from(pages)
    .where(and(eq(pages.id, pageId), live));
  if (!row) throw notFound('Wiki page');
  if (row.showId) await requireSpace(ctx, row.showId, need);
  else await requireTeamMember(ctx, row.teamId!);
  return row;
}

export async function addRevision(ctx: Ctx, row: PageRow) {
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
export async function nextRevision(ctx: Ctx, row: PageRow): Promise<number> {
  const [r] = await ctx.db
    .select({ max: sql<number | null>`max(${revisions.revision})` })
    .from(revisions)
    .where(eq(revisions.pageId, row.id));
  return Math.max(row.revision, r?.max ?? 0) + 1;
}

/**
 * With `baseRevision` (the revision an edit started from), lock the page row for the rest of the
 * transaction and fail with conflict — naming the current revision and its last change — when the
 * page has moved on since. Returns the locked, current row to save over.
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
    .where(and(eq(pages.id, row.id), live))
    .for('update');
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

/**
 * Find a live page by title or alias (normTitle): with `own`, among the layer's own pages; else
 * resolved like a [[link]] on a page of the layer (a show's pages, then the team's).
 */
export async function findByTitle(
  ctx: Ctx,
  layer: Layer,
  title: string,
  own = true,
): Promise<PageRow | undefined> {
  const id = (await wikiNames(ctx.db, layer, own, ctx)).get(normTitle(title));
  if (!id) return undefined;
  const [row] = await ctx.db
    .select()
    .from(pages)
    .where(and(live, eq(pages.id, id)));
  return row;
}

/**
 * How the change log undoes a wiki page write (the variant registers it under `wiki_page` with
 * registerChangeEntity): pages are soft-deleted, and a restored body re-indexes its links and
 * citations.
 */
export const wikiPageChangeEntity = {
  table: pages,
  softDelete: true,
  reindex: (db: Ctx['db'], row: Record<string, unknown>) =>
    indexWikiLinks(db, row.id as string, row.bodyMd as string, row.sessionId as string | null),
} as const;
