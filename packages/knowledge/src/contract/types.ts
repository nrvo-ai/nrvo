// Wiki pages, lint results, citation moments and knowledge-graph results: the knowledge
// module's entity types (re-exported by @autologger/contract).

import type { UserRef, Via } from '@nrvo/kernel/contract';
import type { TagWarning } from './knowledge.ts';
import type { WikiCitation } from './wikiLinks.ts';

/** `hub`: a show's main page (format, sponsors, episode guide); at most one per show wiki. */
export type WikiKind = 'person' | 'topic' | 'bit' | 'session' | 'question' | 'hub';

export interface WikiPageSummary {
  id: string;
  /** The show whose wiki holds the page; null for a team wiki page. */
  showId: string | null;
  /** The team whose shared wiki holds the page; null for a show wiki page. */
  teamId: string | null;
  kind: WikiKind;
  title: string;
  aliases: string[];
  sessionId: string | null;
  revision: number;
  updatedAt: string;
  updatedBy: UserRef | null;
}

/** A wiki.list row; `summary` / `bodyMd` only with `include: 'summary'` / `'body'`. */
export interface WikiListItem extends WikiPageSummary {
  /** First paragraph of the body (headings skipped), at most 400 characters. */
  summary?: string;
  /** With `sourcesChanged`: what changed in the sources it cites since its last save. */
  sourceChanges?: WikiSourceChange[];
  bodyMd?: string;
  /** With `citesSession`: this page's citations of that session, in body order. */
  citations?: Omit<WikiCitation, 'sessionId'>[];
  /** With `citesSession` and `countOnly`: how many times this page cites that session. */
  citationCount?: number;
  /**
   * With `citesDocument` (a variant with document citations): how often this page cites that
   * document, and the anchors (`claim-N`) of its claims citing it, in claim order.
   */
  docCitationCount?: number;
  docClaims?: string[];
  /** With `find`: the body lines holding it, as raw Markdown (1-based line numbers; first 10). */
  lines?: { line: number; markdown: string }[];
}

/** A page of wiki.list. `nextOffset` is null on the last page. */
export interface WikiList {
  pages: WikiListItem[];
  total: number;
  nextOffset: number | null;
  /** With `citesSession`: citations of that session across all matching pages (not just this page). */
  citationTotal?: number;
}

