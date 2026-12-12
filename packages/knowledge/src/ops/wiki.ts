// The wiki.* ops. Registered when the variant imports `@nrvo/knowledge/ops/wiki`;
// page helpers are in ../wiki.ts, everything outside the module goes through the host.

import { badRequest, type Ctx, conflict, defineOp, newId, notFound, snapshot } from '@nrvo/kernel';
import {
  and,
  asc,
  desc,
  eq,
  gte,
  ilike,
  inArray,
  isNotNull,
  isNull,
  ne,
  type SQL,
  sql,
} from 'drizzle-orm';
import {
  knowledgeConfig,
  knowledgeExtensions,
  knowledgeHost,
  opDescription,
  variantDescribed,
} from '../config.ts';
import {
  appendToSection,
  claimItems,
  claimTargets,
  crowdedClaims,
  docCitations,
  doubleBracketCitations,
  layoutIssues,
  MAX_CLAIM_CITATIONS,
  plainText,
  proseSeconds,
  sectionExcerpt,
  setCitationEnds,
  setCitationLabels,
  strayLinkBrackets,
  taggableName,
  tagWarnings,
  themeKeyClaimsIssue,
  toolWords,
  type WikiCitation,
  type WikiCitationProblem,
  type WikiLint,
  type WikiList,
  type WikiListItem,
  type WikiPage,
  type WikiSavedCitations,
  type WikiSavedReview,
  wideCitations,
  wikiBlocks,
  wikiCitations,
} from '../contract/index.ts';
import { lintListKeys, narrowLint } from '../lintNarrow.ts';
import {
  wikiCitations as citations,
  wikiLinks as links,
  wikiPages as pages,
  wikiRevisions as revisions,
  wikiUploads,
} from '../schema.ts';
import { pageSourceChanges } from '../sourceChanges.ts';
import {
  citesDocumentInput,
  docCitationProblems,
  documentCitationsOf,
  indexStudy,
  pagesCitingDocument,
  studyLint,
  studyLintNote,
} from '../study.ts';
import {
  addRevision,
  checkShortCitations,
  episodeRefIds,
  findByTitle,
  firstParagraph,
  fullPage,
  hubCondition,
  indexWikiLinks,
  inLayer,
  type Layer,
  layerOf,
  linkingTo,
  live,
  loadPage,
  lockAtRevision,
  nextRevision,
  normTitle,
  type PageRow,
  requireLayer,
  requireSource,
  requireSpace,
  resolveEpisodeRefs,
  sameLayer,
  shadowedNames,
  summaries,
  teamShowNames,
  unresolvedTargets,
  userRefs,
  wikiNames,
} from '../wiki.ts';

variantDescribed(
  defineOp({
    name: 'wiki.list',
    description:
      'Wiki pages of a show (people, topics, recurring bits, session recaps, answered questions) — showId from shows_list — or, with teamId instead (from teams_list), of the team\'s shared wiki: people, bits and topics that span its shows, which every show page can [[link]] by title. Sorted by kind then title, as { pages, total, nextOffset }. Paged: limit (default 50, max 200) and offset; while nextOffset is not null, call again with offset = nextOffset. Metadata only by default. Bulk read: include "summary" adds each page\'s first paragraph (headings and metadata lines starting with a bold label like **Show:** skipped, max 400 chars); include "body" adds every page\'s full bodyMd (several KB each; a page of results stops early once its bodies pass about 40000 characters — continue from nextOffset) — narrow it with kind (e.g. "session" for all recaps, "question" for questions already answered — check these before answering one again) and a smaller limit. linksTo (a pageId of this show, from wiki_list / wiki_get) keeps the pages whose [[links]] point to that page: its full backlinks list (wiki_get lists only the first 50). ' +
      "citesSession (a sessionId of any show of the team, from sessions_list — show pages may cite other shows' sessions) keeps the pages that cite that session (any citation form, any page kind) and adds to each page `citations`: [{ startSec, endSec?, label }] in body order, in seconds from the session start, plus `citationTotal`: that session's citations across all matching pages. Use it to see what the wiki already says about a session before answering again or rewriting its recap. " +
      'countOnly: true (with citesSession) gives each page `citationCount` instead of `citations`; with limit 1, `total` (citing pages) and `citationTotal` measure coverage in one small call. ' +
      "find (text, case-insensitive) keeps the pages with a body line containing it — as written in the raw Markdown or as read (links and citations shown as their labels, as in wiki_lint excerpts and moments_search context) — and adds to each `lines`: [{ line, markdown }], the raw Markdown of those lines (first 10 per page; line = 1-based line number). Use it to get the exact text for a wiki_patch `find` without reading whole pages: copy the part of `markdown` you change. updatedSince (an ISO date or date-time, e.g. 2026-12-01) keeps the pages changed at or after it (each page's updatedAt), e.g. what changed since your last run. sourcesChanged: true keeps the pages citing a session whose transcript was edited, re-transcribed or switched to another run after the page was last saved, each with sourceChanges as in wiki_get — the pages to re-check after transcript fixes.",
    kind: 'read',
    surfaces: ['web', 'mcp'],
    async run(
      ctx,
      {
        showId,
        teamId,
        kind,
        include,
        linksTo,
        citesSession,
        countOnly,
        find,
        sourcesChanged,
        updatedSince,
        limit = 50,
        offset = 0,
        ...rest
      },
    ): Promise<WikiList> {
      const layer = await requireLayer(ctx, { showId, teamId }, 'read');
      // Only the pages the other cheap filters keep, and only the columns the check needs.
      const changes = sourcesChanged
        ? await sourceChangesIn(
            ctx,
            layer,
            await ctx.db
              .select({ id: pages.id, showId: pages.showId, updatedAt: pages.updatedAt })
              .from(pages)
              .where(and(live, inLayer(layer), kind ? eq(pages.kind, kind) : undefined)),
          )
        : undefined;
      const citesDocument = citesDocumentInput(rest);
      // hub: in a variant's catalog only (knowledgeOpInputsFor).
      const { hub } = rest as { hub?: string };
      const byHub = hub ? await hubCondition(ctx, layer, hub) : undefined;
      const found = find ? await pagesWithLines(ctx, layer, find, kind) : undefined;
      let linking: SQL | undefined;
      if (linksTo) {
        const target = await loadPage(ctx, linksTo, 'read');
        const targetLayer = await layerOf(ctx.db, target);
        // A team page is linked from show pages too: list those of this show.
        if (
          !sameLayer(targetLayer, layer) &&
          !(targetLayer.showId === null && targetLayer.teamId === layer.teamId)
        )
          throw badRequest('linksTo is a page no page of this wiki can link.');
        linking = await linkingTo(ctx, target);
        if (!linking) return { pages: [], total: 0, nextOffset: null };
      }
      if (countOnly && !citesSession) throw badRequest('countOnly needs citesSession.');
      if (citesSession) {
        const source = await requireSource(ctx, citesSession, 'read');
        if (source.teamId !== layer.teamId)
          throw badRequest('citesSession is a session of another team.');
      }
      const where = and(
        live,
        inLayer(layer),
        kind ? eq(pages.kind, kind) : undefined,
        linking,
        citesSession
          ? inArray(
              pages.id,
              ctx.db
                .select({ id: citations.fromPageId })
                .from(citations)
                .where(eq(citations.sessionId, citesSession)),
            )
          : undefined,
        found ? inArray(pages.id, found.size ? [...found.keys()] : ['']) : undefined,
        citesDocument ? inArray(pages.id, pagesCitingDocument(ctx.db, citesDocument)) : undefined,
        changes ? inArray(pages.id, changes.size ? [...changes.keys()] : ['']) : undefined,
        updatedSince ? gte(pages.updatedAt, new Date(updatedSince)) : undefined,
        byHub,
      );
      const [{ total } = { total: 0 }] = await ctx.db
        .select({ total: sql<number>`count(*)::int` })
        .from(pages)
        .where(where);
      const rows = await ctx.db
        .select()
        .from(pages)
        .where(where)
        .orderBy(asc(pages.kind), asc(pages.title), asc(pages.id))
        .limit(limit)
        .offset(offset);
      let list: WikiListItem[] = await summaries(ctx, rows);
      if (found) list = list.map((p) => ({ ...p, lines: found.get(p.id) ?? [] }));
      if (changes) list = list.map((p) => ({ ...p, sourceChanges: changes.get(p.id) ?? [] }));
      if (citesDocument) {
        const of = await documentCitationsOf(
          ctx.db,
          citesDocument,
          rows.map((r) => r.id),
        );
        list = list.map((p) => ({ ...p, ...of.get(p.id) }));
      }
      let citationTotal: number | undefined;
      if (citesSession) {
        const [{ n } = { n: 0 }] = await ctx.db
          .select({ n: sql<number>`count(*)::int` })
          .from(citations)
          .where(
            and(
              eq(citations.sessionId, citesSession),
              inArray(
                citations.fromPageId,
                ctx.db.select({ id: pages.id }).from(pages).where(where),
              ),
            ),
          );
        citationTotal = n;
      }
      if (citesSession && countOnly && rows.length) {
        const counts = new Map<string, number>();
        for (const c of await ctx.db
          .select({ id: citations.fromPageId, n: sql<number>`count(*)::int` })
          .from(citations)
          .where(
            and(
              eq(citations.sessionId, citesSession),
              inArray(
                citations.fromPageId,
                rows.map((r) => r.id),
              ),
            ),
          )
          .groupBy(citations.fromPageId))
          counts.set(c.id, c.n);
        list = list.map((p) => ({ ...p, citationCount: counts.get(p.id) ?? 0 }));
      } else if (citesSession && rows.length) {
        const ranges = new Map<string, NonNullable<WikiListItem['citations']>>();
        for (const c of await ctx.db
          .select()
          .from(citations)
          .where(
            and(
              eq(citations.sessionId, citesSession),
              inArray(
                citations.fromPageId,
                rows.map((r) => r.id),
              ),
            ),
          )
          .orderBy(asc(citations.fromPageId), asc(citations.ord))) {
          const of = ranges.get(c.fromPageId) ?? [];
          of.push({
            startSec: c.startSec,
            ...(c.endSec != null ? { endSec: c.endSec } : {}),
            label: c.label,
          });
          ranges.set(c.fromPageId, of);
        }
        list = list.map((p) => ({ ...p, citations: ranges.get(p.id) ?? [] }));
      }
      const nextOffset = offset + rows.length < total ? offset + rows.length : null;
      if (include === 'body') {
        // Bodies stop at LIST_BODY_MAX_CHARS (at least one page); nextOffset continues after them.
        let size = 0;
        let kept = 0;
        while (kept < rows.length) {
          size += rows[kept]!.bodyMd.length;
          if (size > LIST_BODY_MAX_CHARS && kept > 0) break;
          kept++;
        }
        return {
          pages: list.slice(0, kept).map((p, i) => ({ ...p, bodyMd: rows[i]!.bodyMd })),
          total,
          nextOffset: kept < rows.length ? offset + kept : nextOffset,
          ...(citationTotal != null ? { citationTotal } : {}),
        };
      }
      if (include === 'summary')
        return {
          pages: list.map((p, i) => ({ ...p, summary: firstParagraph(rows[i]!.bodyMd) })),
          total,
          nextOffset,
          ...(citationTotal != null ? { citationTotal } : {}),
        };
      return {
        pages: list,
        total,
        nextOffset,
        ...(citationTotal != null ? { citationTotal } : {}),
      };
    },
  }),
);

/** Slack for rounding when a citation's range is compared with the session's audio end. */
const AUDIO_END_SLACK_SEC = 1;

/**
 * Audio end (seconds from the session start) of the given sessions a page of this layer may cite
 * (show pages and team pages alike: sessions of every show of the team that the actor can read):
 * null for a session without measured audio; other ids are absent.
 */
async function sessionAudioEnds(
  ctx: Ctx,
  layer: Layer,
  ids: string[],
): Promise<Map<string, number | null>> {
  if (!ids.length) return new Map();
  return knowledgeHost().sourceEnds(ctx, layer.teamId, ids);
}

/** The source changes of pages of one wiki, transcript changes kept to sources the actor reads. */
function sourceChangesIn(
  ctx: Ctx,
  layer: Layer,
  rows: { id: string; showId: string | null; updatedAt: Date }[],
) {
  return pageSourceChanges(
    ctx,
    rows,
    async (ids) => new Set((await sessionAudioEnds(ctx, layer, ids)).keys()),
  );
}

/** A citation `to` at most this far past its session's audio end is clamped to the end on save. */
const CLAMP_PAST_END_SEC = 5;

