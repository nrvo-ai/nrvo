// The knowledge module's ops: input schemas and output types of wiki.* and graph.*. The
// variant composes them into its op catalog (@autologger/contract spreads knowledgeOpInputs).

import { z } from 'zod';
import type {
  GraphEntity,
  GraphEntityCounts,
  GraphExportJsonLd,
  GraphExportRows,
  WikiLint,
  WikiList,
  WikiPage,
  WikiRevision,
  WikiSavedCitations,
  WikiUpload,
} from './types.ts';

const id = z.string().min(1).max(64);
const compact = z.boolean().default(false);
/** An ISO 8601 date or date-time (2026-12-01, 2026-12-01T12:00:00Z). */
const isoTime = z
  .string()
  .trim()
  .regex(
    /^\d{4}-\d{2}-\d{2}(?:[T ][\d:.]+(?:Z|[+-]\d{2}:?\d{2}))?$/,
    'an ISO date (2026-12-01, UTC) or a date-time with its zone (2026-12-01T12:00:00Z)',
  )
  .refine((s) => !Number.isNaN(Date.parse(s)), 'an ISO date, e.g. 2026-12-01');
/** A topic hub: its title (or an alias) or pageId. */
const hubInput = z.string().trim().min(1).max(200);

/** AutoLogger's page kinds (the schemas below spell them out; a variant passes its own). */
export const WIKI_KINDS = ['person', 'topic', 'bit', 'session', 'question', 'hub'] as const;

