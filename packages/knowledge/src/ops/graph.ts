// The knowledge-graph ops (graph.entity, graph.entities, graph.export): read-only views of the
// wiki as entities, relations and moments. Registered when the variant imports
// `@nrvo/knowledge/ops/graph`.

import { type Ctx, defineOp, notFound } from '@nrvo/kernel-pg';
import { knowledgeHost } from '../config.ts';
import {
  type GraphEntity,
  type GraphEntityCounts,
  type Moment,
  normTitle,
  type WikiKind,
  wikiSections,
} from '../contract/index.ts';
import {
  entityOf,
  type Knowledge,
  loadKnowledge,
  mergeSameRange,
  nameHits,
  nameMatcher,
  type PageInfo,
  resolveEntities,
} from '../graph.ts';
import { firstParagraph } from '../wiki.ts';

defineOp({
  name: 'graph.entity',
  description:
    "One wiki page seen as a knowledge-graph entity, in a show graph (showId: the show's wiki plus the team's shared wiki, a show page winning a name both use) or the team graph (teamId: every show of the team you can read; moments from all of them, a team page winning a shared name) — (a person, recurring bit, topic, session recap or question): its kind, aliases and summary, how many moments are about it, the sessions it appears in (episode order, with a count and its first moment each), and related pages — pages it links to, pages linking to it, and pages co-cited with it in the same wiki blocks — strongest first. `entity` is a page title, alias or page id; showId / teamId on the result say which wiki holds the page. For a person or bit of the team wiki, the team graph lists every show's sessions they appear in. Use it to orient before moments_search (which takes the same entity names), e.g. \"who is X, where do they appear, who do they come up with\". Moments come from wiki citations, so an entity with no citing pages has momentCount 0.",
  kind: 'read',
  surfaces: ['web', 'mcp'],
  async run(ctx, input): Promise<GraphEntity> {
    const k = await loadKnowledge(ctx, input);
    const {
      ids: [pageId],
    } = resolveEntities(k, [input.entity]);
    if (!pageId)
      throw notFound(
        `No wiki page titled or aliased "${input.entity}" in this ${k.show ? 'show or its team wiki' : 'team'}.`,
      );
    const page = k.pages.get(pageId)!;
    const about = mergeSameRange(
      k.citations.filter((m) => m.entities.some((e) => e.pageId === pageId)),
    );

    const perSession = new Map<string, Moment[]>();
    for (const m of about) {
      const list = perSession.get(m.sessionId);
      if (list) list.push(m);
      else perSession.set(m.sessionId, [m]);
    }
    const sessionList = [...perSession.entries()]
      .map(([sid, list]) => {
        const s = k.sessions.get(sid)!;
        const first = [...list].sort((a, b) => a.startSec - b.startSec)[0]!;
        return {
          sessionId: sid,
          sessionTitle: s.title,
          sessionDate: s.date,
          moments: list.length,
          first: { startSec: first.startSec, endSec: first.endSec, text: first.text },
          order: s.order,
        };
      })
      .sort((a, b) => a.order - b.order)
      .map(({ order: _, ...rest }) => rest);

    const related = new Map<
      string,
      { weight: number; via: Set<'links' | 'linkedFrom' | 'coCited'> }
    >();
    const bump = (id: string, w: number, via: 'links' | 'linkedFrom' | 'coCited') => {
      if (id === pageId) return;
      const r = related.get(id) ?? { weight: 0, via: new Set() };
      r.weight += w;
      r.via.add(via);
      related.set(id, r);
    };
    const linksOf = (p: PageInfo) =>
      new Set(
        wikiSections(p.bodyMd, p.sessionId)
          .flatMap((s) => s.links)
          .map((t) => k.resolve(p, t))
          .filter((id): id is string => Boolean(id)),
      );
    for (const id of linksOf(page)) bump(id, 3, 'links');
    for (const other of k.pages.values())
      if (other.id !== pageId && linksOf(other).has(pageId)) bump(other.id, 2, 'linkedFrom');
    for (const m of about) for (const e of m.entities) bump(e.pageId, 1, 'coCited');

    return {
      pageId,
      showId: page.showId,
      teamId: page.showId ? null : k.team.id,
      title: page.title,
      kind: page.kind,
      aliases: page.aliases,
      summary: firstParagraph(page.bodyMd),
      sessionId: page.sessionId,
      momentCount: about.length,
      sessions: sessionList,
      related: [...related.entries()]
        .map(([id, r]) => ({ ...entityOf(k.pages.get(id)!), weight: r.weight, via: [...r.via] }))
        .sort((a, b) => b.weight - a.weight || a.title.localeCompare(b.title))
        .slice(0, input.relatedLimit),
    };
  },
});