/**
 * A body about to be saved (wiki.upsert / wiki.patch) with every citation `to` that overshoots its
 * session's audio end by at most CLAMP_PAST_END_SEC set to that end (rounded down to 0.1 s), the
 * usual result of rounding the last transcript line up, and the citations so changed (reported by
 * the save). Larger overshoots are real mistakes (wrong session or time) that clamping would hide:
 * they are saved as written and wiki.lint reports them as past_end. A citation without `to` whose
 * `t` is past the end is never clamped (moving its start would change what it cites); it stays
 * past_end too.
 */
async function clampCitationEnds(
  ctx: Ctx,
  layer: Layer,
  bodyMd: string,
  pageSessionId: string | null,
): Promise<{
  bodyMd: string;
  clamped: WikiSavedCitations['clampedCitations'];
  episodeRefs: NonNullable<WikiSavedCitations['episodeRefs']>;
}> {
  const clamped: WikiSavedCitations['clampedCitations'] = [];
  const resolved = await resolveEpisodeRefs(ctx, layer, bodyMd, pageSessionId);
  bodyMd = resolved.bodyMd;
  const episodeRefs = resolved.refs;
  const ids = [...new Set(wikiCitations(bodyMd, pageSessionId).map((c) => c.sessionId))];
  if (!ids.length) return { bodyMd, clamped, episodeRefs };
  const audioEnd = await sessionAudioEnds(ctx, layer, ids);
  const body = setCitationEnds(
    bodyMd,
    (c) => {
      const end = audioEnd.get(c.sessionId);
      if (end == null || c.endSec == null || c.endSec <= end || c.endSec > end + CLAMP_PAST_END_SEC)
        return undefined;
      const to = Math.floor(end * 10) / 10;
      if (to <= c.startSec) return undefined;
      clamped.push({ ...c, endSec: to, sentEndSec: c.endSec });
      return to;
    },
    pageSessionId,
  );
  return { bodyMd: body, clamped, episodeRefs };
}

/** `H:MM:SS` or `M:SS`, fraction allowed (the web shows a citation's range as HH:MM:SS). */
const TIMECODE = String.raw`(?:\d{1,2}:[0-5]\d|\d{1,3}):[0-5]\d(?:\.\d+)?`;
/**
 * An episode before a label's timecode, as agents write on pages citing several sessions:
 * "17 51:40", "Ep 17 51:40", "HH 28 1:02:10", "#28 1:02:10", "Ep 28, 1:02:10",
 * "YBT 28 · 1:12:27", "YMH-886 51:40" (#434). At most two tokens — a show code (letters first,
 * or like "2B1C") and one ending in the episode number (up to 4 digits) — so words before a
 * clock time ("Tom at 5:30") are not read as one. A label like "June 12 5:30" still is: its clock
 * then follows the cited range, as every labelled timecode does.
 */
const EPISODE_PREFIX = String.raw`(?:(?:[A-Za-z#][A-Za-z0-9_.#-]{0,11}|\d[A-Za-z][A-Za-z0-9]{0,6})\s)?[A-Za-z#_.-]{0,8}\d{1,4}(?:\s*[·•|,–—-]\s*|\s+)`;
/**
 * A label that starts with a timecode or timecode range, optionally after an episode:
 * "01:01:01", "[1:01:01–1:02:00] …", "Ep 17 51:40".
 */
const TIMECODE_LABEL = new RegExp(
  String.raw`^\[?(?:${EPISODE_PREFIX})?(${TIMECODE})(?:\s*[–—-]\s*(${TIMECODE}))?(?![\d:.])`,
);
const timecodeSec = (tc: string) => tc.split(':').reduce((sec, part) => sec * 60 + Number(part), 0);

/**
 * True when a citation's label starts with a timecode that is not its range (more than a second
 * off `t`, or off `to` for a range label), e.g. [00:01:01](…?t=3661.5): the chip plays the right
 * range, but the Markdown misleads anyone reading the source or an export.
 */
function labelMismatch(c: WikiCitation): boolean {
  const m = TIMECODE_LABEL.exec(c.label);
  if (!m) return false;
  if (Math.abs(timecodeSec(m[1]!) - c.startSec) > 1) return true;
  return m[2] != null && c.endSec != null && Math.abs(timecodeSec(m[2]) - c.endSec) > 1;
}

/** `sec` as a timecode shaped like `like` (H:MM:SS, HH:MM:SS, M:SS or MM:SS), fraction dropped. */
function timecodeLike(sec: number, like: string): string {
  const s = Math.floor(sec);
  const pad = (n: number, w: number) => String(n).padStart(w, '0');
  const parts = like.split(':');
  if (parts.length === 3 || s >= 3600)
    return `${pad(Math.floor(s / 3600), parts.length === 3 ? parts[0]!.length : 2)}:${pad(Math.floor(s / 60) % 60, 2)}:${pad(s % 60, 2)}`;
  return `${pad(Math.floor(s / 60), parts[0]!.length)}:${pad(s % 60, 2)}`;
}

/** A written label's leading timecode (or range), as TIMECODE_LABEL reads it but on raw Markdown. */
const WRITTEN_TIMECODE_LABEL = new RegExp(
  String.raw`^((?:\\?\[)?(?:${EPISODE_PREFIX})?)(${TIMECODE})(?:(\s*[–—-]\s*)(${TIMECODE}))?(?![\d:.])`,
);

/**
 * A body about to be saved with the leading timecode of every label_mismatch citation rewritten to
 * its range (the start, and the end for a range label), keeping the rest of the label and the
 * timecode's shape; and the citations so changed. Agents often label a citation with a rounded or
 * neighbouring time; the range is what plays, so the label follows it.
 */
function relabelCitations(
  bodyMd: string,
  pageSessionId: string | null,
): { bodyMd: string; relabeled: WikiSavedCitations['relabeledCitations'] } {
  const relabeled: WikiSavedCitations['relabeledCitations'] = [];
  const body = setCitationLabels(
    bodyMd,
    (c, written) => {
      if (!labelMismatch(c)) return undefined;
      const m = WRITTEN_TIMECODE_LABEL.exec(written);
      if (!m) return undefined;
      const start = timecodeLike(c.startSec, m[2]!);
      const end =
        m[4] !== undefined && c.endSec != null ? `${m[3]}${timecodeLike(c.endSec, m[4])}` : '';
      const next = `${m[1] ?? ''}${start}${end}${written.slice(m[0].length)}`;
      const entry = { ...c, label: next.replace(/\\(.)/g, '$1').trim(), sentLabel: c.label };
      const key = JSON.stringify(entry);
      if (!relabeled.some((r) => JSON.stringify(r) === key)) relabeled.push(entry);
      return next;
    },
    pageSessionId,
  );
  return { bodyMd: body, relabeled };
}

/**
 * What is wrong with one citation, given its session's audio end from sessionAudioEnds (undefined:
 * not a session the page may cite). The session must be in a show of the page's team that the
 * actor can read (any other session counts as unknown, revealing nothing about it), `to` must be after `t`, the range must end within the
 * session's audio (sessions without measured audio are not range-checked), and a label that
 * starts with a timecode must match the range.
 */
function citationProblem(
  c: WikiCitation,
  end: number | null | undefined,
): WikiCitationProblem | null {
  if (end === undefined) return 'unknown_session';
  if (c.endSec != null && c.endSec <= c.startSec) return 'bad_range';
  if (end != null && (c.endSec ?? c.startSec) > end + AUDIO_END_SLACK_SEC) return 'past_end';
  if (labelMismatch(c)) return 'label_mismatch';
  return null;
}

/**
 * Citation count and bad citations of a page body just saved by wiki.upsert / wiki.patch, with
 * the citations clampCitationEnds changed on the way.
 */
async function savedCitations(
  ctx: Ctx,
  layer: Layer,
  bodyMd: string,
  pageSessionId: string | null,
  clampedCitations: WikiSavedCitations['clampedCitations'],
  relabeledCitations: WikiSavedCitations['relabeledCitations'] = [],
  episodeRefs: NonNullable<WikiSavedCitations['episodeRefs']> = [],
): Promise<Omit<WikiSavedCitations, keyof WikiSavedReview>> {
  const cites = wikiCitations(bodyMd, pageSessionId);
  const ids = [...new Set(cites.map((c) => c.sessionId))];
  const audioEnd = await sessionAudioEnds(ctx, layer, ids);
  const badCitations: WikiSavedCitations['badCitations'] = [];
  for (const c of cites) {
    const problem = citationProblem(c, audioEnd.get(c.sessionId));
    if (problem) badCitations.push({ ...c, problem });
  }
  const brokenCitations = doubleBracketCitations(bodyMd);
  // Document citations count too where the variant has them (Study); AutoLogger: recordings only.
  const docCount = knowledgeExtensions()?.docCitations ? docCitations(bodyMd).length : 0;
  return {
    citationCount: cites.length + docCount,
    badCitations,
    clampedCitations,
    relabeledCitations,
    ...(episodeRefs.length ? { episodeRefs } : {}),
    ...(brokenCitations.length ? { brokenCitations } : {}),
  };
}

/**
 * Check every citation of a show's live pages against its sessions (citationProblem). Reads the
 * citation index; no bodies are parsed.
 */
async function lintCitations(
  ctx: Ctx,
  layer: Layer,
): Promise<{ count: number; bad: WikiLint['badCitations'] }> {
  const cited: { id: string; title: string; kind: PageRow['kind']; cites: WikiCitation[] }[] = [];
  for (const c of await ctx.db
    .select({
      id: pages.id,
      title: pages.title,
      kind: pages.kind,
      sessionId: citations.sessionId,
      startSec: citations.startSec,
      endSec: citations.endSec,
      label: citations.label,
    })
    .from(citations)
    .innerJoin(pages, eq(pages.id, citations.fromPageId))
    .where(and(live, inLayer(layer)))
    .orderBy(asc(pages.kind), asc(pages.title), asc(pages.id), asc(citations.ord))) {
    const { id, title, kind, endSec, ...rest } = c;
    let page = cited[cited.length - 1];
    if (page?.id !== id) {
      page = { id, title, kind, cites: [] };
      cited.push(page);
    }
    page.cites.push({ ...rest, ...(endSec != null ? { endSec } : {}) });
  }
  const ids = [...new Set(cited.flatMap((r) => r.cites.map((c) => c.sessionId)))];
  const audioEnd = await sessionAudioEnds(ctx, layer, ids);
  let count = 0;
  const bad: WikiLint['badCitations'] = [];
  for (const r of cited) {
    const problems: WikiLint['badCitations'][number]['citations'] = [];
    for (const c of r.cites) {
      count++;
      const problem = citationProblem(c, audioEnd.get(c.sessionId));
      if (problem) problems.push({ ...c, problem });
    }
    if (problems.length)
      bad.push({ pageId: r.id, title: r.title, kind: r.kind, citations: problems });
  }
  return { count, bad };
}

/** wiki.lint unheardLinks: seconds around a cited range that still count as heard. */
const HEARD_PAD_SEC = 20;
/** unheardLinks items wiki.lint lists at most (counts.unheardLinks has them all). */
const UNHEARD_LIST_MAX = 40;
/** Citations wiki.lint checks for unheardLinks at most. */
const UNHEARD_MAX_CHECKS = 5000;
/** …and the range of a citation without `to`. */
const HEARD_OPEN_SEC = 60;
/** Name words too common to show that a page's subject is heard. */
const NAME_STOP = new Set(
  'the and for with from show podcast episode part his her our your their bit topic guy girl man woman mom dad'.split(
    ' ',
  ),
);
/** Words of a page's title and aliases that show it is talked about (3+ letters, not common). */
const nameWords = (names: string[]) =>
  new Set(
    names
      .flatMap((n) => n.toLowerCase().split(/[^\p{L}\p{N}]+/u))
      .filter((w) => w.length >= 3 && !NAME_STOP.has(w)),
  );

/**
 * wiki.lint `unheardLinks` (#427): each citation's tagging links (claimTargets, as the graph
 * reads them) to person, bit and topic pages none of whose name words occur in the transcript
 * around the cited range. Sessions without transcript text there are not checked.
 */
