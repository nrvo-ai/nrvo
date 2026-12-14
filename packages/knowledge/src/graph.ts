// The knowledge graph of a space (AutoLogger: a show) or a team: a read-only projection of the
// wiki — pages with their [[links]], aliases and citations — over the scope's sources, into
// entities, relations and citation "moments" (clip-ready source ranges tagged with the entities
// they are about). Nothing here is stored. The variant's moment search builds on loadKnowledge.

import { type Ctx, notFound, teams } from '@nrvo/kernel-pg';
import { and, asc, eq, inArray, isNull, or } from 'drizzle-orm';
import { knowledgeHost } from './config.ts';
import {
  blockKind,
  claimTargets,
  type Moment,
  type MomentEntity,
  normTitle,
  plainText,
  shortCapsName,
  type WikiKind,
  wikiBlocks,
  wikiCitations,
} from './contract/index.ts';
import type { SourceInfo } from './host.ts';
import { wikiPages as pages } from './schema.ts';
import { requireSpace, requireTeamMember, teamShowNames } from './wiki.ts';

export interface SessionInfo {
  id: string;
  showId: string;
  title: string;
  episode: string;
  episodeDate: string | null;
  /** Episode date, or the creation instant — the same "sessionDate" search returns. */
  date: string;
  /** Position in episode order (episode number when every session has one, else date; then title). */
  order: number;
}

export interface PageInfo {
  id: string;
  /** Null for a team wiki page. */
  showId: string | null;
  title: string;
  kind: WikiKind;
  aliases: string[];
  bodyMd: string;
  sessionId: string | null;
  revision: number;
  updatedAt: string;
}

export interface Knowledge {
  /** The show of a show graph; null for a team graph (every show of the team the actor reads). */
  show: { id: string; name: string; code: string } | null;
  team: { id: string; name: string };
  /**
   * The scope's sessions, then (in a show graph) sessions of the team's other shows that the
   * show's own pages cite: those count only for citations, never for topics, events or lines.
   */
  sessions: Map<string, SessionInfo>;
  /** The scope's own sessions (every show's in a team graph): where topics, events and lines come from. */
  ownSessionIds: string[];
  /** The scope's show pages and the team wiki's pages. */
  pages: Map<string, PageInfo>;
  /**
   * Normalised title or alias → page id, for entity names given by the caller and found in free
   * text: in a show graph a show page wins over a team page; in a team graph a team page wins,
   * then the first show's. Titles win over aliases within a wiki.
   */
  names: Map<string, string>;
  /** Ids of citation moments that sit on a heading line. */
  headingIds: Set<string>;
  /**
   * The page a [[link]] on `from` names: on a show page its show's pages first, then the team
   * wiki's; on a team page the team wiki's, then a show page whose name only one show uses.
   */
  resolve(from: PageInfo, target: string): string | undefined;
  /**
   * Every citation of a session of this scope, as a moment (rank 0); in a show graph also the
   * show's own pages' citations of other shows' sessions of the team (that the actor can read).
   */
  citations: Moment[];
}

export const entityOf = (p: PageInfo): MomentEntity => ({
  pageId: p.id,
  title: p.title,
  kind: p.kind,
});

/** Normalised title or alias → page id over some pages (titles win over aliases). */
function namesOf(list: PageInfo[]): Map<string, string> {
  const names = new Map<string, string>();
  for (const p of list) names.set(normTitle(p.title), p.id);
  for (const p of list)
    for (const a of p.aliases) if (!names.has(normTitle(a))) names.set(normTitle(a), p.id);
  return names;
}

/**
 * Load a show graph ({ showId }: its sessions, its wiki and the team wiki) or a team graph
 * ({ teamId }: every show of the team the actor can read, their wikis and the team wiki).
 */
