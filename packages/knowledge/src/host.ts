// What the knowledge module needs from its variant, and nothing more. Everything outside the
// module's own tables (spaces, sources, transcripts, logged items, object storage) is reached
// through these functions, which take plain ids and return plain values: in-process they share
// the op's transaction (ctx.db); out of process they become calls to the variant.
//
// Vocabulary: a *space* is what a wiki belongs to (AutoLogger: a show; its team has a shared wiki
// too), a *source* is a recording pages cite by time range (AutoLogger: a session). Field names
// keep AutoLogger's (`showId`, `sessionId`) where they mirror stored columns.

import type { DbOrTx, ScopeCtx } from '@nrvo/kernel-pg';
import type { Moment } from './contract/types.ts';

/** A source pages can cite (AutoLogger: a session). */
export interface SourceInfo {
  id: string;
  /** The space it belongs to (AutoLogger: its show). */
  showId: string;
  title: string;
  /** Episode label, '' when none; when every source of a space has a number they order by it. */
  episode: string;
  /** Publication date (YYYY-MM-DD), else null (createdAt is used). */
  episodeDate: string | null;
  createdAt: Date;
}

/** A space as the graph names it (AutoLogger: a show). */
export interface SpaceInfo {
  id: string;
  name: string;
  /** Short code (AutoLogger: the show code, used in `CODE-EPISODE` citation refs). */
  code: string;
  /** The exported plugin's name (Study's export settings); default: the name as a slug. */
  pluginName?: string | null;
  /** The exported plugin's license, an SPDX id (EXPORT_LICENSES); none: no LICENSE file. */
  pluginLicense?: string | null;
  /** The exported plugin's author (plugin.json `author.name`, the LICENSE copyright holder). */
  pluginAuthor?: string | null;
  /** The `owner/repo` the plugin is pushed to, for the README's install line; none: local. */
  pluginRepo?: string | null;
}

/** One stretch of a source to read the words of (wiki.lint unheardLinks). */
export interface TextRange {
  i: number;
  sourceId: string;
  startSec: number;
  endSec: number;
}

/** Object storage for page bodies sent as files (wiki.createUpload). */
export interface KnowledgeStorage {
  /** Throws `unavailable` when storage is not configured. */
  require(): void;
  head(key: string): Promise<{ size: number } | null>;
  getBytes(key: string): Promise<Uint8Array | null>;
  delete(key: string): Promise<void>;
  /** Object key of a body upload for a space's wiki or the team's. */
  uploadKey(wiki: { showId: string } | { teamId: string }, uploadId: string): string;
  /** The short URL a client PUTs an upload to (the variant serves it). */
  uploadUrl(uploadId: string): string;
  /** Largest upload accepted, in bytes. */
  maxBytes: number;
  /** How long an upload URL works, in seconds. */
  urlTtlSec: number;
}

export interface KnowledgeHost {
  /** Every space of a team, without an access check (link resolution counts all of them). */
  teamSpaces(db: DbOrTx, teamId: string): Promise<string[]>;
  /** The spaces of a team the actor can read. */
  readableSpaces(ctx: ScopeCtx, teamId: string): Promise<string[]>;
  /** A space's team, or null when the space does not exist (no access check). */
  spaceTeam(db: DbOrTx, spaceId: string): Promise<string | null>;
  /**
   * Lock a space against deletion until the transaction ends (AutoLogger: the show row, FOR KEY
   * SHARE), so a wiki write cannot race the space's delete (#452). False when it is gone.
   */
  lockSpace(db: DbOrTx, spaceId: string): Promise<boolean>;
  /** Name and code of a space the caller already checked access to. */
  space(ctx: ScopeCtx, spaceId: string): Promise<SpaceInfo | null>;
  /** The sources of spaces the caller already checked access to. */
  spaceSources(ctx: ScopeCtx, spaceIds: string[]): Promise<SourceInfo[]>;
  /** Sources by id, keeping only those in a space of this team that the actor can read. */
  readableSources(ctx: ScopeCtx, teamId: string, ids: string[]): Promise<SourceInfo[]>;
  /**
   * Where each source's recorded audio ends (seconds from its start; null when not measured),
   * for sources by id in spaces of this team the actor can read; other ids are absent.
   */
  sourceEnds(ctx: ScopeCtx, teamId: string, ids: string[]): Promise<Map<string, number | null>>;
  /**
   * Short refs for sources in citations (`[label](@CODE-12:start-end)`) → source id, over the
   * readable sources of the team; null when two sources share a ref. Keys are `CODE-N`: the
   * space code upper-cased and the episode number without leading zeros.
   */
  sourceRefs(ctx: ScopeCtx, teamId: string): Promise<Map<string, string | null>>;
  /**
   * The words said in each range, lower-cased, speaker labels included, keyed by range `i`;
   * ranges outside the team's readable sources are left out. May throw (lint then skips it).
   */
  sourceText(ctx: ScopeCtx, teamId: string, ranges: TextRange[]): Promise<Map<number, string>>;
  /**
   * Logged items the graph tags with entity names (AutoLogger: topics and events) as moments of
   * these sources (`sources` gives their titles and dates). Ids in `untagged` are moments that
   * must never be tagged (AutoLogger: "Note" events).
   */
  taggedMoments(
    ctx: ScopeCtx,
    sources: ReadonlyMap<string, { id: string; title: string; date: string }>,
    sourceIds: string[],
  ): Promise<{ moments: Moment[]; untagged: Set<string> }>;
  /**
   * What changed in these sources' transcripts after `since`: edits with their range, and
   * re-transcriptions (the whole transcript), oldest first. wiki.get / wiki.list report the
   * citations they touch as sourceChanges. No access check (the caller checked the page's wiki).
   * Optional: without it pages report no transcript changes.
   */
  transcriptChanges?(
    db: DbOrTx,
    sourceIds: string[],
    since: Date,
  ): Promise<SourceTranscriptChange[]>;
  storage: KnowledgeStorage;
  /** The variant's public base URL, without a trailing slash (JSON-LD `@base`). */
  publicUrl(): string;