async function unheardLinks(
  ctx: Ctx,
  layer: Layer,
  bodies: {
    id: string;
    title: string;
    kind: PageRow['kind'];
    bodyMd: string;
    sessionId: string | null;
  }[],
  byName: Map<string, string>,
  listMax = UNHEARD_LIST_MAX,
): Promise<{ list: WikiLint['unheardLinks']; total: number }> {
  type Check = {
    page: number;
    block: { text: string; markdown: string };
    cite: WikiCitation;
    targets: { link: string; pageId: string }[];
  };
  const checks: Check[] = [];
  for (const [pi, p] of bodies.entries()) {
    for (const block of wikiBlocks(p.bodyMd, p.sessionId)) {
      if (!block.claims.length) continue;
      const targets = claimTargets(block);
      for (const [i, claim] of block.claims.entries()) {
        const resolved = targets[i]!.flatMap((link) => {
          const pageId = byName.get(normTitle(link));
          return pageId && pageId !== p.id ? [{ link, pageId }] : [];
        });
        if (resolved.length)
          checks.push({ page: pi, block, cite: claim.citation, targets: resolved });
      }
    }
  }
  if (!checks.length) return { list: [], total: 0 };
  // Bounded: a huge wiki is checked up to UNHEARD_MAX_CHECKS citations (in page order).
  checks.splice(UNHEARD_MAX_CHECKS);
  const targetIds = [...new Set(checks.flatMap((c) => c.targets.map((t) => t.pageId)))];
  const words = new Map<string, Set<string>>();
  // People only: topics and bits are often talked about without their page's name (run 4: no
  // real mis-tag among them), while a person is named or speaks.
  for (const t of await ctx.db
    .select({ id: pages.id, title: pages.title, aliases: pages.aliases, kind: pages.kind })
    .from(pages)
    .where(inArray(pages.id, targetIds)))
    if (t.kind === 'person') words.set(t.id, nameWords([t.title, ...t.aliases]));
  // The transcript around each cited range, speaker labels included (someone speaking there is
  // heard even unnamed), in one query (sessions of the team you can read).
  const ranges = checks.map((c, i) => ({
    i,
    sourceId: c.cite.sessionId,
    startSec: c.cite.startSec - HEARD_PAD_SEC,
    endSec: (c.cite.endSec ?? c.cite.startSec + HEARD_OPEN_SEC) + HEARD_PAD_SEC,
  }));
  // In a savepoint with a timeout: if the transcripts take too long, lint goes on without this list.
  const heard = await ctx.db
    .transaction(async (tx) => {
      // SET LOCAL in a released savepoint lasts until the outer transaction ends: put the
      // caller's timeout back, so the rest of a save does not run under this one.
      const [{ prev } = { prev: '0' }] = await tx.execute<{ prev: string }>(
        sql`select current_setting('statement_timeout') as prev`,
      );
      await tx.execute(sql`set local statement_timeout = '5s'`);
      const text = await knowledgeHost().sourceText(
        { actor: ctx.actor, db: tx },
        layer.teamId,
        ranges,
      );
      await tx.execute(sql`select set_config('statement_timeout', ${prev}, true)`);
      return text;
    })
    .catch((e) => {
      console.warn(`wiki.lint unheardLinks skipped: ${(e as Error).message}`);
      return new Map<number, string>();
    });
  const heardText = heard;
  const out = new Map<number, WikiLint['unheardLinks'][number]>();
  const raw = (t: string) => (t.length > 300 ? `${t.slice(0, 299)}…` : t.trim());
  let total = 0;
  for (const [i, c] of checks.entries()) {
    const text = heardText.get(i);
    if (!text) continue;
    const heardWords = new Set(text.split(/[^\p{L}\p{N}]+/u));
    const missing = c.targets.filter((t) => {
      const w = words.get(t.pageId);
      // A longer name word also counts inside another word: "yannispappascomedy.com".
      return (
        w?.size &&
        ![...w].some(
          (x) =>
            heardWords.has(x) || heardWords.has(`${x}s`) || (x.length >= 6 && text.includes(x)),
        )
      );
    });
    if (!missing.length) continue;
    if (++total > listMax) continue;
    const p = bodies[c.page]!;
    const entry = out.get(c.page) ?? { pageId: p.id, title: p.title, kind: p.kind, items: [] };
    entry.items.push({
      excerpt: c.block.text.length > 160 ? `${c.block.text.slice(0, 159)}…` : c.block.text,
      markdown: raw(c.block.markdown),
      sessionId: c.cite.sessionId,
      startSec: c.cite.startSec,
      ...(c.cite.endSec !== undefined ? { endSec: c.cite.endSec } : {}),
      links: [...new Set(missing.map((t) => t.link))],
    });
    out.set(c.page, entry);
  }
  return { list: [...out.values()], total };
}

/** wiki.lint's toolWords check, unless the variant turns it off (Study: config toolWords false). */
const lintToolWords = (bodyMd: string): string[] =>
  knowledgeConfig().toolWords === false ? [] : toolWords(bodyMd);

/**
 * A page's layout issues: its kind's fixed sections (layoutIssues), and on a theme page (Study's
 * themeKind) a key-claims list outside 5–12 items.
 */
function pageLayoutIssues(bodyMd: string, kind: string, sessionId: string | null): string[] {
  const issues = layoutIssues(bodyMd, kind, sessionId, knowledgeConfig().layout);
  const themeKind = knowledgeExtensions()?.themeKind;
  const keyClaims = themeKind && kind === themeKind ? themeKeyClaimsIssue(bodyMd) : null;
  return keyClaims ? [...issues, keyClaims] : issues;
}

/** Review items a save lists per kind at most (the counts are complete). */
const SAVED_REVIEW_MAX = 5;

/**
 * The review items wiki.lint would list for one page just saved (#433), so a writer needs no
 * whole-wiki lint after each save: its tagWarnings and unheardLinks as counts plus the first few.
 * Empty when the page has none.
 */
async function pageReview(ctx: Ctx, layer: Layer, row: PageRow): Promise<WikiSavedReview> {
  const warnings = tagWarnings(row.bodyMd, row.sessionId);
  const seconds = proseSeconds(row.bodyMd);
  const wide = wideCitations(row.bodyMd, row.sessionId);
  const tool = lintToolWords(row.bodyMd);
  const layout = pageLayoutIssues(row.bodyMd, row.kind, row.sessionId);
  const unheard = await unheardLinks(
    ctx,
    layer,
    [row],
    await wikiNames(ctx.db, layer, false, ctx),
    SAVED_REVIEW_MAX,
  );
  return {
    reviewItems:
      seconds.length + wide.length + tool.length + layout.length + warnings.length + unheard.total,
    ...(seconds.length ? { proseSeconds: seconds } : {}),
    ...(wide.length ? { wideCitations: wide } : {}),
    ...(tool.length ? { toolWords: tool } : {}),
    ...(layout.length ? { layout } : {}),
    ...(warnings.length
      ? {
          tagWarnings: {
            count: warnings.length,
            blocks: warnings.slice(0, SAVED_REVIEW_MAX).map(({ markdown: _, ...w }) => w),
          },
        }
      : {}),
    ...(unheard.total
      ? {
          unheardLinks: {
            count: unheard.total,
            items: unheard.list.flatMap((p) => p.items.map(({ markdown: _, ...i }) => i)),
          },
        }
      : {}),
  };
}

/** wiki.lint's description for agents (AutoLogger's, byte for byte); the Study note follows. */
const WIKI_LINT_DESCRIPTION =
  'Check the links of a whole show wiki (showId) or of the team\'s shared wiki (teamId) in one call, as the wiki renders them. Read-only. unresolved: pages with [[Target]] / [[Target|label]] links (also [[Target\\|label]] in table cells; links inside code are ignored) matching no page title or alias (case-insensitive, spaces collapsed) — in a show, of the show\'s pages or the team wiki\'s; on a team page, of team pages, then of pages in the team\'s shows for names exactly one show uses (a name two shows use stays unresolved: link a more specific title or alias) — with the missing targets as written — create those pages with wiki_upsert or fix the links. orphans: person, topic and bit pages no other page links to (recaps and question pages are left out; a team page linked only from show pages, or a show page linked only from team pages, is not an orphan). badCitations: pages whose citations (any form, see wiki_upsert) are wrong, each with problem "unknown_session" (no such session in any show of the team that you can read), "bad_range" (to is not greater than t), "past_end" (the range ends after the session\'s audio, audioSeconds in sessions_get; sessions without audio are not checked; saves clamp a `to` at most 5 s past the end, so these overshoot by more or are older) or "label_mismatch" (the label starts with a timecode, e.g. 01:01:01 or 1:01:01–1:02:00, also after an episode as in "Ep 28, 1:12:27" or "YBT 28 · 1:12:27", HH:MM:SS from the session start, more than a second off t / to) — fix them with wiki_patch (saves now rewrite mismatched timecode labels themselves, so label_mismatch only shows on pages saved before that). strayBrackets: pages with `[[` or `]]` that form no link (e.g. a nested link `[[Tom and [[Christina]]\'s Divorce]]`, which shows as plain brackets), or a citation written in double brackets (`[[00:00:11]](@…)`, which saves no citation), with excerpts — fix them. tagWarnings (review, not errors): blocks whose links likely tag citations they are not about, so moments_search / graph_entity file those moments under the wrong pages — reason "story_spread" (a list item with 2–3 citations reads as one story and each of its links tags every citation, but these are in different sessions or over 5 minutes apart: split it into one item per story) or "row_columns" (a table row has link-only cells before its citation, which tag it: move the citation before them or into the cell it supports); an item citing one fact several times with no words between its citations (e.g. "Produced by the [[YMH Network]] [ep 1](…) [ep 2](…) [ep 3](…)") is not flagged, and a flagged item that states one recurring fact with a quote from each episode (its links are about every citation) can be left as it is. proseSeconds (review, not errors): raw session seconds written in prose ("comes back to it at 5577 and 6182"), with excerpts — a reader can\'t use them: cite the moment instead (its label shows the clock); a heuristic, so a number that is not a time can be left. wideCitations (review, not errors): citations spanning more than 180 s outside tables, headings included, each as "<span> s: <excerpt>" (at most 5 per page) — a stretch of the show rather than a moment: split it into one citation per item said, or cut a story heading\'s citation to the story\'s first beat. toolWords (review, not errors): words about how the page was made — "transcript", "transcribed", "diarization", "speaker label", "labelled as", "heard as" — in prose, with excerpts: a reader sees no transcript or labels, so say the uncertainty in a reader\'s words ("one of the hosts", "the name as said on air"). untaggableNames: pages with a title or alias too short to tag topics, events or transcript lines in moments_search (under 3 characters, unless it is 2 capitals or a capital and a digit like "AI" or "F1", which tag as that exact word) — links and citations still work; add a longer alias if the free text should match. nameClashes: names (a title or alias, lowercased) that several pages of this wiki carry, each with the pages and whether the name is their title or an alias, and resolvesTo (the page a [[link]] reaches: titles win, then the first alias; the other page never gets those links) — same kind: probably one person or thing twice, merge them with wiki_merge; different kinds: different things sharing a name, so give one a more specific alias (saves refuse new aliases that clash, but older ones stay until fixed). unheardLinks (review, not errors): citations whose block links a PERSON page that is neither named (title or alias words) nor a speaker label in the cited transcript range ±20 s — usually a link that belongs to another citation, or a summary sentence citing the opening, so the moment is filed under the wrong person: move the link or the citation. goneSessions: pages whose sessionId names a session that no longer exists (a save raced the session\'s delete; the worker\'s sweep unlinks them): relink with wiki_upsert sessionId or leave it to the sweep. Each item gives the page, an excerpt, the block\'s raw `markdown` (for a wiki_patch find), sessionId, startSec, endSec and the links; at most 40 items are listed (counts.unheardLinks has the total: lint again after fixing). A flagged item that is right as it is (e.g. the person is meant but referred to as "he") can be left; say so in your report. layout (review, not errors): pages that depart from their kind\'s fixed sections, the layout a site extracts by heading (graph_export chunks) — recap (session): ## Summary, ## Main stories (a ### per story), ## Iconic moments, ## Also in this episode; person, topic and bit: ## Summary, ## Iconic moments, ## Appearances; hub: ## Summary, ## Iconic moments, ## Episode guide (each table row linking a recap also cites it); other ## sections may sit between them; question pages have none — each issue a sentence: a missing or misplaced section, text above Summary other than **Label:** metadata lines, a Summary citing more than one moment, or an Iconic moments item that is not one line `- **Title** — Speaker: "the line as said" [cite]` (the quote last, at most 400 characters, citing at most 90 s). A hand-written wiki that does not use this layout can ignore them. counts: pages, distinct links, unresolved links, orphans, citations, bad citations, stray brackets, prose seconds, wide citations, tool words, tag warnings, untaggable names, name clashes, unheard links, layout issues. Narrowing (optional; counts always stay the whole wiki\'s, so compare them between runs): countsOnly: true returns every item list empty ([]) with the full counts; only (list keys, e.g. ["unresolved", "layout"]) keeps just those lists, the others empty (an unknown key is bad_request naming the lists); pageIds keeps the items of those pages only (a nameClashes item when any of its pages is one); updatedSince (an ISO date or date-time, e.g. 2026-12-01) keeps the items of pages changed at or after it (updatedAt) — e.g. lint only the pages you just wrote. They combine.';