export interface WikiLint {
  /** Pages whose [[links]] name no page title or alias in the show. */
  unresolved: { pageId: string; title: string; kind: WikiKind; targets: string[] }[];
  /**
   * Pages linked to a session (sessionId) that no longer exists: a write raced the session's
   * delete. The media sweep unlinks them; until then fix or relink them with wiki.upsert.
   */
  goneSessions: { pageId: string; title: string; kind: WikiKind; sessionId: string }[];
  /** Person, topic and bit pages no other page links to (session recaps are left out). */
  orphans: { pageId: string; title: string; kind: WikiKind }[];
  /** Pages with citations ([label](/sessions/<id>?t=&to=)) that point at no usable range. */
  badCitations: {
    pageId: string;
    title: string;
    kind: WikiKind;
    citations: (WikiCitation & { problem: WikiCitationProblem })[];
  }[];
  /** Pages with `[[` / `]]` that form no link (e.g. a nested link): they show as plain brackets. */
  strayBrackets: { pageId: string; title: string; kind: WikiKind; excerpts: string[] }[];
  /**
   * Review, not errors: raw seconds written in prose ("comes back to it at 5577"), which mean
   * nothing to a reader — cite the moment instead. Heuristic (see proseSeconds).
   */
  proseSeconds: { pageId: string; title: string; kind: WikiKind; excerpts: string[] }[];
  /**
   * Review, not errors: citations spanning more than WIDE_MOMENT_SEC outside tables, headings
   * included — a stretch of the show rather than a moment (see wideCitations).
   */
  wideCitations: { pageId: string; title: string; kind: WikiKind; excerpts: string[] }[];
  /**
   * Review, not errors: words about how the page was made ("transcript", "labelled as",
   * "heard as") in prose, which readers can't act on (see toolWords).
   */
  toolWords: { pageId: string; title: string; kind: WikiKind; excerpts: string[] }[];
  /**
   * Review, not errors: blocks whose links likely tag citations they are not about, so
   * moments_search and graph_entity list those moments under the wrong pages (see TagWarning).
   */
  tagWarnings: { pageId: string; title: string; kind: WikiKind; blocks: TagWarning[] }[];
  /**
   * Names (a title or alias, normalized) that several pages of the wiki carry: a [[link]] reaches
   * only one of them (titles win, then the first alias). Same kind: likely one entity twice
   * (wiki.merge); different kinds: different things sharing a name (qualify one).
   */
  nameClashes: {
    name: string;
    /** The page [[name]] resolves to. */
    resolvesTo: string;
    pages: { pageId: string; title: string; kind: WikiKind; as: 'title' | 'alias' }[];
  }[];
  /** Titles and aliases too short to tag free text in the graph (see taggableName). */
  untaggableNames: { pageId: string; title: string; kind: WikiKind; names: string[] }[];
  /**
   * Review, not errors: pages that depart from their kind's fixed sections (WIKI_LAYOUT:
   * Summary, Iconic moments, …) or whose Iconic moments lines are not one verbatim, cited line.
   */
  layout: { pageId: string; title: string; kind: WikiKind; issues: string[] }[];
  /**
   * Review, not errors (#427): citations tagging a linked person page whose name words are neither
   * said nor a speaker label in the cited transcript range (±20 s) — often a link that belongs to
   * another citation. At most UNHEARD_LIST_MAX items in all; counts.unheardLinks has the full
   * number.
   */
  unheardLinks: {
    pageId: string;
    title: string;
    kind: WikiKind;
    items: {
      excerpt: string;
      /** The block's raw Markdown (cut to ~600 characters). */
      markdown: string;
      sessionId: string;
      startSec: number;
      endSec?: number;
      /** The links as written whose page names are not heard in the range. */
      links: string[];
    }[];
  }[];
  counts: {
    pages: number;
    links: number;
    unresolvedLinks: number;
    orphans: number;
    /** Citations on the pages, repeats counted: recording ones, plus document ones (Study). */
    citations: number;
    badCitations: number;
    strayBrackets: number;
    proseSeconds: number;
    wideCitations: number;
    toolWords: number;
    tagWarnings: number;
    untaggableNames: number;
    nameClashes: number;
    unheardLinks: number;
    goneSessions: number;
    layout: number;
  };
  /** Study extensions (only when the variant turns them on; absent for AutoLogger). */
  study?: StudyLint;
}

/** What a document citation's quote did since the page was saved (wiki.lint `study`). */
export type DocCitationStatus =
  | 'moved'
  | 'changed'
  | 'gone'
  | 'stale_snapshot'
  | 'unknown_document'
  | 'no_text'
  /** The document is not approved (withdrawn by a person, or never approved): no evidence. */
  | 'withdrawn'
  /** On a team page: document citations need a space's page. */
  | 'team_page';