export async function loadKnowledge(
  ctx: Ctx,
  scope: { showId?: string; teamId?: string },
): Promise<Knowledge> {
  const host = knowledgeHost();
  let show: Knowledge['show'] = null;
  let teamId: string;
  let showIds: string[];
  if (scope.showId) {
    ({ teamId } = await requireSpace(ctx, scope.showId, 'read'));
    const space = await host.space(ctx, scope.showId);
    if (!space) throw notFound('Show');
    show = { id: space.id, name: space.name, code: space.code };
    showIds = [space.id];
  } else {
    teamId = scope.teamId!;
    await requireTeamMember(ctx, teamId);
    showIds = await host.readableSpaces(ctx, teamId);
  }
  const [team] = await ctx.db
    .select({ id: teams.id, name: teams.name })
    .from(teams)
    .where(eq(teams.id, teamId));
  if (!team) throw notFound('Team');
  const sessionRows = showIds.length ? await host.spaceSources(ctx, showIds) : [];
  const dated = (s: SourceInfo) => ({
    ...s,
    date: s.episodeDate ?? s.createdAt.toISOString().replace(/\.\d{3}Z$/, 'Z'),
  });
  const withDate = sessionRows.map(dated);
  // Episode numbers when every session has one (dates are often import dates), else the date.
  const numbered = show !== null && withDate.every((s) => /^\d+$/.test(s.episode.trim()));
  withDate.sort(
    (a, b) =>
      (numbered ? Number(a.episode) - Number(b.episode) : 0) ||
      a.date.localeCompare(b.date) ||
      a.title.localeCompare(b.title, undefined, { numeric: true }) ||
      a.id.localeCompare(b.id),
  );
  const info = (s: ReturnType<typeof dated>, i: number): [string, SessionInfo] => [
    s.id,
    {
      id: s.id,
      showId: s.showId,
      title: s.title,
      episode: s.episode,
      episodeDate: s.episodeDate,
      date: s.date,
      order: i,
    },
  ];
  const sessionMap = new Map<string, SessionInfo>(withDate.map(info));
  const ownSessionIds = [...sessionMap.keys()];

  const pageRows = await ctx.db
    .select()
    .from(pages)
    .where(
      and(
        isNull(pages.deletedAt),
        or(
          showIds.length ? inArray(pages.showId, showIds) : undefined,
          and(isNull(pages.showId), eq(pages.teamId, teamId)),
        ),
      ),
    )
    .orderBy(asc(pages.kind), asc(pages.title));
  const pageMap = new Map<string, PageInfo>(
    pageRows.map((p) => [
      p.id,
      {
        id: p.id,
        showId: p.showId,
        title: p.title,
        kind: p.kind,
        aliases: p.aliases,
        bodyMd: p.bodyMd,
        sessionId: p.sessionId,
        revision: p.revision,
        updatedAt: p.updatedAt.toISOString(),
      },
    ]),
  );
  if (show) {
    // The show's own pages may cite sessions of the team's other shows: those citations are the
    // show's moments too (after its own sessions, by date), if the actor can read that show.
    const foreign = new Set<string>();
    for (const p of pageMap.values())
      if (p.showId === show.id)
        for (const c of wikiCitations(p.bodyMd, p.sessionId))
          if (!sessionMap.has(c.sessionId)) foreign.add(c.sessionId);
    if (foreign.size) {
      const rows = (await host.readableSources(ctx, teamId, [...foreign]))
        .map(dated)
        .sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));
      for (const [i, s] of rows.entries()) sessionMap.set(...info(s, ownSessionIds.length + i));
    }
  }
  const all = [...pageMap.values()];
  const teamNames = namesOf(all.filter((p) => !p.showId));
  const showNames = new Map(showIds.map((id) => [id, namesOf(all.filter((p) => p.showId === id))]));
  // Team pages link down, and show pages across, to show pages by names only one show of the team
  // uses (counted over every show, not just those loaded); a target outside this graph resolves
  // to nothing.
  const downNames = await teamShowNames(ctx.db, teamId);
  const resolve = (from: PageInfo, target: string) => {
    const n = normTitle(target);
    const id = from.showId
      ? (showNames.get(from.showId)?.get(n) ?? teamNames.get(n) ?? downNames.get(n))
      : (teamNames.get(n) ?? downNames.get(n));
    return id && pageMap.has(id) ? id : undefined;
  };
  const names = new Map<string, string>();
  const layers = show ? [teamNames, showNames.get(show.id)!] : [...showNames.values()].reverse();
  for (const m of show ? layers : [...layers, teamNames]) for (const [n, id] of m) names.set(n, id);

  const citations: Moment[] = [];
  const headingIds = new Set<string>();
  for (const page of pageMap.values()) {
    let ord = 0;
    for (const block of wikiBlocks(page.bodyMd, page.sessionId)) {
      // Each citation is described by its own sentence. Its entities: in a short list item (one
      // story, at most STORY_CITATIONS citations) every page the item links, even from another
      // sentence; in a longer one (a list of dates or facts) its own sentence's; in a table row its own cell and
      // the cells before it (a guide row isn't about every segment in its last column); in a
      // paragraph only its own sentence's links.
      const shape = blockKind(block.markdown);
      const several = block.claims.length > 1 || shape === 'row';
      const targets = claimTargets(block);
      // A citing heading is a block under itself: its text is the heading and nothing else.
      const heading =
        block.headings.length > 0 && plainText(block.markdown) === block.headings.at(-1);
      for (const [i, { citation: c, text, sentenceEnd }] of block.claims.entries()) {
        ord++;
        const s = sessionMap.get(c.sessionId);
        // In a show graph a team page counts only for the show's own sessions.
        if (!s || (show && !page.showId && s.showId !== show.id)) continue;
        const linked = targets[i]!.map((t) => resolve(page, t)).filter(
          (id): id is string => Boolean(id) && id !== page.id,
        );
        if (heading) headingIds.add(`${page.id}#${ord}`);
        citations.push({
          kind: 'citation',
          id: `${page.id}#${ord}`,
          sessionId: s.id,
          sessionTitle: s.title,
          sessionDate: s.date,
          startSec: c.startSec,
          endSec: c.endSec !== undefined && c.endSec > c.startSec ? c.endSec : null,
          title: c.label,
          // One citation: a list item is one story (all of it); a paragraph is described up to
          // the end of the citation's sentence, as it is tagged (#434) — what follows is not what
          // the citation supports, and must not make it match ("Ep 30 has no theme [cite]. Viewers
          // call it the intro song." is not a moment about the intro song).
          text: several
            ? text || block.text
            : plainText(
                shape === 'paragraph' ? block.markdown.slice(0, sentenceEnd) : block.markdown,
                { citations: false },
              ),
          ...(several || (shape === 'paragraph' && sentenceEnd < block.markdown.length)
            ? { context: block.text }
            : {}),
          source: {
            pageId: page.id,
            pageTitle: page.title,
            pageKind: page.kind,
            headings: block.headings,
          },
          entities: [page.id, ...new Set(linked)].map((id) => entityOf(pageMap.get(id)!)),
          rank: 0,
        });
      }
    }
  }
  return {
    show,
    team,
    sessions: sessionMap,
    ownSessionIds,
    pages: pageMap,
    names,
    resolve,
    citations,
    headingIds,
  };
}