defineOp({
  name: 'wiki.lint',
  // A getter: the variant's wording and the Study note follow the config when the description is
  // read, not import order.
  get description() {
    return opDescription('wiki.lint', WIKI_LINT_DESCRIPTION) + studyLintNote();
  },
  kind: 'read',
  surfaces: ['web', 'mcp'],
  async run(ctx, { showId, teamId, countsOnly, only, pageIds, updatedSince }): Promise<WikiLint> {
    const layer = await requireLayer(ctx, { showId, teamId }, 'read');
    if (only) {
      const known = lintListKeys();
      const unknown = only.filter((k) => !known.includes(k));
      if (unknown.length)
        throw badRequest(
          `only: unknown key${unknown.length > 1 ? 's' : ''} ${unknown.map((k) => `"${k}"`).join(', ')}; the lists are ${known.join(', ')}`,
        );
    }
    const rows = await ctx.db
      .select({ id: pages.id, title: pages.title, kind: pages.kind })
      .from(pages)
      .where(and(live, inLayer(layer)))
      .orderBy(asc(pages.kind), asc(pages.title));
    const byName = await wikiNames(ctx.db, layer, false, ctx);
    // The link index of the layer's live pages, in each body's order (no bodies are parsed).
    const targetsOf = new Map<string, { target: string; norm: string }[]>();
    for (const l of await ctx.db
      .select({ from: links.fromPageId, target: links.target, norm: links.targetNorm })
      .from(links)
      .innerJoin(pages, eq(pages.id, links.fromPageId))
      .where(and(live, inLayer(layer)))
      .orderBy(asc(links.fromPageId), asc(links.ord))) {
      const list = targetsOf.get(l.from) ?? [];
      list.push(l);
      targetsOf.set(l.from, list);
    }
    const linked = new Set<string>();
    // A theme page (Study) lists every page of its community: those links don't make a page
    // reachable, and nothing links a theme, so themes are never orphans.
    const themeKind = knowledgeExtensions()?.themeKind;
    const unresolved: WikiLint['unresolved'] = [];
    let linkCount = 0;
    let unresolvedLinks = 0;
    for (const r of rows) {
      const missing: string[] = [];
      for (const t of targetsOf.get(r.id) ?? []) {
        linkCount++;
        const target = byName.get(t.norm);
        if (!target) missing.push(t.target);
        else if (target !== r.id && r.kind !== themeKind) linked.add(target);
      }
      if (missing.length) {
        unresolvedLinks += missing.length;
        unresolved.push({ pageId: r.id, title: r.title, kind: r.kind, targets: missing });
      }
    }
    // A show page is also linked from team pages that reach it (wikiNames for the team layer).
    if (layer.showId) {
      const teamNames = await wikiNames(ctx.db, { showId: null, teamId: layer.teamId });
      for (const l of await ctx.db
        .select({ norm: links.targetNorm })
        .from(links)
        .innerJoin(pages, eq(pages.id, links.fromPageId))
        .where(and(live, isNull(pages.showId), eq(pages.teamId, layer.teamId)))) {
        const target = teamNames.get(l.norm);
        if (target) linked.add(target);
      }
      // …and from other shows' pages, by names only this show uses (unless a team page takes them).
      const across = await teamShowNames(ctx.db, layer.teamId);
      const teamOwn = await wikiNames(ctx.db, { showId: null, teamId: layer.teamId }, true);
      for (const l of await ctx.db
        .select({ norm: links.targetNorm })
        .from(links)
        .innerJoin(pages, eq(pages.id, links.fromPageId))
        .where(
          and(
            live,
            inArray(pages.showId, await knowledgeHost().readableSpaces(ctx, layer.teamId)),
            ne(pages.showId, layer.showId),
          ),
        )) {
        const target = across.get(l.norm);
        if (target && !teamOwn.has(l.norm)) linked.add(target);
      }
    }
    // Team pages are also linked from the team's shows, where no show page takes the name.
    if (!layer.showId) {
      const fromShows = await ctx.db
        .select({ showId: pages.showId, norm: links.targetNorm })
        .from(links)
        .innerJoin(pages, eq(pages.id, links.fromPageId))
        .where(
          and(live, inArray(pages.showId, await knowledgeHost().teamSpaces(ctx.db, layer.teamId))),
        );
      const shadowed = await shadowedNames(ctx.db, [...new Set(fromShows.map((r) => r.showId!))]);
      for (const l of fromShows) {
        const target = byName.get(l.norm);
        if (target && !shadowed.get(l.showId!)?.has(l.norm)) linked.add(target);
      }
    }
    const orphans = rows
      .filter(
        (r) =>
          r.kind !== 'session' &&
          r.kind !== 'question' &&
          r.kind !== 'hub' &&
          r.kind !== themeKind &&
          !linked.has(r.id),
      )
      .map((r) => ({ pageId: r.id, title: r.title, kind: r.kind }));
    const cites = await lintCitations(ctx, layer);
    // Bodies are parsed only for what the link and citation indexes can't show.
    const strayBrackets: WikiLint['strayBrackets'] = [];
    const rawSeconds: WikiLint['proseSeconds'] = [];
    const wide: WikiLint['wideCitations'] = [];
    const tool: WikiLint['toolWords'] = [];
    const tagged: WikiLint['tagWarnings'] = [];
    const untaggable: WikiLint['untaggableNames'] = [];
    const layouts: WikiLint['layout'] = [];
    const holders = new Map<string, WikiLint['nameClashes'][number]['pages']>();
    const bodies: {
      id: string;
      title: string;
      kind: PageRow['kind'];
      bodyMd: string;
      sessionId: string | null;
    }[] = [];
    for (const p of await ctx.db
      .select({
        id: pages.id,
        title: pages.title,
        kind: pages.kind,
        aliases: pages.aliases,
        bodyMd: pages.bodyMd,
        sessionId: pages.sessionId,
      })
      .from(pages)
      .where(and(live, inLayer(layer)))
      .orderBy(asc(pages.kind), asc(pages.title))) {
      const excerpts = strayLinkBrackets(p.bodyMd);
      if (excerpts.length)
        strayBrackets.push({ pageId: p.id, title: p.title, kind: p.kind, excerpts });
      const seconds = proseSeconds(p.bodyMd);
      if (seconds.length)
        rawSeconds.push({ pageId: p.id, title: p.title, kind: p.kind, excerpts: seconds });
      const spans = wideCitations(p.bodyMd, p.sessionId);
      if (spans.length) wide.push({ pageId: p.id, title: p.title, kind: p.kind, excerpts: spans });
      const words = lintToolWords(p.bodyMd);
      if (words.length) tool.push({ pageId: p.id, title: p.title, kind: p.kind, excerpts: words });
      const blocks = tagWarnings(p.bodyMd, p.sessionId);
      if (blocks.length) tagged.push({ pageId: p.id, title: p.title, kind: p.kind, blocks });
      const issues = pageLayoutIssues(p.bodyMd, p.kind, p.sessionId);
      if (issues.length) layouts.push({ pageId: p.id, title: p.title, kind: p.kind, issues });
      for (const [n, as] of [
        [p.title, 'title'] as const,
        ...p.aliases.map((a) => [a, 'alias'] as const),
      ]) {
        const list = holders.get(normTitle(n)) ?? [];
        if (!list.some((h) => h.pageId === p.id))
          list.push({ pageId: p.id, title: p.title, kind: p.kind, as });
        holders.set(normTitle(n), list);
      }
      const short = [p.title, ...p.aliases].filter((n) => !taggableName(n));
      if (short.length)
        untaggable.push({ pageId: p.id, title: p.title, kind: p.kind, names: short });
      bodies.push(p);
    }
    const own = await wikiNames(ctx.db, layer, true);
    const nameClashes: WikiLint['nameClashes'] = [...holders]
      .filter(([, list]) => list.length > 1)
      .map(([name, list]) => ({ name, resolvesTo: own.get(name)!, pages: list }));
    const unheard = await unheardLinks(ctx, layer, bodies, byName);
    // Pages naming a session of this show that no longer exists (a write raced its delete).
    const linkedSessions = await ctx.db
      .select({ id: pages.id, title: pages.title, kind: pages.kind, sessionId: pages.sessionId })
      .from(pages)
      .where(and(live, inLayer(layer), isNotNull(pages.sessionId)));
    const existing = new Set(
      layer.showId
        ? (await knowledgeHost().spaceSources(ctx, [layer.showId])).map((s) => s.id)
        : [],
    );
    const goneSessions = linkedSessions
      .filter((p) => !existing.has(p.sessionId!))
      .map((p) => ({ pageId: p.id, title: p.title, kind: p.kind, sessionId: p.sessionId! }));
    const result: WikiLint = {
      goneSessions,
      unresolved,
      orphans,
      badCitations: cites.bad,
      strayBrackets,
      proseSeconds: rawSeconds,
      wideCitations: wide,
      toolWords: tool,
      tagWarnings: tagged,
      untaggableNames: untaggable,
      nameClashes,
      layout: layouts,
      unheardLinks: unheard.list,
      counts: {
        pages: rows.length,
        links: linkCount,
        unresolvedLinks,
        orphans: orphans.length,
        citations: cites.count,
        badCitations: cites.bad.reduce((n, p) => n + p.citations.length, 0),
        strayBrackets: strayBrackets.reduce((n, p) => n + p.excerpts.length, 0),
        proseSeconds: rawSeconds.reduce((n, p) => n + p.excerpts.length, 0),
        wideCitations: wide.reduce((n, p) => n + p.excerpts.length, 0),
        toolWords: tool.reduce((n, p) => n + p.excerpts.length, 0),
        tagWarnings: tagged.reduce((n, p) => n + p.blocks.length, 0),
        untaggableNames: untaggable.reduce((n, p) => n + p.names.length, 0),
        nameClashes: nameClashes.length,
        unheardLinks: unheard.total,
        goneSessions: goneSessions.length,
        layout: layouts.reduce((n, p) => n + p.issues.length, 0),
      },
    };
    // Study extensions (off for AutoLogger: the result keeps its exact shape).
    if (knowledgeExtensions()) {
      result.study = await studyLint(ctx.db, layer.showId, bodies, byName);
      // counts.citations covers document citations too (study.counts.docCitations is that part).
      result.counts.citations += result.study.counts.docCitations;
    }
    // Narrowing: item lists only (counts stay those of the whole wiki).
    let keepPage: ((id: string) => boolean) | null = null;
    if (pageIds || updatedSince) {
      const wanted = new Set(pageIds ?? []);
      const fresh = updatedSince
        ? new Set(
            (
              await ctx.db
                .select({ id: pages.id })
                .from(pages)
                .where(and(live, inLayer(layer), gte(pages.updatedAt, new Date(updatedSince))))
            ).map((r) => r.id),
          )
        : null;
      keepPage = (id) => (!pageIds || wanted.has(id)) && (!fresh || fresh.has(id));
    }
    if (countsOnly || only || keepPage)
      narrowLint(result, {
        countsOnly: countsOnly === true,
        only: only ? new Set(only) : null,
        keepPage,
        titles: new Map(bodies.map((b) => [b.title, b.id])),
      });
    return result;
  },
});