export const knowledgeOpInputs = {
  // ── wiki ──────────────────────────────────────────────────
  'wiki.list': z
    .object({
      /** A show's wiki, or (teamId) its team's shared wiki; exactly one. */
      showId: id.optional(),
      teamId: id.optional(),
      kind: z.enum(['person', 'topic', 'bit', 'session', 'question', 'hub']).optional(),
      include: z.enum(['summary', 'body']).optional(),
      linksTo: id.optional(),
      citesSession: id.optional(),
      /** With citesSession: per-page `citationCount` instead of the `citations` ranges. */
      countOnly: z.boolean().optional(),
      /** Only pages citing a source changed since their last save; adds `sourceChanges`. */
      sourcesChanged: z.boolean().optional(),
      /** Only pages with a line containing this text (raw or as read); adds their raw `lines`. */
      find: z
        .string()
        .trim()
        .min(2)
        .max(500)
        .regex(/[\p{L}\p{N}]{2}/u, 'find needs at least two letters or digits in a row')
        .optional(),
      /** Only pages changed at or after this time. */
      updatedSince: isoTime.optional(),
      limit: z.number().int().min(1).max(200).optional(),
      offset: z.number().int().min(0).optional(),
    })
    .refine((v) => (v.showId === undefined) !== (v.teamId === undefined), {
      message: 'Pass exactly one of showId or teamId',
    }),
  'wiki.get': z.object({
    pageId: id.optional(),
    showId: id.optional(),
    teamId: id.optional(),
    title: z.string().optional(),
    /** Only the part under this heading (a trail as wiki.search returns it, or a heading). */
    section: z.string().trim().min(1).max(500).optional(),
    /** false: leave out the backlinks list (backlinkCount stays). */
    backlinks: z.boolean().optional(),
  }),
  'wiki.upsert': z
    .object({
      /** The page's wiki: a show's, or (teamId) the team's shared wiki; exactly one. */
      showId: id.optional(),
      teamId: id.optional(),
      pageId: id.optional(),
      kind: z.enum(['person', 'topic', 'bit', 'session', 'question', 'hub']),
      title: z.string().trim().min(1).max(200),
      bodyMd: z.string().max(100_000).optional(),
      /** Instead of bodyMd: a file PUT to the uploadUrl of wiki.createUpload. */
      bodyUploadId: id.optional(),
      aliases: z.array(z.string().trim().min(1).max(200)).max(50).optional(),
      sessionId: id.optional(),
      /** The revision the edit started from; a page that moved on since fails with conflict. */
      baseRevision: z.number().int().min(1).optional(),
      /** Only create: a page with this title or alias in the wiki fails with conflict. */
      create: z.boolean().optional(),
      /** Refuse the save when the saved body has citations wiki.lint would flag. */
      strictCitations: z.boolean().optional(),
      compact,
    })
    .refine((v) => !(v.create && (v.pageId !== undefined || v.baseRevision !== undefined)), {
      message: 'create: true makes a new page: leave out pageId and baseRevision',
    })
    .refine((v) => (v.bodyMd === undefined) !== (v.bodyUploadId === undefined), {
      message:
        'Pass exactly one of bodyMd or bodyUploadId (to change only the aliases, use wiki_patch { pageId, aliases })',
    })
    .refine((v) => (v.showId === undefined) !== (v.teamId === undefined), {
      message: 'Pass exactly one of showId or teamId',
    }),
  'wiki.patch': z
    .object({
      pageId: id,
      edits: z
        .array(
          z.object({
            find: z.string().min(1).max(10_000),
            replace: z.string().max(100_000),
            /** Replace every occurrence (at least one) instead of exactly one. */
            all: z.boolean().default(false),
          }),
        )
        .max(50)
        .default([]),
      append: z.string().max(100_000).optional(),
      /** Instead of append: a file PUT to the uploadUrl of wiki.createUpload. */
      appendUploadId: id.optional(),
      /**
       * Append at the end of this section instead of the end of the page: "## Name" (that level)
       * or "Name" (any level); a missing or ambiguous heading is bad_request.
       */
      appendTo: z.string().trim().min(1).max(200).optional(),
      /** Replaces the page's aliases ([] removes them all); the body is left as it is. */
      aliases: z.array(z.string().trim().min(1).max(200)).max(50).optional(),
      /** The revision the edit started from; a page that moved on since fails with conflict. */
      baseRevision: z.number().int().min(1).optional(),
      /** Refuse the save when the saved body has citations wiki.lint would flag. */
      strictCitations: z.boolean().optional(),
      compact,
    })
    .refine((v) => v.append === undefined || v.appendUploadId === undefined, {
      message: 'Pass at most one of append or appendUploadId',
    })
    .refine(
      (v) => v.appendTo === undefined || v.append !== undefined || v.appendUploadId !== undefined,
      {
        message: 'appendTo needs append or appendUploadId',
      },
    ),
  'wiki.createUpload': z
    .object({
      showId: id.optional(),
      teamId: id.optional(),
      /** How many uploads to create at once (one per page); they are listed in `uploads`. */
      count: z.number().int().min(1).max(50).optional(),
    })
    .refine((v) => (v.showId === undefined) !== (v.teamId === undefined), {
      message: 'Pass exactly one of showId or teamId',
    }),
  'wiki.move': z
    .object({
      pageId: id,
      /** Move into this show's wiki, or (teamId) into the team's shared wiki; exactly one. */
      showId: id.optional(),
      teamId: id.optional(),
      compact,
    })
    .refine((v) => (v.showId === undefined) !== (v.teamId === undefined), {
      message: 'Pass exactly one of showId or teamId',
    }),
  'wiki.merge': z.object({
    /** The page that stays. */
    pageId: id,
    /** The duplicate merged into it and deleted; its title and aliases become aliases. */
    mergePageId: id,
    /** The kept page's new body, written from both pages (raw Markdown). */
    bodyMd: z.string().max(100_000),
    /** The kept page's revision the merge started from. */
    baseRevision: z.number().int().min(1).optional(),
    compact,
  }),
  'wiki.delete': z.object({ pageId: id }),
  'wiki.revisions': z.object({ pageId: id }),
  'wiki.restore': z.object({ pageId: id, revision: z.number().int().min(1) }),
  'wiki.lint': z
    .object({
      showId: id.optional(),
      teamId: id.optional(),
      /** Return the counts only: every item list empty. */
      countsOnly: z.boolean().optional(),
      /** Keep only these item lists (output keys); the others come back empty. */
      only: z.array(z.string().trim().min(1).max(64)).min(1).max(40).optional(),
      /** Item lists only for these pages (counts stay the whole wiki's). */
      pageIds: z.array(id).min(1).max(500).optional(),
      /** Item lists only for pages updated at or after this ISO date / date-time. */
      updatedSince: isoTime.optional(),
    })
    .refine((v) => (v.showId === undefined) !== (v.teamId === undefined), {
      message: 'Pass exactly one of showId or teamId',
    }),

  // ── knowledge graph ───────────────────────────────────────
  'graph.entity': z
    .object({
      showId: id.optional(),
      teamId: id.optional(),
      /** Page title, alias or page id. */
      entity: z.string().trim().min(1).max(200),
      /** Max related pages returned. */
      relatedLimit: z.number().int().min(0).max(200).default(25),
    })
    .refine((v) => (v.showId === undefined) !== (v.teamId === undefined), {
      message: 'Pass exactly one of showId or teamId',
    }),
  'graph.entities': z
    .object({
      showId: id.optional(),
      teamId: id.optional(),
      /** Page titles, aliases or page ids; default: every person, bit and topic page of the graph. */
      entities: z.array(z.string().trim().min(1).max(200)).min(1).max(200).optional(),
      limit: z.number().int().min(1).max(200).default(100),
      offset: z.number().int().min(0).max(100000).default(0),
    })
    .refine((v) => (v.showId === undefined) !== (v.teamId === undefined), {
      message: 'Pass exactly one of showId or teamId',
    }),
  'graph.export': z.object({
    showId: id,
    /** "jsonl": property-graph rows (nodes, edges, moments, chunks), paged. "jsonld": one schema.org JSON-LD document. */
    format: z.enum(['jsonl', 'jsonld']).default('jsonl'),
    /** jsonl only: which rows. "chunks" are wiki sections ready for a vector index. */
    section: z.enum(['all', 'nodes', 'edges', 'moments', 'chunks']).default('all'),
    /** Rows per page; the file downloads take everything in one call. */
    limit: z.number().int().min(1).max(1000000).default(500),
    offset: z.number().int().min(0).max(1000000).default(0),
  }),
} as const;