/** A name matching at least this share of a graph's topics and events (and this many) is broad. */
const BROAD_NAME_SHARE = 0.2;
const BROAD_NAME_MIN = 10;

defineOp({
  name: 'graph.entities',
  description:
    "Counts for many knowledge-graph entities in one call (a verification pass needs no graph_entity / moments_search countOnly call per entity): in a show graph (showId) or the team graph (teamId), as in graph_entity. `entities` are page titles, aliases or page ids (up to 200); without it, every person, bit and topic page of the graph. Per entity, in the order asked (else by title): pageId, title, kind, moments (citation moments about it, the momentCount of graph_entity; citations of the same range count once, so it is not a page's citationCount), topics and events (chapters and logged events whose text names its title or an alias as whole words — names under 3 characters never match, see wiki_lint untaggableNames; \"Note\" events never count), and sessions: [{ sessionId, moments, topics, events }] for each session with any, in episode order (titles are in sessions_list). An entity with moments 0 has no citing page yet; one cited but with topics 0 and events 0 is never named in chapters or the log. broadNames (only when there are some): the entity's names — title or alias (alias: true) — that each match 20% or more of the graph's topics and events (and at least 10): a generic alias (a word every episode says, a crew role, the show's name on a person) files most chapters and the log under this page — remove it with wiki_patch {pageId, aliases}; a host's own name can rightly be that common, so a title is usually fine. unknownEntities lists names matching no page. Paged: total, limit (default 100, max 200), offset / nextOffset. Read-only. Use graph_entity for one entity in depth (related pages, first moments).",
  kind: 'read',
  surfaces: ['web', 'mcp'],
  async run(ctx, input): Promise<GraphEntityCounts> {
    const k = await loadKnowledge(ctx, input);
    const { ids, unknown } = input.entities
      ? resolveEntities(k, input.entities)
      : {
          ids: [...k.pages.values()]
            .filter((p) => p.kind === 'person' || p.kind === 'bit' || p.kind === 'topic')
            .sort((a, b) => a.title.localeCompare(b.title))
            .map((p) => p.id),
          unknown: [],
        };
    const total = ids.length;
    const pageIds = ids.slice(input.offset, input.offset + input.limit);
    type Row = { moments: number; topics: number; events: number };
    const counts = new Map<string, Map<string, Row>>(pageIds.map((id) => [id, new Map()]));
    const add = (pageId: string, sessionId: string, key: keyof Row) => {
      const per = counts.get(pageId);
      if (!per) return;
      const row = per.get(sessionId) ?? { moments: 0, topics: 0, events: 0 };
      row[key]++;
      per.set(sessionId, row);
    };
    // Citation moments as graph_entity counts them: one per cited range.
    for (const id of pageIds)
      for (const m of mergeSameRange(
        k.citations.filter((c) => c.entities.some((e) => e.pageId === id)),
      ))
        add(id, m.sessionId, 'moments');
    const hits = nameHits(k);
    const logged = await knowledgeHost().taggedMoments(ctx, k.sessions, k.ownSessionIds);
    const topicRows = logged.moments.filter((m) => m.kind === 'topic');
    const eventRows = logged.moments.filter((m) => m.kind === 'event');
    // Per page asked, how many topics and events each of its names matched.
    const byName = new Map<string, Map<string, number>>(pageIds.map((id) => [id, new Map()]));
    const tag = (text: string, sessionId: string, key: 'topics' | 'events') => {
      for (const [id, names] of hits(text)) {
        add(id, sessionId, key);
        const per = byName.get(id);
        if (per) for (const n of names) per.set(n, (per.get(n) ?? 0) + 1);
      }
    };
    for (const m of topicRows) tag(m.text, m.sessionId, 'topics');
    const tagged = eventRows.filter((m) => !logged.untagged.has(m.id));
    for (const m of tagged) tag(m.text, m.sessionId, 'events');
    const texts = topicRows.length + tagged.length;
    const broad = (id: string) =>
      [...byName.get(id)!.entries()]
        .filter(([, n]) => n >= BROAD_NAME_MIN && n / texts >= BROAD_NAME_SHARE)
        .sort((a, b) => b[1] - a[1])
        .map(([name, matches]) => ({
          name,
          alias: normTitle(name) !== normTitle(k.pages.get(id)!.title),
          matches,
          share: Math.round((matches / texts) * 100) / 100,
        }));
    const order = (sid: string) => k.sessions.get(sid)?.order ?? 0;
    return {
      total,
      nextOffset: input.offset + pageIds.length < total ? input.offset + pageIds.length : null,
      entities: pageIds.map((id) => {
        const p = k.pages.get(id)!;
        const per = [...counts.get(id)!.entries()].sort((a, b) => order(a[0]) - order(b[0]));
        const sum = (key: keyof Row) => per.reduce((n, [, r]) => n + r[key], 0);
        const wide = broad(id);
        return {
          pageId: id,
          title: p.title,
          kind: p.kind,
          moments: sum('moments'),
          topics: sum('topics'),
          events: sum('events'),
          sessions: per.map(([sessionId, r]) => ({ sessionId, ...r })),
          ...(wide.length ? { broadNames: wide } : {}),
        };
      }),
      ...(unknown.length ? { unknownEntities: unknown } : {}),
    };
  },
});