variantDescribed(
  defineOp({
    name: 'wiki.get',
    description:
      'Read a wiki page by pageId, or by showId + title (aliases match too; case and extra spaces are ignored, as in [[links]]; a title the show has no page for finds the team wiki\'s page, just as a [[link]] on a show page does — teamId is then set on the result), or by teamId + title for the team\'s shared wiki. Includes backlinkCount and backlinks (the pages linking here, first 50 by title; when backlinkCount is larger, wiki_list with linksTo = this pageId pages through all of them); backlinks: false leaves the list out (backlinkCount stays). section (optional) returns only the part of the body under one heading, its subsections included: a heading trail as wiki_search\'s `section` gives it ("Episode guide", "Bits > Running gags") or a heading\'s own text, case ignored (# headings only); bodyMd then holds that part and `partial` { section, bodyChars } says so — never save a partial body back with wiki_upsert (use wiki_patch). A heading that matches nothing or several is bad_request listing the page\'s headings. sourceChanges (only when there are some): sessions the page cites whose transcript changed after the page was last saved — [{ kind "transcript_edited" (words or speakers changed in or within 5 s of a cited range; ranges lists the edited ranges, seconds) or "retranscribed" (the whole transcript was replaced: a re-transcription, or a switch to another of its runs), sourceId (the session), at, citations (how many of the page\'s citations of it are touched) }]: re-read those ranges (transcript_text) and fix what the page says, or save it unchanged once checked (a save after the change clears it). To read many pages in one call use wiki_list with include "summary" or "body".',
    kind: 'read',
    surfaces: ['web', 'mcp'],
    async run(ctx, input) {
      const { pageId, showId, teamId, title, section, backlinks } = input;
      // claims: in a variant's catalog only (knowledgeOpInputsFor).
      const { claims } = input as { claims?: string[] };
      if (section && claims) throw badRequest('Give section or claims, not both.');
      if (claims && !knowledgeExtensions()?.claimKinds?.length)
        throw badRequest('This wiki has no claims.');
      const read = async (row: PageRow) => {
        const page = pageExcerpt(await fullPage(ctx, row, { backlinks }), { section, claims });
        const changed = (await sourceChangesIn(ctx, await layerOf(ctx.db, row), [row])).get(row.id);
        return changed ? { ...page, sourceChanges: changed } : page;
      };
      if (pageId) return read(await loadPage(ctx, pageId, 'read'));
      if ((!showId && !teamId) || !title)
        throw badRequest('Give pageId, or showId (or teamId) and title.');
      const layer = await requireLayer(ctx, { showId, teamId }, 'read');
      const row = await findByTitle(ctx, layer, title, !layer.showId);
      if (!row) throw notFound('Wiki page');
      // A name only another show of the team uses resolves there, as a [[link]] does.
      if (row.showId && row.showId !== layer.showId)
        await requireSpace(ctx, row.showId, 'read').catch(() => {
          throw notFound('Wiki page');
        });
      return read(row);
    },
  }),
);

/**
 * wiki.get `section` / `claims`: the page with bodyMd cut down to that part, and `partial` saying
 * what it holds. A heading that matches nothing (or several) and claims the page doesn't have are
 * bad_request naming what the page has, so the agent can ask again.
 */
function pageExcerpt(page: WikiPage, want: { section?: string; claims?: string[] }): WikiPage {
  const body = page.bodyMd;
  if (want.section) {
    const ex = sectionExcerpt(body, want.section);
    if (ex.trail === null) {
      const list = ex.matches.slice(0, 40).join('; ');
      // Several headings with the very same trail: no section argument tells them apart.
      const twins = new Set(ex.matches).size < ex.matches.length;
      throw badRequest(
        ex.ambiguous && twins
          ? `“${page.title}” has several headings “${ex.matches[0]}” with the same trail; read the page without section, or find the lines with wiki_list find.`
          : ex.ambiguous
            ? `“${want.section}” matches several headings on “${page.title}”: ${list}. Pass the whole trail (headings joined by " > ").`
            : ex.matches.length
              ? `“${page.title}” has no heading “${want.section}”. Its headings: ${list}${ex.matches.length > 40 ? '…' : ''}.`
              : `“${page.title}” has no headings; read it without section.`,
      );
    }
    return {
      ...page,
      bodyMd: ex.markdown,
      partial: { section: ex.trail.join(' > '), bodyChars: body.length },
    };
  }
  if (want.claims) {
    const items = claimItems(body);
    const byAnchor = new Map(items.map((c) => [c.anchor, c.markdown]));
    const found = [...new Set(want.claims)].filter((a) => byAnchor.has(a));
    const missing = [...new Set(want.claims)].filter((a) => !byAnchor.has(a));
    if (!found.length)
      throw badRequest(
        items.length
          ? `“${page.title}” has no ${missing.join(', ')}; its claims are ${items[0]!.anchor} to ${items.at(-1)!.anchor} (${items.length}).`
          : `“${page.title}” has no ## Claims section.`,
      );
    return {
      ...page,
      bodyMd: found.map((a) => byAnchor.get(a)!).join('\n'),
      partial: {
        claims: found,
        ...(missing.length ? { missingClaims: missing } : {}),
        bodyChars: body.length,
      },
    };
  }
  return page;
}

/** wiki.list `find`: raw lines returned per page, and the longest kept of a line. */
const FIND_LINES_MAX = 10;
const FIND_LINE_MAX_CHARS = 2000;

/**
 * wiki.list `find` (#428): the pages of a wiki with a body line holding `find` (case-insensitive)
 * in its raw Markdown or its readable text, with those lines as raw Markdown.
 */
async function pagesWithLines(
  ctx: Ctx,
  layer: Layer,
  find: string,
  kind: PageRow['kind'] | undefined,
): Promise<Map<string, NonNullable<WikiListItem['lines']>>> {
  const norm = (t: string) => t.replace(/\s+/g, ' ').toLowerCase();
  const q = norm(find);
  // The longest word of `find` must be in the raw body: a cheap filter before reading bodies.
  const word = q.split(/[^\p{L}\p{N}]+/u).sort((a, b) => b.length - a.length)[0] ?? '';
  const rows = await ctx.db
    .select({ id: pages.id, bodyMd: pages.bodyMd })
    .from(pages)
    .where(
      and(
        live,
        inLayer(layer),
        kind ? eq(pages.kind, kind) : undefined,
        word ? ilike(pages.bodyMd, `%${word.replace(/[\\%_]/g, (c) => `\\${c}`)}%`) : undefined,
      ),
    );
  const out = new Map<string, NonNullable<WikiListItem['lines']>>();
  for (const row of rows) {
    const lines: NonNullable<WikiListItem['lines']> = [];
    for (const [i, line] of row.bodyMd.split('\n').entries()) {
      if (lines.length >= FIND_LINES_MAX) break;
      if (
        norm(line).includes(q) ||
        norm(plainText(line)).includes(q) ||
        norm(plainText(line, { citations: false })).includes(q)
      )
        lines.push({
          line: i + 1,
          markdown:
            line.length > FIND_LINE_MAX_CHARS ? `${line.slice(0, FIND_LINE_MAX_CHARS)}…` : line,
        });
    }
    if (lines.length) out.set(row.id, lines);
  }
  return out;
}

/** wiki.list include "body": a page of bodies stops before passing this many characters. */
const LIST_BODY_MAX_CHARS = 40_000;

variantDescribed(
  defineOp({
    name: 'wiki.createUpload',
    description:
      "Send a long page body as a file instead of inlining it in a tool call (saves output tokens when you drafted the Markdown in a local file). showId from shows_list (needs write access to the show), or teamId for a page of the team wiki. Returns { uploadId, uploadUrl, expiresAt, curl }: PUT the UTF-8 Markdown file to uploadUrl (a short AutoLogger URL; no sign-in or headers needed, the uploadId in it is the credential) within 2 hours — `curl` is that command ready to run, `curl -sfT FILE <uploadUrl>` with FILE to replace by your file's path (e.g. recap.md) — then pass uploadId as bodyUploadId to wiki_upsert (instead of bodyMd) or as appendUploadId to wiki_patch (instead of append) for a page of this wiki. A PUT may be repeated (the last one counts) until a save uses the upload. For several pages, pass `count` (up to 50): `uploads` then lists that many { uploadId, uploadUrl }, one per page (the first is also the top-level uploadId), sharing expiresAt — run `curl -sfT <file> <uploadUrl>` for each. The file is read exactly as bodyMd would be (at most 100000 characters, same citation forms) and deleted once a save uses it, so each uploadId works once; an uploaded file left unused is removed after a few hours. Writes nothing else.",
    kind: 'write',
    surfaces: ['mcp'],
    async run(ctx, { showId, teamId, count }) {
      const layer = await requireLayer(ctx, { showId, teamId }, 'write');
      const storage = knowledgeHost().storage;
      storage.require();
      const expires = new Date(Date.now() + storage.urlTtlSec * 1000);
      // 26 random base32 characters (130 bits): the id is the upload's only credential.
      const slots = Array.from({ length: count ?? 1 }, () => {
        const id = newId('wup', 26);
        return { id, objectKey: uploadKey(layer, id), expiresAt: expires };
      });
      await ctx.db.insert(wikiUploads).values(slots);
      const uploads = slots.map((u) => ({
        uploadId: u.id,
        uploadUrl: storage.uploadUrl(u.id),
      }));
      return {
        ...uploads[0]!,
        expiresAt: expires.toISOString(),
        curl: `curl -sfT FILE ${uploads[0]!.uploadUrl}`,
        ...(count !== undefined ? { uploads } : {}),
      };
    },
  }),
);

const uploadKey = (layer: Layer, uploadId: string) =>
  knowledgeHost().storage.uploadKey(
    layer.showId ? { showId: layer.showId } : { teamId: layer.teamId },
    uploadId,
  );

/** The text of a wiki.createUpload file for this wiki, and its key (delete it once saved). */
async function readUpload(
  layer: Layer,
  uploadId: string,
  field: string,
): Promise<{ text: string; key: string }> {
  const storage = knowledgeHost().storage;
  storage.require();
  const missing = () =>
    conflict(
      `Nothing was uploaded for ${field} ${uploadId} in this wiki: PUT the file to the uploadUrl of wiki_createUpload first (curl -sfT FILE <uploadUrl>; it works for 2 hours), or it was already used by a save — create a new upload.`,
    );
  if (!/^wup_[0-9a-z]+$/.test(uploadId)) throw missing();
  const key = uploadKey(layer, uploadId);
  const head = await storage.head(key);
  if (!head) throw missing();
  if (head.size > storage.maxBytes)
    throw badRequest(`The ${field} file is larger than ${storage.maxBytes} bytes.`);
  const bytes = await storage.getBytes(key);
  if (!bytes) throw missing();
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw badRequest(`The ${field} file is not UTF-8 text.`);
  }
  text = text.replace(/^\uFEFF/, '');
  if (text.length > 100_000) throw badRequest(`The ${field} file holds over 100000 characters.`);
  return { text, key };
}

/** Aliases a page may have (as the wiki.upsert / wiki.patch input allows). */
const MAX_ALIASES = 50;

/**
 * Refuse aliases a page is given that another live page of its wiki already carries as a title or
 * alias: a [[link]] can reach only one page per name, so the second would silently lose it.
 * Aliases the page already had are left alone (an older clash is wiki.lint's nameClashes).
 */
async function refuseAliasClashes(
  ctx: Ctx,
  layer: Layer,
  page: { id: string; title: string; aliases: string[] } | null,
  aliases: string[],
): Promise<void> {
  const had = new Set([page?.title ?? '', ...(page?.aliases ?? [])].map(normTitle));
  const added = aliases.filter((a) => !had.has(normTitle(a)));
  if (!added.length) return;
  const own = await ctx.db
    .select({ id: pages.id, title: pages.title, aliases: pages.aliases })
    .from(pages)
    .where(and(live, inLayer(layer), page ? ne(pages.id, page.id) : undefined));
  const taken = new Map<string, { id: string; title: string }>();
  for (const r of own)
    for (const n of [r.title, ...r.aliases]) taken.set(normTitle(n), { id: r.id, title: r.title });
  const clashes = added.flatMap((a) => {
    const other = taken.get(normTitle(a));
    return other ? [`“${a}” (on “${other.title}”, pageId ${other.id})`] : [];
  });
  if (clashes.length)
    throw conflict(
      `Another page of this wiki already has the name ${clashes.join(', ')}: a [[link]] reaches only one page per name. Nothing was saved. If it is the same person or thing, merge the pages with wiki_merge; if not, give this page a more specific alias (e.g. with a qualifier in parentheses).`,
    );
}

/**
 * wiki.upsert / wiki.patch `strictCitations`: refuse a save whose stored body has citations
 * wiki.lint would flag (source ranges, double-bracketed citations and, in a variant with document
 * citations, quotes not found in an approved document). Throwing rolls the whole save back.
 */