/** wiki.lint's Study part: document citations, claims, skill and agent pages, long quotes. */
export interface StudyLint {
  /** Document citations needing a look (quotes that are fine are left out). */
  docCitations: {
    pageId: string;
    title: string;
    kind: string;
    items: { docId: string; exact: string; status: DocCitationStatus }[];
  }[];
  /** Claims items that are malformed, under-sourced or stale. */
  claims: { pageId: string; title: string; kind: string; issues: string[] }[];
  /** Every skill and agent page: its issues, approval state and the state of the agent-side gates. */
  skills: {
    pageId: string;
    title: string;
    kind: string;
    issues: { gate: string; message: string }[];
    /** The page's current revision and the newest approved one (null: never approved). */
    revision: number;
    approvedRevision: number | null;
    /** True when approving the current revision would leave it shippable. */
    approvable: boolean;
    /** The issues approving cannot clear (all but approval and claims or sources changed since the last approval). */
    blockers: { gate: string; message: string }[];
    /** The newest result of each agent-side gate; `current` = for this revision and newer than its claims. */
    gates: {
      gate: string;
      result: string | null;
      runId: string | null;
      at: string | null;
      current: boolean;
    }[];
  }[];
  /** Quotes over 50 words or 2 sentences (export refuses them). */
  longQuotes: { pageId: string; title: string; kind: string; excerpts: string[] }[];
  /**
   * Source citations (`@<sourceId>:t-to`) of sources that have no transcript to cite, e.g. a
   * recording a person has not approved (KnowledgeHost.untranscribedSources), with the reason.
   */
  untranscribedCitations: {
    pageId: string;
    title: string;
    kind: string;
    items: {
      sessionId: string;
      startSec: number;
      endSec?: number;
      label: string;
      reason: string;
    }[];
  }[];
  /**
   * Approved documents cited (@doc) on some page that no source page describes (its
   * `**Document:**` line, or its own citations): read them into a source page. Only when the
   * variant names its source page kind (extensions.sourceKind) and the wiki is a space's.
   */
  docsWithoutSourcePage?: { documentId: string; title: string; citedBy: string[] }[];
  counts: {
    docCitations: number;
    docCitationIssues: number;
    claims: number;
    claimIssues: number;
    skillIssues: number;
    longQuotes: number;
    untranscribedCitations: number;
    docsWithoutSourcePage?: number;
  };
}

/**
 * Why wiki.lint flags a citation: `unknown_session` (no session with that id in a show of the
 * page's team that the reader can read), `bad_range` (`to` is not after `t`), `past_end` (the range ends after the session's audio),
 * `label_mismatch` (the label starts with an HH:MM:SS timecode that is not the cited `t` / `to`).
 */
export type WikiCitationProblem = 'unknown_session' | 'bad_range' | 'past_end' | 'label_mismatch';

/**
 * The saved page's own wiki.lint review items (#433), each absent when the page has none: counts
 * plus the first 5, without the block Markdown (the writer has the body). Review, not errors.
 */
export interface WikiSavedReview {
  /** How many review items the saved page has in all (0: checked, nothing to review). */
  reviewItems: number;
  /** Raw seconds written in prose (see WikiLint.proseSeconds): excerpts, at most 5. */
  proseSeconds?: string[];
  /** Citations wider than a moment (see WikiLint.wideCitations): excerpts, at most 5. */
  wideCitations?: string[];
  /** Words about how the page was made (see WikiLint.toolWords): excerpts, at most 5. */
  toolWords?: string[];
  /** Layout issues (see WikiLint.layout), at most 10. */
  layout?: string[];
  tagWarnings?: { count: number; blocks: Omit<TagWarning, 'markdown'>[] };
  unheardLinks?: {
    count: number;
    items: Omit<WikiLint['unheardLinks'][number]['items'][number], 'markdown'>[];
  };
}

