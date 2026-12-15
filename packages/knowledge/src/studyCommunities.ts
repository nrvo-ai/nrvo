// wiki.communities' computation, shared by the Postgres module (ops/study.ts) and its Workers
// copy: from a space's live pages, names, [[link]] index and citations, the communities (Louvain
// via detectCommunities, then a connected-parts split), their hubs, themes and documents. Pure:
// the op reads the data and the titles of the documents it shows (`docTitles`).

import { createHash } from 'node:crypto';
import type { z } from 'zod';
import { detectCommunities } from './communities.ts';
import {
  normTitle,
  sectionLines,
  type studyKnowledgeOpInputs,
  themePageTargets,
  themeParentTitle,
  type WikiCommunities,
  type WikiCommunity,
  wikiLinkTargets,
} from './contract/index.ts';

/** The kernel's error helpers (each kernel has its own). */
export interface CommunityErrors {
  badRequest(message: string): Error;
  notFound(message: string): Error;
  conflict(message: string): Error;
}

/** linkNorm: a [[Page#claim-N]] target names the page. */
const linkNorm = (target: string) => normTitle(target.split('#')[0]!);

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

/** A live page of the space, as wiki.communities reads it. */
export interface CommunityRow {
  id: string;
  title: string;
  kind: string;
  /** The title its `**Hub:** [[…]]` line names, or null. */
  hub: string | null;
  updatedAt: Date;
  /** Only theme and hub pages' bodies are needed ('' for the rest). */
  bodyMd: string;
}

export interface CommunitiesData {
  themeKind: string | undefined;
  rows: CommunityRow[];
  /** The space wiki's own names (normalised name → page id). */
  names: Map<string, string>;
  /** The [[link]] index of the space's live pages (target normalised). */
  links: { from: string; target: string }[];
  /** Distinct (page, document) and (page, recording) citation pairs of the space's live pages. */
  docCites: { page: string; source: string }[];
  recCites: { page: string; source: string }[];
}

/** wiki.communities' result, after the op checked access and fingerprint-without-community. */
export async function communitiesOf(
  input: z.output<(typeof studyKnowledgeOpInputs)['wiki.communities']>,
  data: CommunitiesData,
  docTitles: (ids: string[]) => Promise<Map<string, { title: string | null }>>,
  errors: CommunityErrors,
): Promise<WikiCommunities> {
  const { themeKind, rows, names } = data;
  const { badRequest, notFound, conflict } = errors;
  const hubTitle = new Map(rows.map((r) => [r.id, r.hub || null] as const));
  // Topic hubs, with the main hub not graph nodes: the pages the main hub lists under
  // `## Topics` (the topic map, even before any page is filed under them), and pages some page
  // names on its hub line that name none themselves (a page under a hub is content, even when
  // another page names it by mistake).
  const hubIds = new Set<string>();
  for (const { bodyMd } of rows.filter((r) => r.kind === 'hub'))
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
  for (const l of data.links) {
    const to = names.get(l.target);
    if (to) tie(l.from, to, 1);
  }
  // Citations of graph nodes only: a source's citing pages count nodes.
  const docRows = data.docCites.filter((d) => byId.has(d.page));
  const recRows = data.recCites.filter((d) => byId.has(d.page));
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
        (x, y) => y.weight - x.weight || byId.get(x.id)!.title.localeCompare(byId.get(y.id)!.title),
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
  const docStates = docIds.size
    ? await docTitles([...docIds])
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
}