async function refuseBadCitations(
  ctx: Ctx,
  row: PageRow,
  cited: Pick<WikiSavedCitations, 'badCitations' | 'brokenCitations'>,
): Promise<void> {
  const range = (c: { startSec: number; endSec?: number | null }) =>
    c.endSec != null ? `${c.startSec}-${c.endSec}` : `${c.startSec}`;
  const problems = [
    ...cited.badCitations.map((c) => `[${c.label}](@${c.sessionId}:${range(c)}): ${c.problem}`),
    ...(cited.brokenCitations ?? []).map(
      (b) => `${b}: written in double brackets, saves no citation`,
    ),
    ...(await docCitationProblems(ctx.db, row.showId, row.bodyMd)).map(
      (d) => `[${d.label}](@doc:${d.docId}): ${d.status}`,
    ),
  ];
  // A claim line over the cap (Study claim pages): parallel writers each adding a citation
  // would otherwise push it past MAX_CLAIM_CITATIONS; the page lock makes the later one fail here.
  const crowded = knowledgeExtensions()?.claimKinds?.includes(row.kind)
    ? crowdedClaims(row.bodyMd, row.sessionId).map((c) => {
        const text = c.text.length > 80 ? `${c.text.slice(0, 79)}…` : c.text;
        return `claim ${c.anchor} ("${text}"): ${c.citations} citations, at most ${MAX_CLAIM_CITATIONS} — keep the strongest; cite yours on your source page's ## Supports instead`;
      })
    : [];
  if (!problems.length && !crowded.length) return;
  const all = [...problems, ...crowded];
  const shown = all.slice(0, 10).join('; ');
  const more = all.length > 10 ? ` (and ${all.length - 10} more)` : '';
  const what = [
    problems.length
      ? `${problems.length} citation${problems.length === 1 ? '' : 's'} would be flagged by wiki_lint`
      : '',
    crowded.length
      ? `${crowded.length} claim${crowded.length === 1 ? ' has' : 's have'} more than ${MAX_CLAIM_CITATIONS} citations`
      : '',
  ]
    .filter(Boolean)
    .join(' and ');
  throw badRequest(
    `strictCitations: nothing was saved. ${what}: ${shown}${more}. Fix ${all.length === 1 ? 'it' : 'them'} and save again (problems are as wiki_lint describes them), or leave out strictCitations to save now and fix afterwards.`,
  );
}

/** Remove a body upload once its save went through; a leftover is swept later. */
async function dropUpload(ctx: Ctx, key: string | undefined) {
  if (!key) return;
  // The slot goes too, so the short URL no longer accepts a PUT for a used upload.
  await ctx.db.delete(wikiUploads).where(eq(wikiUploads.objectKey, key));
  await knowledgeHost()
    .storage.delete(key)
    .catch((e) => console.warn(`could not delete wiki upload ${key}: ${(e as Error).message}`));
}

variantDescribed(
  defineOp({
    name: 'wiki.upsert',
    description:
      'Create or update a wiki page in a show wiki (showId) or in the team\'s shared wiki (teamId, from teams_list; every team member can edit it). Use the team wiki for people, recurring bits and topics that appear in several shows of the team: a [[link]] on any show page reaches a team page by title or alias unless that show has its own page of that name. A team page, or a page of another show of the team, can also [[link]] a show page (a hub, recap or bit) by its title or alias when exactly one of the team\'s shows has a page of that name (and, for a show page, neither its own show nor the team wiki has one). Team pages can\'t be recaps (kind "session") and have no sessionId, so cite with the long or @<sessionId>: forms. Any page — show or team — may cite sessions of any show of the team (e.g. a guest\'s page in one show citing their appearance on another; such citations are moments of the citing show\'s graph too); a session outside the team, or of a show you can\'t read, is reported as unknown_session. Either way, a session can also be named by its show\'s code and episode number instead of its id: `[label](@HH-28:3173-3228)` (code from shows_list, episode from sessions_list) is rewritten on save to `@<sessionId>:3173-3228` when exactly one session of the team\'s shows has that code and episode (otherwise it is reported as unknown_session) — so a later wiki_patch `find` must use the stored id. Creating a show page whose title is a team page\'s fails with conflict (edit the team page instead, or move it with wiki_move). Without pageId, a page with the same title (or alias) in that wiki is updated (keeping its title), otherwise a new one is created; pass pageId to rename. bodyMd is raw Markdown, stored as sent (except the citation clamping below): write real newlines and quotes, not JSON escapes like \\n or \\". For a long body you drafted in a local file, pass bodyUploadId (from wiki_createUpload, after PUTting the file) instead of bodyMd so you do not resend it inline. Link pages with [[Title]] or [[Title|label]]. Kind "session" = a recap tied to sessionId; a session has at most one recap: creating a second one (another title, or another page moved onto that session) fails with conflict naming the existing recap — update that one. Kind "hub" = the show\'s main page (format, hosts, sponsors, episode guide): show wikis only, at most one per show (a second fails with conflict naming the first). Kind "question" = an answered question: title = the question as asked (e.g. "When did Dana talk about her dog?"), bodyMd = the answer with a citation for every claim. ' +
      "Citations (prefer them to bare timecodes on every page kind) link a range of a session: [label](/sessions/<sessionId>?t=<startSec>&to=<endSec>), seconds from the session start (the @seconds of transcript_text), `to` optional and greater than t, e.g. [Dana on the dog](/sessions/ses_abc?t=754.2&to=811). The range must end within the session's audio (audioSeconds in sessions_get / sessions_list); a `to` up to 5 s past the end is clamped to it on save. The web shows a chip that plays the range. Short forms save tokens and work the same: on a page with a sessionId (every recap) [label](@<startSec>-<endSec>) or [@<startSec>-<endSec>] (no label) cite that session; on any page [label](@<sessionId>:<startSec>-<endSec>) or [@<sessionId>:<startSec>-<endSec>]; -<endSec> is optional. A sessionless short form on a page without a sessionId is a bad_request. " +
      'Every save keeps a revision; to change a few sentences use wiki_patch instead of resending the body. baseRevision (optional; `revision` from wiki_get / wiki_list): when the page has moved on since (another save, or an undo) the call fails with conflict naming the current revision and who changed it, and nothing is saved — re-read, redo the edit, retry. Send it when rewriting a page you read earlier so a concurrent human edit is not overwritten; without it the last write wins. create: true (optional; not with pageId or baseRevision) only creates: when the wiki already has a page with that title or alias the call fails with conflict naming it, and nothing is saved — pass it whenever you mean a new page, so a page another agent made in parallel is never silently replaced. strictCitations: true (optional) refuses the save when the saved body has a citation wiki_lint would flag (a badCitations or brokenCitations item): bad_request lists each one and nothing is saved; without it the page is saved and the problems are only reported. ' +
      'Returns the saved page with body and backlinks, but agents get only { id, title, kind, revision, unresolvedLinks, citationCount, badCitations, clampedCitations, relabeledCitations } by default (compact; pass compact: false for the page), unresolvedLinks = [[link]] targets matching no page title or alias yet (create those pages or fix the links). Both shapes include citationCount (citations in the saved body, repeats counted); badCitations, the citations wiki_lint would flag, in body order: [{ sessionId, startSec, endSec?, label, problem }], problem "unknown_session" | "bad_range" | "past_end" | "label_mismatch" (see wiki_lint; the page is saved anyway, fix with wiki_patch; a `to`-less citation past the audio end is reported as past_end, not clamped); and clampedCitations: [{ sessionId, startSec, endSec (stored), sentEndSec, label }] — when not empty the stored body differs from what you sent, so a later wiki_patch `find` must use the stored `to`; and relabeledCitations: [{ sessionId, startSec, endSec?, label (stored), sentLabel }] — a citation whose label starts with a timecode (HH:MM:SS, or a range; an episode may come first, e.g. "YBT 28 · 1:12:27") that is more than a second off its range gets that timecode rewritten to the range on save (the rest of the label is kept), so you never need to fix label_mismatch yourself; a later `find` must use the stored label; and episodeRefs (only when the body named sessions as `@CODE-EP:`): [{ ref, sessionId }], each ref once — the body stores `@<sessionId>:` there; and brokenCitations (only when there are some): citations written in double brackets, e.g. `[[00:00:11]](@ses_…:11-20)`, which save NO citation (the [[…]] reads as a page link) — fix each to `[00:00:11](@ses_…:11-20)` with wiki_patch. and the page\'s own review items, as wiki_lint lists them: reviewItems (how many in all; 0 means the page was checked and has none) and, each only when the page has some, proseSeconds (excerpts where raw seconds are written in prose), wideCitations (citations over 180 s outside tables), toolWords (words like "transcript" or "labelled as" in prose), layout (where the page departs from its kind\'s fixed sections, as wiki_lint layout describes), tagWarnings { count, blocks: [{ excerpt, links, reason }] } and unheardLinks { count, items: [{ excerpt, sessionId, startSec, endSec?, links }] }, the first 5 of each — so you can fix a page right after saving it, without linting the whole wiki. unresolvedLinks is a snapshot at the moment of the save (pages other writers are saving in parallel may still be listed); run wiki_lint at the end as the final check. To change only a page\'s aliases, use wiki_patch { pageId, aliases }. An alias another page of the wiki already has as its title or alias fails with conflict naming it (a [[link]] reaches one page per name): merge the pages with wiki_merge if they are the same, else pick a more specific alias.',
    kind: 'write',
    surfaces: ['web', 'mcp'],
    async run(ctx, input) {
      const layer = await requireLayer(ctx, input, 'write');
      if (!layer.showId && (input.kind === 'session' || input.sessionId))
        throw badRequest(
          'Team wiki pages are not tied to a session: session recaps (kind "session", sessionId) belong in the show wiki (showId).',
        );
      const upload = input.bodyUploadId
        ? await readUpload(layer, input.bodyUploadId, 'bodyUploadId')
        : undefined;
      const bodyMd = upload?.text ?? input.bodyMd ?? '';
      if (input.kind === 'session' && !input.sessionId)
        throw badRequest('Session pages need a sessionId.');
      if (input.kind === 'hub') {
        if (!layer.showId)
          throw badRequest("A hub is a show's main page: create it in the show wiki (showId).");
        // The page this save updates (by pageId, else by title or alias as below) may be the hub.
        const self = input.pageId ?? (await findByTitle(ctx, layer, input.title))?.id;
        const [other] = await ctx.db
          .select({ id: pages.id, title: pages.title })
          .from(pages)
          .where(
            and(
              live,
              eq(pages.showId, layer.showId),
              eq(pages.kind, 'hub'),
              self ? ne(pages.id, self) : undefined,
            ),
          )
          .limit(1);
        if (other)
          throw conflict(
            `This show already has a hub, “${other.title}” (pageId ${other.id}); update it instead.`,
          );
      }
      if (input.sessionId) {
        const source = await requireSource(ctx, input.sessionId, 'read');
        if (source.showId !== layer.showId)
          throw badRequest('That session belongs to another show.');
      }
      const found = input.pageId
        ? await loadPage(ctx, input.pageId, 'write')
        : await findByTitle(ctx, layer, input.title);
      if (found && !sameLayer(await layerOf(ctx.db, found), layer))
        throw badRequest(
          found.showId
            ? 'That page belongs to another show (move it with wiki_move).'
            : 'That page is in the team wiki: pass teamId (or move it with wiki_move).',
        );
      if (found && input.create)
        throw conflict(
          `create: a page ${found.titleNorm === normTitle(input.title) ? 'titled' : 'with the alias'} “${input.title}” already exists in this wiki: “${found.title}” (pageId ${found.id}, revision ${found.revision}). Nothing was saved. To change it, read it and save with pageId and baseRevision (or use wiki_patch); to make a separate page, pick another title.`,
        );
      if (!found && input.baseRevision !== undefined)
        throw conflict(
          `No page titled “${input.title}” exists any more (renamed or deleted since revision ${input.baseRevision}). Nothing was saved; find it with wiki_list, or leave out baseRevision to create a new page.`,
        );
      const existing = found && (await lockAtRevision(ctx, found, input.baseRevision));
      const clash = await findByTitle(ctx, layer, input.title);
      if (clash && clash.id !== existing?.id)
        throw conflict(`A page titled “${clash.title}” already exists.`);
      if (input.aliases) await refuseAliasClashes(ctx, layer, existing ?? null, input.aliases);
      if (layer.showId && normTitle(input.title) !== existing?.titleNorm) {
        const team = await findByTitle(ctx, { showId: null, teamId: layer.teamId }, input.title);
        if (team)
          throw conflict(
            `The team wiki has a page titled “${team.title}” (pageId ${team.id}), which [[${team.title}]] on this show's pages already links. Edit that page (wiki_upsert with teamId), or give this page another title.`,
          );
      }
      // One live recap per session (#429): a second one under another title is almost always a
      // mistake (an agent that missed the existing recap).
      if (input.kind === 'session' && input.sessionId && existing?.sessionId !== input.sessionId) {
        const [recap] = await ctx.db
          .select({ id: pages.id, title: pages.title })
          .from(pages)
          .where(
            and(
              live,
              eq(pages.kind, 'session'),
              eq(pages.sessionId, input.sessionId),
              existing ? ne(pages.id, existing.id) : undefined,
            ),
          )
          .limit(1);
        if (recap)
          throw conflict(
            `Session ${input.sessionId} already has a recap, “${recap.title}” (pageId ${recap.id}). Update that page (wiki_upsert with its pageId — pass a new title there to rename it — or wiki_patch) instead of creating a second one. Nothing was saved.`,
          );
      }
      // Matched by title/alias (no pageId): keep the canonical title; renaming needs an explicit pageId.
      const title = existing && !input.pageId ? existing.title : input.title;
      const clamp = await clampCitationEnds(
        ctx,
        layer,
        bodyMd,
        input.sessionId ?? existing?.sessionId ?? null,
      );
      const values = {
        kind: input.kind,
        title,
        titleNorm: normTitle(title),
        bodyMd: relabelCitations(clamp.bodyMd, input.sessionId ?? existing?.sessionId ?? null)
          .bodyMd,
        aliases: input.aliases ?? existing?.aliases ?? [],
        sessionId: input.sessionId ?? existing?.sessionId ?? null,
        updatedBy: ctx.actor.user.id,
        updatedAt: new Date(),
      };
      checkShortCitations(values.bodyMd, values.sessionId);
      let row: PageRow;
      if (existing) {
        [row] = (await ctx.db
          .update(pages)
          .set({ ...values, revision: await nextRevision(ctx, existing) })
          .where(eq(pages.id, existing.id))
          .returning()) as [PageRow];
        await ctx.record({
          entity: 'wiki_page',
          entityId: row.id,
          kind: 'update',
          summary: `Edited wiki page “${row.title}”`,
          showId: row.showId,
          teamId: row.teamId,
          sessionId: row.sessionId,
          before: snapshot(existing),
          after: snapshot(row),
        });
      } else {
        [row] = (await ctx.db
          .insert(pages)
          .values({
            id: newId('wiki'),
            showId: layer.showId,
            teamId: layer.showId ? null : layer.teamId,
            ...values,
            createdBy: ctx.actor.user.id,
          })
          .returning()) as [PageRow];
        await ctx.record({
          entity: 'wiki_page',
          entityId: row.id,
          kind: 'create',
          summary: `Created wiki page “${row.title}”`,
          showId: row.showId,
          teamId: row.teamId,
          sessionId: row.sessionId,
          after: snapshot(row),
        });
      }
      await addRevision(ctx, row);
      await indexWikiLinks(ctx.db, row.id, row.bodyMd, row.sessionId);
      const relabeled = relabelCitations(clamp.bodyMd, row.sessionId).relabeled;
      const cited = await savedCitations(
        ctx,
        layer,
        row.bodyMd,
        row.sessionId,
        clamp.clamped,
        relabeled,
        clamp.episodeRefs,
      );
      if (input.strictCitations) await refuseBadCitations(ctx, row, cited);
      const review = await pageReview(ctx, layer, row);
      await dropUpload(ctx, upload?.key);
      if (input.compact)
        return {
          id: row.id,
          title: row.title,
          kind: row.kind,
          revision: row.revision,
          unresolvedLinks: await unresolvedTargets(ctx.db, layer, row.bodyMd, ctx),
          ...cited,
          ...review,
        };
      return { ...(await fullPage(ctx, row)), ...cited, ...review };
    },
  }),
);