/** What wiki.upsert / wiki.patch report about the saved page's citations (wiki.lint's checks). */
export interface WikiSavedCitations extends WikiSavedReview {
  /**
   * Citations in the saved body (recording citations, and document citations where the variant
   * has them), repeats counted.
   */
  citationCount: number;
  /** The saved page's citations that wiki.lint flags, in body order. */
  badCitations: (WikiCitation & { problem: WikiCitationProblem })[];
  /**
   * Citations whose `to` this save clamped to the session's audio end (it overshot by at most
   * 5 s), in body order: `endSec` is the stored end, `sentEndSec` the end as sent. The stored body
   * then differs from what was sent there (e.g. `to=6184.8` instead of `to=6185`).
   */
  clampedCitations: (Required<WikiCitation> & { sentEndSec: number })[];
  /**
   * Citations whose label started with a timecode (HH:MM:SS or a range) that was not their range:
   * the save rewrote that timecode to the cited start (and end), in body order. `label` is the
   * stored label, `sentLabel` the label as sent. The stored body then differs from what was sent.
   */
  relabeledCitations: (WikiCitation & { sentLabel: string })[];
  /**
   * Episode refs (`@HH-28:`) this save rewrote to session ids, once each: the stored body has
   * `@<sessionId>:` there, so a later wiki_patch `find` must use it. Absent when there were none.
   */
  episodeRefs?: { ref: string; sessionId: string }[];
  /**
   * Citations written with double brackets (`[[00:00:11]](@ses_…:11-20)`), which save no citation
   * (the `[[…]]` reads as a page link): fix them to `[label](…)`. Absent when there were none.
   */
  brokenCitations?: string[];
}

/**
 * A source the page cites that changed after the page was last saved (wiki.get, wiki.list
 * sourcesChanged): re-read the cited ranges or passages and fix the page, or save it unchanged.
 */
export interface WikiSourceChange {
  /**
   * transcript_edited: words or speakers changed in (or within 5 s of) a cited range;
   * retranscribed: the whole transcript was replaced; document_withdrawn: the document is not
   * approved (any time: its quotes are no evidence); document_changed: its text changed.
   */
  kind: 'transcript_edited' | 'retranscribed' | 'document_withdrawn' | 'document_changed';
  /** The cited source (session / recording) of transcript changes. */
  sourceId?: string;
  /** The cited document of document changes, with its title. */
  documentId?: string;
  title?: string;
  /** When (the latest such change); absent for a document whose withdrawal time is unknown. */
  at?: string;
  /** How many of the page's citations of that source or document it concerns. */
  citations: number;
  /** transcript_edited: the edited ranges near cited ones (seconds; first 5). */
  ranges?: { startSec: number; endSec: number }[];
}

export interface WikiPage extends WikiPageSummary {
  bodyMd: string;
  /** Pages that link to this one via [[Title]] or an alias, by title; the first 50. */
  backlinks: { id: string; title: string; kind: WikiKind; showId: string | null }[];
  /** How many pages link to this one (backlinks lists at most 50). */
  backlinkCount: number;
  /** Sources it cites that changed after its last save (wiki.get; absent when none). */
  sourceChanges?: WikiSourceChange[];
  /**
   * Set when wiki.get returned only part of the body (section or claims): what bodyMd holds, and
   * the whole body's length. Never save a partial body back as the page's body.
   */
  partial?: { section?: string; claims?: string[]; missingClaims?: string[]; bodyChars: number };
}

export interface WikiRevision {
  revision: number;
  title: string;
  bodyMd: string;
  author: UserRef | null;
  via: Via;
  at: string;
}

/** A page a moment is about: its source page or a page linked in the same wiki block. */
export interface MomentEntity {
  pageId: string;
  title: string;
  kind: WikiKind;
}

/**
 * A clip-ready range of a session: a wiki citation (described by the sentence or list item that
 * cites it), a topic (chapter), an event, or a transcript line.
 */
export interface Moment {
  /** `passage`: a ~90 s stretch of transcript found by meaning (its lines as text). */
  kind: 'citation' | 'topic' | 'event' | 'transcript' | 'passage';
  /** Citation: `<pageId>#<ord>` (ord = position among the page's citations); else the topic, event or segment id. */
  id: string;
  sessionId: string;
  sessionTitle: string;
  /** Episode date (`YYYY-MM-DD`), or the session's creation instant when it has none. */
  sessionDate: string;
  /** Seconds from the session start. */
  startSec: number;
  /** Null for events and for citations or topics without an end. */
  endSec: number | null;
  /** Citation label, topic title, event category or speaker. */
  title: string;
  /** What happens: the citing sentence, the topic summary, the event message, the line. */
  text: string;
  /** Citations only, when the block cites more than once: the whole paragraph or list item. */
  context?: string;
  /** Citations only: the page and headings the citation sits under. */
  source?: { pageId: string; pageTitle: string; pageKind: WikiKind; headings: string[] };
  /** Citations only: other pages citing the same range (merged into this moment). */
  alsoCitedBy?: { pageId: string; pageTitle: string }[];
  /** Pages this moment is about (source page first, then pages linked in the same block). */
  entities: MomentEntity[];
  /** Relevance to `query` (higher is better); 0 without a query. */
  rank: number;
  /**
   * Only when the search ran by meaning (MomentSearch.byMeaning): found by the query's words, by
   * its meaning (a paraphrase: check the moment says what was asked), or both.
   */
  matchedBy?: 'words' | 'meaning' | 'both';
}