/**
 * The module's op inputs with the variant's page kinds in wiki.list / wiki.upsert `kind`. For
 * AutoLogger's kinds it returns knowledgeOpInputs itself, so its schemas stay byte-identical.
 */
export function knowledgeOpInputsFor(kinds: readonly string[]): typeof knowledgeOpInputs {
  const same = kinds.length === WIKI_KINDS.length && kinds.every((k, i) => k === WIKI_KINDS[i]);
  if (same) return knowledgeOpInputs;
  if (!kinds.length) throw new Error('knowledgeOpInputsFor: no page kinds');
  const kind = z.enum(kinds as [string, ...string[]]);
  // safeExtend keeps the refinements (exactly one of showId / teamId…).
  const widen = (s: unknown) => s as z.ZodObject<z.ZodRawShape>;
  return {
    ...knowledgeOpInputs,
    // citesDocument: only a variant's catalog has it (wiki.list reads it when docCitations are on).
    // hub: pages naming that topic hub on their **Hub:** line (variant wikis use hub lines).
    'wiki.list': widen(knowledgeOpInputs['wiki.list']).safeExtend({
      kind: kind.optional(),
      citesDocument: id.optional(),
      hub: hubInput.optional(),
    }),
    'wiki.upsert': widen(knowledgeOpInputs['wiki.upsert']).safeExtend({ kind }),
    // claims: only a variant's catalog has it (wiki.get reads it when claims are on).
    'wiki.get': widen(knowledgeOpInputs['wiki.get']).safeExtend({
      claims: z
        .array(z.string().regex(/^claim-\d+$/, 'a claim anchor, e.g. claim-3'))
        .min(1)
        .max(50)
        .optional(),
    }),
  } as unknown as typeof knowledgeOpInputs;
}

// ── Study extensions: registered only by a variant that turns them on (ops/study.ts) ──

export const GATES = ['evals', 'trigger', 'security', 'validation'] as const;
export type Gate = (typeof GATES)[number];