/**
 * For a wiki.patch `find` that names sessions by episode ref (`@HH-28:`), which saves store as
 * session ids: a hint with the stored form; '' otherwise.
 */
async function storedRefHint(ctx: Ctx, teamId: string, find: string): Promise<string> {
  const refs = [...find.matchAll(/@([A-Za-z0-9]{1,16}-[0-9]{1,6}):/g)].map((m) => m[1]!);
  if (!refs.length) return '';
  const byRef = await episodeRefIds(ctx, teamId);
  const stored = refs
    .map((r) => [r, byRef.get(r.replace(/-0*(\d)/, '-$1').toUpperCase())] as const)
    .filter((x): x is readonly [string, string] => Boolean(x[1]));
  return stored.length
    ? ` Episode refs are stored as session ids: write ${stored.map(([r, id]) => `@${id}: for @${r}:`).join(', ')}.`
    : ' Episode refs (@CODE-EP:) are stored as @<sessionId>: — use the stored form.';
}

/** Count non-overlapping occurrences of `find` in `text`. */
function occurrences(text: string, find: string): number {
  return at(text, find).length;
}

/** Where `find` occurs in `text` (non-overlapping, left to right). */
function at(text: string, find: string): number[] {
  const out: number[] = [];
  for (let i = text.indexOf(find); i !== -1; i = text.indexOf(find, i + find.length)) out.push(i);
  return out;
}

/** [[links]] and Markdown links / citations `[label](target)` of a body. */
const LINKISH = /\[\[[^[\]\n]*\]\]|!?\[(?:\\.|[^\\[\]\n])*\]\([^)\n]*\)/g;

/**
 * wiki.patch `all: true` (#428): replace every occurrence of `find` except those strictly inside a
 * [[link]] or the label of a link/citation, so linking every mention of a name
 * never rewrites "[[You Be Trippin' w/ Ari Shaffir]]". An occurrence that covers a link's own
 * brackets (find "[[Old]]") is replaced. Returns the new body and how many were replaced/skipped.
 */
function replaceOutsideLinks(body: string, find: string, replace: string) {
  // A [[link]] whole; a Markdown link or citation only its [label]: targets stay editable
  // (e.g. moving every `t=3661&to=3700` of a citation at once).
  const spans = [...body.matchAll(LINKISH)].map((m) =>
    m[0].startsWith('[[')
      ? ([m.index, m.index + m[0].length] as const)
      : ([m.index, m.index + m[0].lastIndexOf('](') + 1] as const),
  );
  const inside = (i: number) => spans.some(([from, to]) => i > from && i + find.length < to);
  let out = '';
  let last = 0;
  let replaced = 0;
  let skipped = 0;
  for (const i of at(body, find)) {
    if (inside(i)) {
      skipped++;
      continue;
    }
    out += body.slice(last, i) + replace;
    last = i + find.length;
    replaced++;
  }
  return { body: out + body.slice(last), replaced, skipped };
}

variantDescribed(
  defineOp({
    name: 'wiki.patch',
    description:
      "Fix part of a wiki page without resending its body (pageId from wiki_list / wiki_get; no need to read the page first to append). edits: [{ find, replace, all? }] are exact, case-sensitive replacements applied in order; each `find` must occur exactly once at that point (otherwise bad_request saying how often it matched, with the stored form when the find names a session by episode ref; add surrounding text to make it unique), and nothing is saved unless every edit applies. all: true replaces every occurrence instead (at least one), except those inside [[links]] and inside the labels of links and citations (`[label](…)`; their targets are replaced), which it leaves alone — e.g. to link every mention at once (find `Dana Lee`, replace `[[Dana Lee]]`: an existing [[Dana Lee]] or [[Dana Lee's Podcast]] is not touched). To get a line's exact raw Markdown for a find, use wiki_list with `find` (its `lines`) instead of reading the whole page. aliases (optional) replaces the page's aliases without touching the body ([] removes them all; it may be the only thing passed). append (optional) adds Markdown on a new line at the end; appendUploadId (from wiki_createUpload, after PUTting the file) appends a long section from a file instead. appendTo (optional, with append or appendUploadId) appends at the end of one section instead of the end of the page: a heading as \"## Appearances\" (that level) or \"Appearances\" (any level), case and spacing ignored, headings in code blocks ignored; the text goes on a new line after the section's last non-blank line (its subsections included) — when no heading or several match, bad_request lists the page's headings and nothing is saved. Citations and their short forms are as in wiki_upsert; a citation `to` up to 5 s past its session's audio end is clamped (anywhere in the saved body) and listed in clampedCitations, so a `to=` in a later `find` must match the stored end. Saved as one new revision, undoable from the change log. baseRevision (optional, as in wiki_upsert): if the page has moved on since, conflict and nothing is saved; without it the edits apply to whatever the page holds now. strictCitations: true (optional, as in wiki_upsert) refuses the save, listing them, when the patched body has a citation wiki_lint would flag — including ones already on the page, so fix those too or leave the flag out. Labels starting with a timecode that is off their range are rewritten to it, as in wiki_upsert. Returns the page summary without the body, plus citationCount, badCitations, clampedCitations, relabeledCitations, episodeRefs and the page's review items (reviewItems, proseSeconds, layout, tagWarnings, unheardLinks, as in wiki_upsert); agents get only { id, title, kind, revision, unresolvedLinks, citationCount, badCitations, clampedCitations, relabeledCitations } by default, like wiki_upsert (pass compact: false for the summary), unresolvedLinks = [[link]] targets in the saved body matching no page yet.",
    kind: 'write',
    surfaces: ['web', 'mcp'],
    async run(
      ctx,
      {
        pageId,
        edits,
        append: appendMd,
        appendUploadId,
        appendTo,
        aliases,
        baseRevision,
        strictCitations,
        compact,
      },
    ) {
      const row = await lockAtRevision(ctx, await loadPage(ctx, pageId, 'write'), baseRevision);
      const layer = await layerOf(ctx.db, row);
      if (!edits.length && !appendMd && !appendUploadId && aliases === undefined)
        throw badRequest('Give at least one edit, append, appendUploadId or aliases.');
      if (aliases) await refuseAliasClashes(ctx, layer, row, aliases);
      const upload = appendUploadId
        ? await readUpload(layer, appendUploadId, 'appendUploadId')
        : undefined;
      const append = upload?.text ?? appendMd;
      let body = row.bodyMd;
      for (const [i, e] of edits.entries()) {
        if (e.all) {
          const r = replaceOutsideLinks(body, e.find, e.replace);
          if (r.replaced === 0)
            throw badRequest(
              r.skipped
                ? `edits[${i}].find occurs only inside [[links]] or citation labels (${r.skipped} times), which all: true leaves alone; target one with a find that includes its brackets.`
                : `edits[${i}].find was not found in the page (it must match exactly, including case and whitespace).${await storedRefHint(ctx, layer.teamId, e.find)}`,
            );
          body = r.body;
          continue;
        }
        const n = occurrences(body, e.find);
        if (n === 0 || (n > 1 && !e.all))
          throw badRequest(
            n === 0
              ? `edits[${i}].find was not found in the page (it must match exactly, including case and whitespace).${await storedRefHint(ctx, layer.teamId, e.find)}`
              : `edits[${i}].find matches ${n} times; include more surrounding text so it matches once, or pass all: true to replace every one.`,
          );
        const i0 = body.indexOf(e.find);
        body = body.slice(0, i0) + e.replace + body.slice(i0 + e.find.length);
      }
      if (append && appendTo) {
        const r = appendToSection(body, appendTo, append);
        if ('error' in r) throw badRequest(r.error);
        body = r.bodyMd;
      } else if (append) body = body && !body.endsWith('\n') ? `${body}\n${append}` : body + append;
      const clamp = await clampCitationEnds(ctx, layer, body, row.sessionId);
      const relabel = relabelCitations(clamp.bodyMd, row.sessionId);
      body = relabel.bodyMd;
      if (body.length > 100_000) throw badRequest('The page would exceed 100000 characters.');
      checkShortCitations(body, row.sessionId);
      const [after] = (await ctx.db
        .update(pages)
        .set({
          bodyMd: body,
          ...(aliases !== undefined ? { aliases } : {}),
          revision: await nextRevision(ctx, row),
          updatedBy: ctx.actor.user.id,
          updatedAt: new Date(),
        })
        .where(eq(pages.id, row.id))
        .returning()) as [PageRow];
      await ctx.record({
        entity: 'wiki_page',
        entityId: row.id,
        kind: 'update',
        summary: `Edited wiki page “${row.title}”`,
        showId: row.showId,
        teamId: row.teamId,
        sessionId: row.sessionId,
        before: snapshot(row),
        after: snapshot(after),
      });
      await addRevision(ctx, after);
      await indexWikiLinks(ctx.db, after.id, after.bodyMd, after.sessionId);
      const cited = await savedCitations(
        ctx,
        layer,
        after.bodyMd,
        after.sessionId,
        clamp.clamped,
        relabel.relabeled,
        clamp.episodeRefs,
      );
      if (strictCitations) await refuseBadCitations(ctx, after, cited);
      const review = await pageReview(ctx, layer, after);
      await dropUpload(ctx, upload?.key);
      if (compact)
        return {
          id: after.id,
          title: after.title,
          kind: after.kind,
          revision: after.revision,
          unresolvedLinks: await unresolvedTargets(ctx.db, layer, after.bodyMd, ctx),
          ...cited,
          ...review,
        };
      const [summary] = await summaries(ctx, [after]);
      return { ...summary!, ...cited, ...review };
    },
  }),
);