/** One page of the show wiki seen as a graph node, with its neighbourhood and where it is cited. */
export interface GraphEntity {
  pageId: string;
  /** The page's wiki: a show (showId) or the team's shared wiki (teamId); the other is null. */
  showId: string | null;
  teamId: string | null;
  title: string;
  kind: WikiKind;
  aliases: string[];
  /** First paragraph of the page. */
  summary: string;
  /** The recap's session, for session pages. */
  sessionId: string | null;
  /** Moments about this entity (its own citations plus citations in blocks that link it). */
  momentCount: number;
  /** Sessions where it appears, in episode order, with how many moments and the first one. */
  sessions: {
    sessionId: string;
    sessionTitle: string;
    sessionDate: string;
    moments: number;
    first: { startSec: number; endSec: number | null; text: string };
  }[];
  /** Pages it links to and pages linking to it, plus pages co-cited in the same blocks, strongest first. */
  related: {
    pageId: string;
    title: string;
    kind: WikiKind;
    weight: number;
    via: ('links' | 'linkedFrom' | 'coCited')[];
  }[];
}

/** Counts for many entities at once (`graph.entities`), in the order asked (or by title). */
export interface GraphEntityCounts {
  /** Entities matching, before limit/offset. */
  total: number;
  nextOffset: number | null;
  entities: {
    pageId: string;
    title: string;
    kind: WikiKind;
    /** Citation moments about it (graph_entity momentCount). */
    moments: number;
    /** Topics and logged events whose text names it (title or an alias). */
    topics: number;
    events: number;
    /** Per session with any of them, in episode order. */
    sessions: { sessionId: string; moments: number; topics: number; events: number }[];
    /**
     * Its names (title or alias) that each match a large share of the graph's topics and events:
     * likely a generic alias. Absent when none.
     */
    broadNames?: { name: string; alias: boolean; matches: number; share: number }[];
  }[];
  /** Names given that match no page. Absent when all matched. */
  unknownEntities?: string[];
}

/** One page of rows of a show knowledge export (`graph.export`, format "jsonl"). */
export interface GraphExportRows {
  format: 'jsonl';
  section: 'all' | 'nodes' | 'edges' | 'moments' | 'chunks';
  total: number;
  nextOffset: number | null;
  rows: Record<string, unknown>[];
}

/** A whole-show JSON-LD document (`graph.export`, format "jsonld"). */
export interface GraphExportJsonLd {
  format: 'jsonld';
  document: Record<string, unknown>;
}

/** wiki.createUpload: where to PUT a page body, and the id that wiki.upsert / wiki.patch take. */
export interface WikiUpload {
  uploadId: string;
  /** A short AutoLogger URL (`<PUBLIC_URL>/api/wiki-uploads/<uploadId>`): PUT the file, no headers. */
  uploadUrl: string;
  /** When uploadUrl stops working (ISO time). */
  expiresAt: string;
  /** A ready command to PUT a file: replace FILE with its path. */
  curl: string;
  /** Only with `count`: every upload created (the first being uploadId above). */
  uploads?: Pick<WikiUpload, 'uploadId' | 'uploadUrl'>[];
}