export const studyKnowledgeOpInputs = {
  'wiki.recordGate': z.object({
    pageId: id,
    /** evals (plugin eval suite), trigger (description check), security (review), validation (plugin validator). */
    gate: z.enum(GATES),
    result: z.enum(['pass', 'pass_with_notes', 'fail']),
    /** Your run's id (e.g. the eval run or session id), so a result can be traced. */
    runId: z.string().trim().min(1).max(200),
    /** The page revision you checked (default: the current one). */
    revision: z.number().int().min(1).optional(),
    details: z.string().max(20_000).optional(),
  }),
  'wiki.claims': z.object({
    /** The space whose claims to search. */
    showId: id,
    /** Words to find in the claim text or its page title (web search syntax); omit to list. */
    query: z.string().trim().min(1).max(500).optional(),
    /** Default consensus and contested: superseded claims only when asked for. */
    status: z
      .array(z.enum(['consensus', 'contested', 'superseded']))
      .min(1)
      .max(3)
      .optional(),
    /** Claims carrying any of these tags (cost, latency…). */
    tags: z
      .array(
        z
          .string()
          .trim()
          .regex(/^[^\s,]{1,40}$/, 'a tag is one word, e.g. cost'),
      )
      .min(1)
      .max(10)
      .optional(),
    /** Claims citing this document. */
    documentId: id.optional(),
    /** Claims of this page only. */
    pageId: id.optional(),
    limit: z.number().int().min(1).max(100).default(20),
    offset: z.number().int().min(0).max(10_000).default(0),
  }),
  'wiki.communities': z.object({
    /** The space whose wiki to cluster. */
    showId: id,
    /** Above 1: more, smaller communities; below 1: fewer, larger ones. */
    resolution: z.number().min(0.1).max(5).default(1),
    /** Smaller communities are left out (counted in `small`). */
    minSize: z.number().int().min(1).max(100).default(3),
    /** Only communities no single topic hub covers (its main hub holds under half its pages). */
    uncovered: z.boolean().default(false),
    /** Only communities with no theme page yet, or whose theme is stale. */
    needsTheme: z.boolean().default(false),
    /** Pages listed per community, most connected first. */
    pagesPerCommunity: z.number().int().min(1).max(100).default(10),
    /** Where each community's page list starts (its nextPageOffset), to read a big one in parts. */
    pageOffset: z.number().int().min(0).max(100_000).default(0),
    /** Only this community (c3), as a call with the same resolution numbered it. */
    community: z
      .string()
      .regex(
        /^c[1-9][0-9]{0,4}(\.[1-9][0-9]{0,4})?$/,
        'a community id from wiki_communities, e.g. c3 or c3.2',
      )
      .optional(),
    /** List the sub-communities of this community (c3): its own pages split again, as c3.1, c3.2… */
    within: z
      .string()
      .regex(/^c[1-9][0-9]{0,4}$/, 'a top-level community id from wiki_communities, e.g. c3')
      .optional(),
    /** With community: its fingerprint from that call; a community that changed since answers conflict. */
    fingerprint: z
      .string()
      .regex(/^[0-9a-f]{12}$/, 'a community fingerprint from wiki_communities')
      .optional(),
    limit: z.number().int().min(1).max(50).default(20),
    offset: z.number().int().min(0).max(10_000).default(0),
  }),
  'wiki.approve': z.object({
    pageId: id,
    /** The revision you reviewed; it must still be the page's current one. */
    revision: z.number().int().min(1),
    note: z.string().max(2000).optional(),
  }),
  'knowledge.export': z.object({
    showId: id,
    /** The release version (semver, e.g. 1.4.0): the branch `release/<version>` and tag `v<version>`. */
    version: z
      .string()
      .regex(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/, 'version must be semver, e.g. 1.4.0'),
    /** Report what would ship and every gate's result without pushing anything. */
    dryRun: z.boolean().default(false),
    /** Pages (ids) to leave out on purpose, e.g. one approved but edited since; the report lists them. */
    exclude: z.array(id).max(200).optional(),
  }),
} as const;

export interface GateRecord {
  id: string;
  pageId: string;
  gate: Gate;
  result: 'pass' | 'pass_with_notes' | 'fail';
  revision: number;
  runId: string;
  createdAt: string;
  /** Newer than the page's last body change and every claim it cites. */
  current: boolean;
}

export interface ExportPageReport {
  pageId: string;
  title: string;
  kind: string;
  /** The approved revision that would ship (null: never approved). */
  approvedRevision: number | null;
  /** It has an approval (its newest), so it ships unless excluded or it has issues. */
  ships: boolean;
  /** Left out on purpose (`exclude`). */
  excluded: boolean;
  /** Why the page can't ship: app-side issues, stale or failed agent gates, approval. */
  issues: { gate: string; message: string }[];
}