variantDescribed(
  defineOp({
    name: 'wiki.delete',
    description:
      'Delete a wiki page. It disappears from the wiki, search and links, but keeps its revision history so the deletion can be undone from the change log.',
    kind: 'write',
    surfaces: ['web', 'mcp'],
    async run(ctx, { pageId }) {
      const row = await loadPage(ctx, pageId, 'write');
      const [after] = await ctx.db
        .update(pages)
        .set({ deletedAt: new Date() })
        .where(eq(pages.id, pageId))
        .returning();
      await ctx.record({
        entity: 'wiki_page',
        entityId: row.id,
        kind: 'delete',
        summary: `Deleted wiki page “${row.title}”`,
        showId: row.showId,
        teamId: row.teamId,
        sessionId: row.sessionId,
        before: snapshot(row),
        after: snapshot(after),
      });
      return { deleted: true };
    },
  }),
);

variantDescribed(
  defineOp({
    name: 'wiki.revisions',
    description: 'Revision history of a wiki page, newest first.',
    kind: 'read',
    surfaces: ['web', 'mcp'],
    async run(ctx, { pageId }) {
      await loadPage(ctx, pageId, 'read');
      const rows = await ctx.db
        .select()
        .from(revisions)
        .where(eq(revisions.pageId, pageId))
        .orderBy(desc(revisions.revision));
      const users = await userRefs(
        ctx.db,
        rows.map((r) => r.authorId),
      );
      return rows.map((r) => ({
        revision: r.revision,
        title: r.title,
        bodyMd: r.bodyMd,
        author: r.authorId ? (users.get(r.authorId) ?? null) : null,
        via: r.via,
        at: r.at.toISOString(),
      }));
    },
  }),
);

variantDescribed(
  defineOp({
    name: 'wiki.restore',
    description: 'Restore an earlier revision of a page (as a new revision).',
    kind: 'write',
    surfaces: ['web'],
    async run(ctx, { pageId, revision }) {
      const row = await loadPage(ctx, pageId, 'write');
      const [rev] = await ctx.db
        .select()
        .from(revisions)
        .where(and(eq(revisions.pageId, pageId), eq(revisions.revision, revision)));
      if (!rev) throw notFound('Revision');
      const [after] = (await ctx.db
        .update(pages)
        .set({
          title: rev.title,
          titleNorm: normTitle(rev.title),
          bodyMd: rev.bodyMd,
          aliases: rev.aliases,
          revision: await nextRevision(ctx, row),
          updatedBy: ctx.actor.user.id,
          updatedAt: new Date(),
        })
        .where(eq(pages.id, pageId))
        .returning()) as [PageRow];
      await addRevision(ctx, after);
      await indexWikiLinks(ctx.db, after.id, after.bodyMd, after.sessionId);
      await ctx.record({
        entity: 'wiki_page',
        entityId: pageId,
        kind: 'update',
        summary: `Restored “${after.title}” to revision ${revision}`,
        showId: row.showId,
        teamId: row.teamId,
        sessionId: row.sessionId,
        before: snapshot(row),
        after: snapshot(after),
      });
      return fullPage(ctx, after);
    },
  }),
);

variantDescribed(
  defineOp({
    name: 'wiki.merge',
    description:
      "Merge two pages of the same wiki that are about the same person, bit or topic (a duplicate made under another name): mergePageId is deleted, and its title and aliases become aliases of pageId, so every [[link]] to either name now reaches the kept page and no link needs rewriting. bodyMd is the kept page's new body: write it from both pages (wiki_get both first) — nothing of the merged page's body is kept otherwise. baseRevision (optional): the kept page's revision you read; conflict if it moved on. Both pages must be in the same wiki (wiki_move one first); mergePageId may not be a hub (merge into the hub instead) or the recap of another session, and the kept page may hold at most 50 aliases. Names of the duplicate that a third page already carries fail with conflict, as in wiki_upsert. Merge only when you are sure: a wrong merge loses a distinction (two people with one name); when two pages merely share a name, give one a more specific title or alias instead. Undo it by reverting both entries it adds to the change log (the deletion and the edit). Returns the kept page like wiki_upsert (compact for agents) plus merged { pageId, title } and aliasesAdded.",
    kind: 'write',
    surfaces: ['web', 'mcp'],
    async run(ctx, { pageId, mergePageId, bodyMd, baseRevision, compact }) {
      if (pageId === mergePageId) throw badRequest('pageId and mergePageId are the same page.');
      await loadPage(ctx, pageId, 'write');
      await loadPage(ctx, mergePageId, 'write');
      // Lock both pages in id order and read them again: a concurrent edit of either, or a merge
      // the other way round, waits for this one instead of losing names or deleting both.
      const locked = await ctx.db
        .select()
        .from(pages)
        .where(and(live, inArray(pages.id, [pageId, mergePageId])))
        .orderBy(asc(pages.id))
        .for('update');
      const keep0 = locked.find((r) => r.id === pageId);
      const gone = locked.find((r) => r.id === mergePageId);
      if (!keep0 || !gone) throw notFound('Wiki page');
      const keep = await lockAtRevision(ctx, keep0, baseRevision);
      const layer = await layerOf(ctx.db, keep);
      if (!sameLayer(layer, await layerOf(ctx.db, gone)))
        throw badRequest(
          'The pages are in different wikis: move one with wiki_move first, then merge.',
        );
      if (gone.kind === 'hub') throw badRequest("A hub can't be merged away: merge into it.");
      if (gone.sessionId && gone.sessionId !== keep.sessionId)
        throw badRequest(
          `“${gone.title}” is the recap of another session; a recap stays with its session.`,
        );
      const names = [gone.title, ...gone.aliases];
      const had = new Set([keep.title, ...keep.aliases].map(normTitle));
      const aliasesAdded = names.filter(
        (n, i) =>
          !had.has(normTitle(n)) && names.findIndex((m) => normTitle(m) === normTitle(n)) === i,
      );
      if (keep.aliases.length + aliasesAdded.length > MAX_ALIASES)
        throw badRequest(
          `The kept page would have ${keep.aliases.length + aliasesAdded.length} aliases (at most ${MAX_ALIASES}): remove some with wiki_patch { pageId, aliases } first. Nothing was merged.`,
        );
      const [goneAfter] = (await ctx.db
        .update(pages)
        .set({ deletedAt: new Date() })
        .where(eq(pages.id, gone.id))
        .returning()) as [PageRow];
      // The duplicate's names must not clash with a third page (checked once it is deleted).
      await refuseAliasClashes(ctx, layer, keep, [...keep.aliases, ...aliasesAdded]);
      await ctx.record({
        entity: 'wiki_page',
        entityId: gone.id,
        kind: 'delete',
        summary: `Merged wiki page “${gone.title}” into “${keep.title}”`,
        showId: gone.showId,
        teamId: gone.teamId,
        sessionId: gone.sessionId,
        before: snapshot(gone),
        after: snapshot(goneAfter),
      });
      const clamp = await clampCitationEnds(ctx, layer, bodyMd, keep.sessionId);
      const relabel = relabelCitations(clamp.bodyMd, keep.sessionId);
      checkShortCitations(relabel.bodyMd, keep.sessionId);
      const [after] = (await ctx.db
        .update(pages)
        .set({
          bodyMd: relabel.bodyMd,
          aliases: [...keep.aliases, ...aliasesAdded],
          revision: await nextRevision(ctx, keep),
          updatedBy: ctx.actor.user.id,
          updatedAt: new Date(),
        })
        .where(eq(pages.id, keep.id))
        .returning()) as [PageRow];
      await ctx.record({
        entity: 'wiki_page',
        entityId: keep.id,
        kind: 'update',
        summary: `Merged “${gone.title}” into wiki page “${keep.title}”`,
        showId: keep.showId,
        teamId: keep.teamId,
        sessionId: keep.sessionId,
        before: snapshot(keep),
        after: snapshot(after),
      });
      await addRevision(ctx, after);
      await indexWikiLinks(ctx.db, after.id, after.bodyMd, after.sessionId);
      const cited = await savedCitations(
        ctx,
        layer,
        after.bodyMd,
        after.sessionId,
        clamp.clamped,
        relabel.relabeled,
        clamp.episodeRefs,
      );
      const review = await pageReview(ctx, layer, after);
      const merged = { merged: { pageId: gone.id, title: gone.title }, aliasesAdded };
      if (compact)
        return {
          id: after.id,
          title: after.title,
          kind: after.kind,
          revision: after.revision,
          unresolvedLinks: await unresolvedTargets(ctx.db, layer, after.bodyMd, ctx),
          ...cited,
          ...review,
          ...merged,
        };
      return { ...(await fullPage(ctx, after)), ...cited, ...review, ...merged };
    },
  }),
);

variantDescribed(
  defineOp({
    name: 'wiki.move',
    description:
      "Move a wiki page between a show wiki and the team's shared wiki, keeping its id, body, aliases and revision history (one new revision; undoable from the change log). pageId from wiki_list / wiki_get; then showId to move it into that show's wiki, or teamId (from teams_list, the page's own team) to move it into the team wiki. Use it to promote a person, bit or topic that turns out to span several shows: after the move, [[links]] to it on every show of the team resolve to it (unless a show has its own page of that name), and that show's other pages keep linking it. Session recaps and other pages tied to a session stay in their show. Fails with conflict when the destination already has a page of that title (if both are the same person or thing, move one and merge them with wiki_merge); a show page can't take the title of a team page. Citations stay as written (show and team pages alike may cite sessions of any show of the team). Agents get the compact result by default, as for wiki_upsert.",
    kind: 'write',
    surfaces: ['web', 'mcp'],
    async run(ctx, { pageId, showId, teamId, compact }) {
      const row = await loadPage(ctx, pageId, 'write');
      const from = await layerOf(ctx.db, row);
      const to = await requireLayer(ctx, { showId, teamId }, 'write');
      if (to.teamId !== from.teamId) throw badRequest('Pages move only within their team.');
      if (sameLayer(from, to)) throw badRequest('The page is already in that wiki.');
      if (row.sessionId || row.kind === 'session')
        throw badRequest('A page tied to a session (a recap) stays in its show.');
      if (row.kind === 'hub' && !to.showId)
        throw badRequest("A hub is a show's main page and stays in a show wiki.");
      const clash = await findByTitle(ctx, to, row.title);
      if (clash)
        throw conflict(
          `${to.showId ? 'That show' : 'The team wiki'} already has a page titled “${clash.title}” (pageId ${clash.id}). Nothing was moved.`,
        );
      if (to.showId) {
        const team = await findByTitle(ctx, { showId: null, teamId: to.teamId }, row.title);
        if (team && team.id !== row.id)
          throw conflict(
            `The team wiki has another page titled “${team.title}” (pageId ${team.id}). Nothing was moved.`,
          );
      }
      const [after] = (await ctx.db
        .update(pages)
        .set({
          showId: to.showId,
          teamId: to.showId ? null : to.teamId,
          revision: await nextRevision(ctx, row),
          updatedBy: ctx.actor.user.id,
          updatedAt: new Date(),
        })
        .where(eq(pages.id, row.id))
        .returning()) as [PageRow];
      // Study: document citations resolve in the page's space, which just changed.
      if (knowledgeExtensions()) await indexStudy(ctx.db, row.id);
      await ctx.record({
        entity: 'wiki_page',
        entityId: row.id,
        kind: 'update',
        summary: to.showId
          ? `Moved wiki page “${row.title}” from the team wiki to a show`
          : `Moved wiki page “${row.title}” to the team wiki`,
        // Listed in the show's change log and in the team's.
        showId: from.showId ?? to.showId,
        teamId: to.teamId,
        before: snapshot(row),
        after: snapshot(after),
      });
      await addRevision(ctx, after);
      const cited = {
        ...(await savedCitations(ctx, to, after.bodyMd, null, [])),
        ...(await pageReview(ctx, to, after)),
      };
      if (compact)
        return {
          id: after.id,
          title: after.title,
          kind: after.kind,
          revision: after.revision,
          unresolvedLinks: await unresolvedTargets(ctx.db, to, after.bodyMd, ctx),
          ...cited,
        };
      return { ...(await fullPage(ctx, after)), ...cited };
    },
  }),
);