  // ── Study extensions (configureKnowledge `extensions`); a variant leaving them off omits these.

  /**
   * Find document quotes (extensions.docCitations): for each ref, the document in this space
   * (another space's or a missing id → `unknown_document`) and where its quote is in the newest
   * snapshot. With `snapshotId` (where the quote was found when the page was saved) the quote is
   * re-anchored from there (documents' reanchor: same, moved, changed or gone); without it, it is
   * looked up in the newest snapshot. No access check (the caller checked the space).
   */
  docAnchors?(db: DbOrTx, spaceId: string, refs: DocAnchorRef[]): Promise<DocAnchor[]>;
  /**
   * Push an exported plugin tree as a release (knowledge.export's job): a new branch
   * `release/<version>` with one commit holding exactly `files`, and the tag `v<version>`, to the
   * space's configured repository. Never force-pushes and never touches the default branch; an
   * existing tag or branch fails (conflict). AutoLogger-free reference: exportGit.ts.
   */
  pushExport?(spaceId: string, release: ExportRelease): Promise<ExportPushResult>;
  /**
   * Sources among `ids` that have no transcript to cite and never will until a person acts (Study:
   * a proposed or rejected recording), each with a short reason such as "no transcript (recording
   * not approved)"; others are absent. wiki.lint's `study.untranscribedCitations` lists the
   * citations of these. Only sources in a space of the same team as `spaceId` (the linted space)
   * are reported, so nothing is said about another team's sources.
   */
  untranscribedSources?(db: DbOrTx, spaceId: string, ids: string[]): Promise<Map<string, string>>;
  /**
   * Status, title and times of documents of this space (extensions.docCitations; other ids are
   * absent): changedAt = when its text last changed (newest snapshot with new content),
   * decidedAt = its last approval or withdrawal. wiki.get / wiki.list sourceChanges use it.
   */
  documentStates?(db: DbOrTx, spaceId: string, ids: string[]): Promise<Map<string, DocumentState>>;
  /** Queue knowledge.export's job (the variant's job queue); returns its id. */
  enqueueExport?(db: DbOrTx, job: ExportJob): Promise<string>;
}

/** A change to a source's transcript (see KnowledgeHost.transcriptChanges). */
export interface SourceTranscriptChange {
  sourceId: string;
  /** `edit`: words or a speaker in [startSec, endSec]; `retranscribed`: the whole transcript (replaced or switched). */
  kind: 'edit' | 'retranscribed';
  startSec: number | null;
  endSec: number | null;
  at: Date;
}

/** See KnowledgeHost.documentStates. */
export interface DocumentState {
  /** approved, withdrawn, rejected or proposed: only approved counts as evidence. */
  status: string;
  title: string | null;
  url: string;
  changedAt: Date | null;
  decidedAt: Date | null;
}

/** One document quote to find (see KnowledgeHost.docAnchors). */
export interface DocAnchorRef {
  docId: string;
  exact: string;
  prefix?: string;
  suffix?: string;
  snapshotId?: string | null;
  sectionPath?: string | null;
}

export interface DocAnchor {
  /**
   * unknown_document: not a document of this space; no_text: nothing fetched or extracted yet;
   * withdrawn: a document of this space that is not approved (withdrawn by a person, or never
   * approved) — its quotes are no evidence, whatever its trust.
   */
  status: 'same' | 'moved' | 'changed' | 'gone' | 'unknown_document' | 'no_text' | 'withdrawn';
  /** The newest snapshot the quote was looked for in (null without one). */
  snapshotId: string | null;
  sectionPath: string | null;
  title: string | null;
  url: string | null;
  /** The trust tier of the allowlist entry the document came through, as that entry is now. */
  trust: 'primary' | 'reputable' | 'community' | null;
  /** When the document's text last changed (its newest snapshot with new content). */
  changedAt: Date | null;
}

/** A plugin release to push. */
export interface ExportRelease {
  version: string;
  /** Plugin-relative paths → UTF-8 contents. */
  files: { path: string; content: string }[];
  message: string;
}

export interface ExportPushResult {
  branch: string;
  tag: string;
  commit: string;
}

/** knowledge.export's job payload. */
export interface ExportJob {
  spaceId: string;
  teamId: string;
  version: string;
  actorId: string;
  /** The tree the op checked (every gate passed), pushed as is. */
  files: { path: string; content: string }[];
}