export interface ExportResult {
  version: string;
  dryRun: boolean;
  /** False when any page has issues: nothing is pushed. */
  ok: boolean;
  pages: ExportPageReport[];
  /** Page ids left out on purpose (`exclude`). */
  excluded: string[];
  /** The plugin tree that ships (paths and sizes). */
  files: { path: string; bytes: number }[];
  /** The export job (not dryRun, ok); its result has the pushed branch, tag and commit. */
  jobId: string | null;
}

/** One claim found by wiki.claims. */
export interface ClaimHit {
  pageId: string;
  title: string;
  kind: string;
  anchor: string;
  /** `[[Title#claim-N]]`, the link a skill line or another page cites it with. */
  link: string;
  text: string;
  status: string;
  applies: string;
  checked: string;
  tags: string[];
  docIds: string[];
  /** Distinct documents plus recording citations on the claim line. */
  sources: number;
  /** Relevance to the query (null without one). */
  rank: number | null;
}

/** A page of a wiki.communities community. */
export interface CommunityPage {
  pageId: string;
  title: string;
  kind: string;
  /** The topic hub its `**Hub:**` line names; null without one. */
  hub: string | null;
  /** Its edge weight to the rest of its community (links plus shared sources). */
  weight: number;
}

export interface WikiCommunity {
  /**
   * c1, c2… largest first, numbered before the uncovered filter and paging: the same id names the
   * same community across calls with the same resolution while the wiki is unchanged (minSize
   * only drops the smallest, last ones).
   */
  id: string;
  /**
   * A short hash of its sorted page ids: passed back with `community`, a community whose pages
   * changed since answers conflict instead of naming different pages under the same id.
   */
  fingerprint: string;
  size: number;
  /** From pageOffset, pagesPerCommunity at most. */
  pages: CommunityPage[];
  /** pageOffset of the rest of its pages; null when the list reaches its last page. */
  nextPageOffset: number | null;
  /** Topic hubs its pages name, most pages first (pageId null: no page has that title). */
  hubs: { title: string; pageId: string | null; pages: number }[];
  /** The hub most of its pages name, with the share of its pages that do (0..1). */
  mainHub: { title: string; pageId: string | null; share: number } | null;
  /** The main hub holds at least half the pages. */
  covered: boolean;
  /** Pages with no `**Hub:**` line. */
  hubless: number;
  /** Documents most cited by its pages (title null when unknown), at most 5; recordings not counted. */
  documents: { documentId: string; title: string | null; pages: number }[];
  /**
   * Its theme page (the variant's theme kind): the one whose `## Pages` overlap it most, at least
   * half (Jaccard); null when none does. What changed since the theme was saved: pages the
   * community gained (added), pages the theme lists that left it or are gone (removed), and pages
   * in both saved after the theme (edited); stale when any is above 0. The lists only when one
   * community is asked for (`community`).
   */
  theme: {
    pageId: string;
    title: string;
    overlap: number;
    added: number;
    removed: number;
    edited: number;
    stale: boolean;
    addedPages?: { pageId: string; title: string }[];
    /** Titles as the theme's `## Pages` writes them. */
    removedPages?: string[];
    editedPages?: { pageId: string; title: string }[];
  } | null;
  /**
   * Top level only: sub-themes (theme pages with a `**Parent:**` line naming this community's
   * theme), read with `within`.
   */
  subThemes?: number;
}

export interface WikiCommunities {
  /** Pages in the graph (the space's pages less the main hub and the topic hubs: pages its `## Topics` lists or a `**Hub:**` line names). */
  pages: number;
  /** Distinct page pairs joined by a link or a shared source. */
  edges: number;
  /** Pages with no link or shared source to another page (left out of communities). */
  isolated: number;
  /** Communities under minSize (isolated pages not counted). */
  small: number;
  modularity: number;
  /** Communities matching the filters, before paging. */
  total: number;
  communities: WikiCommunity[];
  nextOffset: number | null;
  /** Theme pages that match no community at this resolution and minSize. Only with a theme kind. */
  orphanThemes?: { pageId: string; title: string }[];
}

export interface StudyKnowledgeOpOutputs {
  'wiki.claims': { claims: ClaimHit[]; nextOffset: number | null };
  'wiki.communities': WikiCommunities;
  'wiki.recordGate': GateRecord;
  'wiki.approve': { pageId: string; revision: number; approvedAt: string };
  'knowledge.export': ExportResult;
}