/** Resolve page titles, aliases or ids to page ids; unknown values are returned separately. */
export function resolveEntities(
  k: Knowledge,
  values: string[],
): { ids: string[]; unknown: string[] } {
  const ids: string[] = [];
  const unknown: string[] = [];
  for (const v of values) {
    const id = k.pages.has(v) ? v : k.names.get(normTitle(v));
    if (id) ids.push(id);
    else unknown.push(v);
  }
  return { ids: [...new Set(ids)], unknown };
}

/** Words of a text or name, lowercased: what entity names are matched on. */
export const words = (text: string) =>
  (text.toLowerCase().match(/[\p{L}\p{N}]+(?:['\u2019][\p{L}\p{N}]+)*/gu) ?? []).map((w) =>
    w.replace(/\u2019/g, "'"),
  );

/**
 * A matcher that finds which pages a free text (topic, event, transcript line) names: whole-word,
 * case-insensitive matches of their titles and aliases (3+ characters; a 2-character name in
 * capitals, like "AI", only as that exact word), by looking up the text's word n-grams in a map —
 * linear in the text, whatever the number of names.
 */
export function nameMatcher(k: Knowledge): (text: string) => MomentEntity[] {
  const hits = nameHits(k);
  return (text) => [...hits(text).keys()].map((id) => entityOf(k.pages.get(id)!));
}

/** As nameMatcher, with the names (title or alias, as written) that matched each page. */
export function nameHits(k: Knowledge): (text: string) => Map<string, Set<string>> {
  const byWords = new Map<string, { id: string; name: string }>();
  let longest = 0;
  // Each name as written on its page, to report which one matched.
  const written = new Map<string, string>();
  for (const p of k.pages.values())
    for (const n of [p.title, ...p.aliases]) written.set(normTitle(n), n.trim());
  for (const [norm, id] of k.names) {
    const w = words(norm);
    if (norm.length < 3 || !w.length) continue;
    const key = w.join(' ');
    if (!byWords.has(key)) byWords.set(key, { id, name: written.get(norm) ?? norm });
    longest = Math.max(longest, w.length);
  }
  // Short capitalised names, as written, to the page that wins that name.
  const caps = new Map<string, string>();
  for (const p of k.pages.values())
    for (const n of [p.title, ...p.aliases]) {
      const id = k.names.get(normTitle(n));
      if (shortCapsName(n) && id && !caps.has(n.trim())) caps.set(n.trim(), id);
    }
  if (!byWords.size && !caps.size) return () => new Map();
  return (text) => {
    const w = words(text);
    const found = new Map<string, Set<string>>();
    const add = (id: string, name: string) => {
      const set = found.get(id) ?? new Set();
      set.add(name);
      found.set(id, set);
    };
    if (caps.size)
      for (const t of text.match(/[\p{L}\p{N}]+/gu) ?? []) {
        const id = caps.get(t);
        if (id) add(id, t);
      }
    for (let i = 0; i < w.length; i++) {
      let key = '';
      for (let n = 0; n < longest && i + n < w.length; n++) {
        key = n ? `${key} ${w[i + n]}` : w[i]!;
        // A possessive names its owner too: "Trump's funeral" is about Trump.
        const hit =
          byWords.get(key) ?? (key.endsWith("'s") ? byWords.get(key.slice(0, -2)) : undefined);
        if (hit) add(hit.id, hit.name);
      }
    }
    return found;
  };
}

/**
 * Citations of the same range (session, start, end) from several pages — a recap, a bit page and
 * a person page citing one story — become one moment: the best-ranked one, with every entity and
 * the other citing pages in `alsoCitedBy`. Other kinds are kept as they are.
 */
export function mergeSameRange(moments: Moment[]): Moment[] {
  const groups = new Map<string, Moment[]>();
  const order: (Moment | string)[] = [];
  for (const m of moments) {
    if (m.kind !== 'citation') {
      order.push(m);
      continue;
    }
    const key = `${m.sessionId}\u0000${m.startSec}\u0000${m.endSec}`;
    const group = groups.get(key);
    if (group) group.push(m);
    else {
      groups.set(key, [m]);
      order.push(key);
    }
  }
  return order.map((item) => {
    if (typeof item !== 'string') return item;
    const group = groups.get(item)!;
    if (group.length === 1) return group[0]!;
    // The best-ranked copy (the first on ties) describes the moment; the rest add entities.
    const best = group.reduce((a, b) => (b.rank > a.rank ? b : a));
    const entities = [...best.entities];
    for (const m of group)
      for (const e of m.entities)
        if (!entities.some((x) => x.pageId === e.pageId)) entities.push(e);
    const alsoCitedBy: { pageId: string; pageTitle: string }[] = [];
    for (const m of group)
      if (
        m.source &&
        m.source.pageId !== best.source?.pageId &&
        !alsoCitedBy.some((c) => c.pageId === m.source!.pageId)
      )
        alsoCitedBy.push({ pageId: m.source.pageId, pageTitle: m.source.pageTitle });
    return { ...best, entities, ...(alsoCitedBy.length ? { alsoCitedBy } : {}) };
  });
}