// ── export ──────────────────────────────────────────────────

const NODE_LABEL: Record<WikiKind, string> = {
  person: 'Person',
  topic: 'Topic',
  bit: 'Bit',
  session: 'Recap',
  question: 'Question',
  hub: 'Hub',
};

/** Property-graph rows: nodes, edges, moments (citations, topics, events) and wiki chunks. */
async function graphRows(ctx: Ctx, k: Knowledge) {
  const show = k.show!;
  const nodes: Record<string, unknown>[] = [
    { type: 'node', id: show.id, label: 'Show', name: show.name, code: show.code },
  ];
  for (const s of [...k.sessions.values()].sort((a, b) => a.order - b.order))
    nodes.push({
      type: 'node',
      id: s.id,
      label: 'Episode',
      name: s.title,
      episode: s.episode || null,
      date: s.date,
      order: s.order + 1,
      ...(s.showId !== show.id ? { showId: s.showId } : {}),
    });
  for (const p of k.pages.values())
    nodes.push({
      type: 'node',
      id: p.id,
      label: NODE_LABEL[p.kind],
      name: p.title,
      /** "team": a page of the team's shared wiki, which the show's pages link. */
      wiki: p.showId ? 'show' : 'team',
      aliases: p.aliases,
      summary: firstParagraph(p.bodyMd),
      sessionId: p.sessionId,
      revision: p.revision,
      updatedAt: p.updatedAt,
    });

  const edges: Record<string, unknown>[] = [];
  for (const id of k.ownSessionIds)
    edges.push({ type: 'edge', label: 'PART_OF', from: id, to: show.id });
  for (const p of k.pages.values()) {
    if (p.sessionId && k.sessions.has(p.sessionId))
      edges.push({ type: 'edge', label: 'RECAP_OF', from: p.id, to: p.sessionId });
    const targets = new Set(
      wikiSections(p.bodyMd, p.sessionId)
        .flatMap((s) => s.links)
        .map((t) => k.resolve(p, t))
        .filter((id): id is string => Boolean(id) && id !== p.id),
    );
    for (const to of targets) edges.push({ type: 'edge', label: 'LINKS_TO', from: p.id, to });
  }
  const appears = new Map<string, number>();
  for (const m of k.citations)
    for (const e of m.entities) {
      if (k.pages.get(e.pageId)?.kind === 'session') continue;
      const key = `${e.pageId}\u0000${m.sessionId}`;
      appears.set(key, (appears.get(key) ?? 0) + 1);
    }
  for (const [key, moments] of appears) {
    const [from, to] = key.split('\u0000');
    edges.push({ type: 'edge', label: 'APPEARS_IN', from, to, moments });
  }

  const sessionIds = k.ownSessionIds;
  const matchNames = nameMatcher(k);
  const logged = await knowledgeHost().taggedMoments(ctx, k.sessions, sessionIds);
  const free = logged.moments;
  for (const m of free) m.entities = logged.untagged.has(m.id) ? [] : matchNames(m.text);
  const order = (m: Moment) => k.sessions.get(m.sessionId)!.order;
  const moments = [...k.citations, ...free]
    .sort((a, b) => order(a) - order(b) || a.startSec - b.startSec || a.id.localeCompare(b.id))
    .map(({ rank: _, ...m }) => ({ type: 'moment', ...m }));

  const chunks: Record<string, unknown>[] = [];
  for (const p of k.pages.values())
    for (const s of wikiSections(p.bodyMd, p.sessionId)) {
      const path = [p.showId ? show.name : k.team.name, p.title, ...s.headings];
      chunks.push({
        type: 'chunk',
        id: `${p.id}#s${s.ord}`,
        pageId: p.id,
        pageTitle: p.title,
        pageKind: p.kind,
        headings: s.headings,
        /** Prefix for embedding so the chunk says what it is about on its own. */
        context: path.join(' › '),
        text: s.text,
        markdown: s.markdown,
        citations: s.citations
          .filter((c) => k.sessions.has(c.sessionId))
          .map((c) => ({
            sessionId: c.sessionId,
            sessionTitle: k.sessions.get(c.sessionId)!.title,
            startSec: c.startSec,
            endSec: c.endSec ?? null,
            label: c.label,
          })),
        entities: [
          ...new Set(s.links.map((t) => k.resolve(p, t)).filter((id): id is string => Boolean(id))),
        ].map((id) => entityOf(k.pages.get(id)!)),
      });
    }
  return { nodes, edges, moments, chunks };
}