export type CompactWikiPage = Pick<WikiPage, 'id' | 'title' | 'kind' | 'revision'> & {
  /** [[link]] targets in the body that match no page title or alias in the show. */
  unresolvedLinks: string[];
} & WikiSavedCitations;

export interface KnowledgeOpOutputs {
  'wiki.list': WikiList;
  'wiki.get': WikiPage;
  'wiki.upsert': WikiPage & WikiSavedCitations;
  // The page summary (WikiPageSummary), spelled via WikiPage so it doesn't depend on that import.
  'wiki.patch': Omit<WikiPage, 'bodyMd' | 'backlinks' | 'backlinkCount'> & WikiSavedCitations;
  'wiki.delete': { deleted: true };
  'wiki.revisions': WikiRevision[];
  'wiki.restore': WikiPage;
  'wiki.lint': WikiLint;
  'wiki.createUpload': WikiUpload;
  'wiki.move': WikiPage & WikiSavedCitations;
  'wiki.merge': WikiPage & WikiSavedCitations & WikiMerged;
  'graph.entity': GraphEntity;
  'graph.entities': GraphEntityCounts;
  'graph.export': GraphExportRows | GraphExportJsonLd;
}

export interface KnowledgeCompactOpOutputs {
  'wiki.upsert': CompactWikiPage;
  'wiki.patch': CompactWikiPage;
  'wiki.move': CompactWikiPage;
  'wiki.merge': CompactWikiPage & WikiMerged;
}

/** What wiki.merge did besides saving the kept page. */
export interface WikiMerged {
  merged: { pageId: string; title: string };
  /** Names the kept page took over: the merged page's title and aliases. */
  aliasesAdded: string[];
}

// ── Ranked wiki search: registered only by a variant that imports ops/search.ts (Study) ──

export const wikiSearchOpInputs = {
  'wiki.search': z
    .object({
      /** A space's wiki (with its team's shared wiki unless includeTeam is false). */
      showId: id.optional(),
      /** Or the team's shared wiki alone. */
      teamId: id.optional(),
      query: z.string().trim().min(1).max(500),
      /** Only pages of these kinds. */
      kinds: z.array(z.string().min(1).max(40)).min(1).max(20).optional(),
      /** Only pages naming this topic hub on their **Hub:** line (its title, an alias or pageId). */
      hub: hubInput.optional(),
      /** Only pages changed at or after this time. */
      updatedSince: isoTime.optional(),
      includeTeam: z.boolean().default(true),
      /** Rank by meaning too (when the server has embeddings); false: words only. */
      meaning: z.boolean().default(true),
      limit: z.number().int().min(1).max(50).default(10),
      offset: z.number().int().min(0).max(10_000).default(0),
    })
    .refine((v) => Boolean(v.showId) !== Boolean(v.teamId), 'Give showId or teamId, not both.'),
} as const;

export interface WikiSearchHit {
  pageId: string;
  title: string;
  kind: string;
  /** The space whose wiki holds the page; null for a team wiki page (teamId set). */
  showId: string | null;
  teamId: string | null;
  /** Headings down to the best-matching part of the page ("Claims", "Setup > Keys"); null: before any heading. */
  section: string | null;
  /** The best-matching passage as read (links and citations as their labels), matches marked «…». */
  snippet: string;
  /** The topic hub the page names on its `**Hub:** [[…]]` line (pageId null when no page has that title). */
  hub: { title: string; pageId: string | null } | null;
  /**
   * Theme pages only (the variant's theme kind, a summary of a group of related pages): the hubs
   * the pages under its `## Pages` name, with page counts, most first.
   */
  hubs?: { title: string; pageId: string | null; pages: number }[];
  /** Relevance (higher is better), comparable within one result only. */
  rank: number;
  /**
   * What found it: the query's words, its meaning, or both; "community" for a theme page placed
   * after its best-ranked page because several of its pages rank near the top.
   */
  matchedBy: 'words' | 'meaning' | 'both' | 'community';
}

export interface WikiSearchOpOutputs {
  'wiki.search': {
    hits: WikiSearchHit[];
    nextOffset: number | null;
    /** Whether meaning was searched too (meaning not false and embeddings configured). */
    byMeaning: boolean;
  };
}
