// Plain types shared by the knowledge module's two platforms (Postgres and the Workers copy in
// workers/): what a variant configures and the host values the Workers copy also uses. No
// imports, so Workers code can use them without reaching @nrvo/kernel-pg.

export interface KnowledgeConfig {
  /**
   * Scope kinds registered with the kernel (registerScopeKind): `team` holds the shared wiki,
   * `space` has its own wiki (AutoLogger: show), `source` is what citations point at
   * (AutoLogger: session; its parent scope is its space).
   */
  scopes: { team: string; space: string; source: string };
  /**
   * The fixed `##` sections of each page kind, in order (wiki.lint layout and the save review).
   * Kinds without an entry have no fixed layout.
   */
  layout: Readonly<Record<string, readonly string[]>>;
  /** Label of a space and a source in messages ("This show already has a hub"). */
  labels: { space: string; source: string };
  /**
   * The page kinds agents may write (wiki.upsert / wiki.list `kind`). The variant builds its op
   * input schemas from them with knowledgeOpInputsFor; AutoLogger keeps WIKI_KINDS.
   */
  kinds: readonly string[];
  /** Study extensions; unset (AutoLogger) leaves every one off. */
  extensions?: KnowledgeExtensions;
  /**
   * The module's op descriptions in the variant's words, by op name (e.g. 'wiki.upsert'): the MCP
   * tool list shows these instead. An op without one keeps the module's text (AutoLogger's).
   * wiki.lint's research note (the `study` part) is still appended after its override.
   */
  descriptions?: Readonly<Record<string, string>>;
  /**
   * wiki.lint's toolWords check (words like "transcript" in prose), on unless false. Study turns
   * it off: its source pages describe recordings and their transcripts on purpose.
   */
  toolWords?: boolean;
}

/** Features a research variant turns on (apps/study/docs/study-variant.md). */
export interface KnowledgeExtensions {
  /** Parse, index and lint `[label](@doc:<docId>#"quote")` citations (host.docAnchors). */
  docCitations?: boolean;
  /** Page kinds whose `## Claims` items are indexed (wiki_claims) and linted. */
  claimKinds?: readonly string[];
  /** The page kinds that hold a skill (SKILL.md) and an agent (.md); both are linted and exported. */
  skillKinds?: { skill: string; agent: string };
  /** Claims checked longer ago than this many days are flagged stale (default 180). */
  claimStaleDays?: number;
  /**
   * The page kind of a theme: an agent's summary of one wiki.communities community, its pages
   * listed under `## Pages`. Themes stay out of the community graph; wiki.communities matches
   * each community to its theme and says what changed since the theme was written.
   */
  themeKind?: string;
  /**
   * The page kind that describes one document or recording read (Study: "source"): wiki.lint's
   * study.docsWithoutSourcePage lists cited documents no such page describes.
   */
  sourceKind?: string;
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

/** One stretch of a source to read the words of (wiki.lint unheardLinks). */
export interface TextRange {
  i: number;
  sourceId: string;
  startSec: number;
  endSec: number;
}