const AL = 'https://autologger.app/ns#';

/** One schema.org JSON-LD document; `al:` terms cover what schema.org has no word for. */
function jsonLd(k: Knowledge, rows: Awaited<ReturnType<typeof graphRows>>) {
  const show = k.show!;
  // Instances are IRIs on this server (relative to @base); `al:` is only for vocabulary terms.
  const iri = (id: string) =>
    id.startsWith('ses_')
      ? `sessions/${id}`
      : id.startsWith('wiki_')
        ? `wiki/${id}`
        : `shows/${encodeURIComponent(id)}`;
  const ref = (id: string) => ({ '@id': iri(id) });
  const graph: Record<string, unknown>[] = [
    {
      '@id': iri(show.id),
      '@type': 'PodcastSeries',
      name: show.name,
      'al:code': show.code,
    },
  ];
  for (const s of [...k.sessions.values()].sort((a, b) => a.order - b.order))
    graph.push({
      '@id': iri(s.id),
      '@type': 'PodcastEpisode',
      name: s.title,
      ...(s.episode ? { episodeNumber: s.episode } : {}),
      ...(s.episodeDate ? { datePublished: s.episodeDate } : {}),
      position: s.order + 1,
      // Another show's episode cited by this show's pages: its series isn't in this document.
      ...(s.showId === show.id ? { partOfSeries: ref(show.id) } : {}),
    });
  const type: Record<WikiKind, string | string[]> = {
    person: 'Person',
    topic: ['DefinedTerm', 'al:Topic'],
    bit: ['CreativeWork', 'al:Bit'],
    session: ['Article', 'al:Recap'],
    question: 'Question',
    hub: ['WebPage', 'al:Hub'],
  };
  const linksFrom = new Map<string, string[]>();
  for (const e of rows.edges)
    if (e.label === 'LINKS_TO')
      linksFrom.set(e.from as string, [...(linksFrom.get(e.from as string) ?? []), e.to as string]);
  for (const p of k.pages.values())
    graph.push({
      '@id': iri(p.id),
      '@type': type[p.kind],
      name: p.title,
      ...(p.aliases.length ? { alternateName: p.aliases } : {}),
      description: firstParagraph(p.bodyMd),
      dateModified: p.updatedAt,
      ...(p.sessionId ? { about: ref(p.sessionId) } : {}),
      ...(linksFrom.get(p.id)?.length ? { mentions: linksFrom.get(p.id)!.map(ref) } : {}),
      ...(p.showId ? { isPartOf: ref(show.id) } : {}),
    });
  for (const m of rows.moments)
    graph.push({
      '@id': `moments/${encodeURIComponent(m.id)}`,
      '@type': [
        'Clip',
        `al:${m.kind === 'citation' ? 'Citation' : m.kind === 'topic' ? 'Chapter' : 'LoggedEvent'}`,
      ],
      name: m.title,
      description: m.text,
      isPartOf: ref(m.sessionId),
      startOffset: m.startSec,
      ...(m.endSec !== null ? { endOffset: m.endSec } : {}),
      ...(m.entities.length ? { about: m.entities.map((e) => ref(e.pageId)) } : {}),
      ...(m.source ? { 'al:citedBy': ref(m.source.pageId), 'al:section': m.source.headings } : {}),
    });
  return {
    '@context': [
      'https://schema.org/',
      {
        '@base': `${knowledgeHost().publicUrl()}/`,
        al: AL,
        startOffset: { '@type': 'xsd:decimal' },
        endOffset: { '@type': 'xsd:decimal' },
      },
    ],
    '@graph': graph,
  };
}

defineOp({
  name: 'graph.export',
  description:
    'Export a show\'s knowledge graph, built live from its sessions, wiki pages (the show\'s and the team wiki\'s; nodes carry wiki "show" or "team") ([[links]], aliases, citations), topics and events. format "jsonl" (default) returns property-graph rows, paged with limit/offset: `section` "nodes" (show, episodes — plus other shows\' episodes the show\'s pages cite, with their showId and no PART_OF edge — wiki pages with summaries), "edges" (PART_OF, RECAP_OF, LINKS_TO, APPEARS_IN with a moment count), "moments" (citations, topics and events as clip ranges tagged with entities — what moments_search searches) or "chunks" (each wiki section with its heading path, plain text, citations and entities: ready for a vector index), or "all" (in that order). format "jsonld" returns one schema.org JSON-LD document (PodcastSeries, PodcastEpisode, Person, Clip with startOffset/endOffset and about) — large: prefer the file download GET /api/shows/<showId>/export/graph.jsonld (also graph.jsonl, moments.jsonl, chunks.jsonl) with the same bearer token. To query rather than copy the graph, use moments_search and graph_entity — a "moments" export of a whole show is hundreds of KB; to check one page\'s citations or an entity\'s tags, use moments_search pages / minDurationSec / countOnly instead.',
  kind: 'read',
  surfaces: ['web', 'mcp'],
  async run(ctx, input) {
    const k = await loadKnowledge(ctx, { showId: input.showId });
    const rows = await graphRows(ctx, k);
    if (input.format === 'jsonld') return { format: 'jsonld' as const, document: jsonLd(k, rows) };
    const all =
      input.section === 'all'
        ? [...rows.nodes, ...rows.edges, ...rows.moments, ...rows.chunks]
        : rows[input.section];
    const page = all.slice(input.offset, input.offset + input.limit);
    const next = input.offset + page.length;
    return {
      format: 'jsonl' as const,
      section: input.section,
      total: all.length,
      nextOffset: next < all.length ? next : null,
      rows: page,
    };
  },
});
