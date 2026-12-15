// The Workers copy of ../documents.ts on SQLite: row → wire mapping, allowlist matching, the
// approval rule, creating a document, and which hosts a document's fetch may reach. Ids are scoped
// to the space (newScopedId), so an op given only a document or source id finds its object.
// No import side effects (the ops register in ops.ts).

import { type DbOrTx, homeOfId, newScopedId, notFound, type ObjectRef } from '@nrvo/kernel';
import { and, asc, eq, inArray } from 'drizzle-orm';
import type {
  DocSourceInfo,
  DocumentInfo,
  DocumentStatus,
  SnapshotInfo,
  TrustTier,
} from '../contract/types.ts';
import type { ApprovalCandidate } from './host.ts';
import { docSnapshots, docSnapshotTexts, docSources, documents } from './schema.ts';
import {
  entryMatches,
  hostMatches,
  hostOf,
  normalizeDomainEntry,
  parseDomainEntry,
} from './urls.ts';

export type DocumentRow = typeof documents.$inferSelect;
export type SourceRow = typeof docSources.$inferSelect;
export type SnapshotRow = typeof docSnapshots.$inferSelect;

/** The object that holds a space's documents (its home in the router). */
export const spaceRef = (spaceId: string): ObjectRef => ({ kind: 'space', id: spaceId });
/** The space object an id of the module names; a malformed or foreign id is not found. */
export function spaceHomeOf(id: string): ObjectRef {
  const home = homeOfId(id);
  if (home?.kind !== 'space') throw notFound('Not found');
  return home;
}

/** A new id of the module's (`doc`, `dsr`, `dsn`, `dsc`, `fdi`) that names its space's object. */
export const spaceScopedId = (prefix: string, spaceId: string) =>
  newScopedId(prefix, spaceRef(spaceId));

const iso = (d: Date | null): string | null => (d ? d.toISOString() : null);

export const toDocumentInfo = (r: DocumentRow): DocumentInfo => ({
  id: r.id,
  spaceId: r.spaceId,
  url: r.url,
  title: r.title,
  authors: r.authors,
  publishedAt: iso(r.publishedAt),
  status: r.status,
  trust: r.trust,
  sourceId: r.sourceId,
  note: r.note,
  triageNote: r.triageNote,
  triageTopic: r.triageTopic,
  triageVerdict: r.triageVerdict,
  triagedBy: r.triagedBy,
  triagedAt: iso(r.triagedAt),
  proposedBy: r.proposedBy,
  decidedBy: r.decidedBy,
  decidedAt: iso(r.decidedAt),
  latestSnapshotId: r.latestSnapshotId,
  lastFetchedAt: iso(r.lastFetchedAt),
  fetchError: r.fetchError,
  createdAt: r.createdAt.toISOString(),
});

export const toSourceInfo = (r: SourceRow): DocSourceInfo => ({
  id: r.id,
  spaceId: r.spaceId,
  kind: r.kind,
  value: r.value,
  trust: r.trust,
  label: r.label,
  notes: r.notes,
  pollIntervalMin: r.pollIntervalMin,
  autoApprove: r.autoApprove,
  lastPolledAt: iso(r.lastPolledAt),
  nextPollAt: iso(nextPollAt(r)),
  pollError: r.pollError,
});

/** What a document fetch accepts (as Postgres's jobs.ts). */
export const DOCUMENT_CONTENT_TYPES = [
  'text/html',
  'application/xhtml+xml',
  'application/pdf',
  'text/plain',
  'text/markdown',
] as const;

/** Source kinds the scheduler polls (jobs.ts dueFeeds); the others are never polled. */
export const POLLED_KINDS: readonly string[] = ['rss', 'atom', 'arxiv_query', 'changelog'];
/** Feed kinds whose items may be approved at once (autoApprove). */
export const AUTO_APPROVE_KINDS: readonly string[] = ['rss', 'atom', 'arxiv_query'];

/**
 * When a feed is next due, by dueFeeds' rule: never polled → due since it was added; else
 * lastPolledAt + pollIntervalMin. Null for entries that are never polled.
 */
export function nextPollAt(
  r: Pick<SourceRow, 'kind' | 'lastPolledAt' | 'pollIntervalMin' | 'createdAt'>,
): Date | null {
  if (!POLLED_KINDS.includes(r.kind)) return null;
  if (!r.lastPolledAt) return r.createdAt;
  return new Date(r.lastPolledAt.getTime() + r.pollIntervalMin * 60_000);
}

export const toSnapshotInfo = (r: SnapshotRow): SnapshotInfo => ({
  id: r.id,
  fetchedAt: r.fetchedAt.toISOString(),
  finalUrl: r.finalUrl,
  contentType: r.contentType,
  title: r.title,
  licence: r.licence,
  chars: r.chars,
});

const TRUST_RANK: Record<TrustTier, number> = { primary: 3, reputable: 2, community: 1 };

/** The host a source is served from: a domain entry's domain, a feed URL's host, or arXiv's API. */
export function sourceHost(s: Pick<SourceRow, 'kind' | 'value'>): string | null {
  if (s.kind === 'domain') return parseDomainEntry(s.value).domain;
  if (s.kind === 'arxiv_query') return 'export.arxiv.org';
  if (s.kind === 'youtube_channel') return null;
  try {
    return hostOf(s.value).replace(/^www\./, '');
  } catch {
    return null;
  }
}

/** The most trusted `domain` entry of a space a URL falls under (urls.ts entryScope). */
export function bestDomainSource(sources: SourceRow[], url: string): SourceRow | null {
  let best: SourceRow | null = null;
  for (const s of sources)
    if (s.kind === 'domain' && entryMatches(url, s.value))
      if (!best || TRUST_RANK[s.trust] > TRUST_RANK[best.trust]) best = s;
  return best;
}

export const spaceSources = (db: DbOrTx, spaceId: string): Promise<SourceRow[]> =>
  db.select().from(docSources).where(eq(docSources.spaceId, spaceId));

/** The default approval rule: a primary/reputable domain on the allowlist approves at once. */
export function defaultApproval(c: ApprovalCandidate): DocumentStatus {
  return c.source && (c.source.trust === 'primary' || c.source.trust === 'reputable')
    ? 'approved'
    : 'proposed';
}

/**
 * The domains of a space's whole-domain `domain` entries (`example.com`, `*.example.com`): what
 * its documents may be fetched from. A path entry (`github.com/anthropics`) does not open its
 * whole host; its documents reach their own host through allowedHosts.
 */
export const domainHosts = (sources: SourceRow[]): string[] =>
  sources
    .filter((s) => s.kind === 'domain')
    .map((s) => parseDomainEntry(s.value))
    .filter((e) => !e.path)
    .map((e) => e.domain);

/**
 * Hosts a document's fetch may reach: the space's allowlisted domains (`domain` entries only — a
 * feed on a shared host such as github.com or medium.com does not open that whole host) and the
 * document's own host, since it is approved (a human approval of an off-list URL allows that one
 * document, not its domain).
 */
export function allowedHosts(sources: SourceRow[], doc: Pick<DocumentRow, 'url'>): string[] {
  return [...new Set([...domainHosts(sources), hostOf(doc.url).replace(/^www\./, '')])];
}

export const hostAllowed = (hosts: string[], host: string): boolean =>
  hosts.some((d) => hostMatches(host, d));

const CHANNEL_ID = /^UC[A-Za-z0-9_-]{22}$/;
const HANDLE = /^@[A-Za-z0-9._-]{3,30}$/;

/**
 * A YouTube channel as an allowlist value: its channel id (`UC…`) or its handle, lower-cased
 * (`@anthropic-ai`), from either of those or a youtube.com/channel/UC… or youtube.com/@handle URL.
 */
export function normalizeYoutubeChannel(value: string): string {
  let v = value.trim();
  if (/^https?:\/\//i.test(v)) {
    const u = new URL(v);
    if (!/(^|\.)youtube\.com$/i.test(u.hostname)) throw new Error('Not a youtube.com channel URL');
    const parts = u.pathname.split('/').filter(Boolean);
    v = parts[0] === 'channel' ? (parts[1] ?? '') : (parts[0] ?? '');
  }
  if (CHANNEL_ID.test(v)) return v;
  if (!v.startsWith('@')) v = `@${v}`;
  if (HANDLE.test(v)) return v.toLowerCase();
  throw new Error('A YouTube channel is a channel id (UC…), a @handle or its youtube.com URL');
}

/** Normalize a source's value by kind (domains lowercased and bare; URLs parsed). */
export function normalizeSourceValue(kind: SourceRow['kind'], value: string): string {
  if (kind === 'domain') return normalizeDomainEntry(value);
  if (kind === 'arxiv_query') return value.trim();
  if (kind === 'youtube_channel') return normalizeYoutubeChannel(value);
  const u = new URL(value.trim());
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('Feed URLs are http(s)');
  u.hash = '';
  return u.toString();
}

const maxTier = (a: TrustTier | null, b: TrustTier | null): TrustTier | null =>
  !a ? b : !b ? a : TRUST_RANK[a] >= TRUST_RANK[b] ? a : b;

/**
 * The trust tier documents count at now, whatever was copied when they were proposed: the most
 * trusted of (a) the entry they came through, as it is today — a feed entry always, a `domain`
 * entry only while it still covers the URL (it may have been edited in place) — and (b) the best
 * `domain` entry covering the URL today. So lowering an entry's tier and removing it agree: either
 * way the document falls to the best other entry covering it, else null (also for a one-off
 * approval no entry covers).
 */
export async function liveTrust(
  db: DbOrTx,
  docs: Pick<DocumentRow, 'id' | 'spaceId' | 'url' | 'sourceId'>[],
): Promise<Map<string, TrustTier | null>> {
  const out = new Map<string, TrustTier | null>();
  if (!docs.length) return out;
  const spaceIds = [...new Set(docs.map((d) => d.spaceId))];
  const rows = await db.select().from(docSources).where(inArray(docSources.spaceId, spaceIds));
  const byId = new Map(rows.map((r) => [r.id, r]));
  for (const d of docs) {
    const src = d.sourceId ? byId.get(d.sourceId) : undefined;
    const own = src && (src.kind !== 'domain' || entryMatches(d.url, src.value)) ? src.trust : null;
    const best = bestDomainSource(
      rows.filter((r) => r.spaceId === d.spaceId),
      d.url,
    );
    out.set(d.id, maxTier(own, best?.trust ?? null));
  }
  return out;
}

/** Wire documents with their live trust tier (liveTrust). */
export async function toDocumentInfos(db: DbOrTx, rows: DocumentRow[]): Promise<DocumentInfo[]> {
  const trust = await liveTrust(db, rows);
  return rows.map((r) => ({ ...toDocumentInfo(r), trust: trust.get(r.id) ?? null }));
}

export interface NewDocument {
  spaceId: string;
  teamId: string;
  url: string;
  title?: string | null;
  authors?: string[];
  publishedAt?: Date | null;
  sourceId: string | null;
  trust: TrustTier | null;
  status: DocumentStatus;
  note?: string | null;
  proposedBy: string | null;
  proposedVia: string;
  decidedBy?: string | null;
}

/** Insert a document unless its URL is already in the space; returns the row and whether new. */
export async function insertDocument(
  db: DbOrTx,
  d: NewDocument,
): Promise<{ row: DocumentRow; created: boolean }> {
  const now = new Date();
  const [row] = await db
    .insert(documents)
    .values({
      id: spaceScopedId('doc', d.spaceId),
      spaceId: d.spaceId,
      teamId: d.teamId,
      url: d.url,
      title: d.title ?? null,
      authors: d.authors ?? [],
      publishedAt: d.publishedAt ?? null,
      sourceId: d.sourceId,
      trust: d.trust,
      status: d.status,
      note: d.note ?? null,
      proposedBy: d.proposedBy,
      proposedVia: d.proposedVia,
      decidedBy: d.status === 'proposed' ? null : (d.decidedBy ?? null),
      decidedAt: d.status === 'proposed' ? null : now,
    })
    .onConflictDoNothing({ target: [documents.spaceId, documents.url] })
    .returning();
  if (row) return { row, created: true };
  const [existing] = await db
    .select()
    .from(documents)
    .where(and(eq(documents.spaceId, d.spaceId), eq(documents.url, d.url)));
  return { row: existing!, created: false };
}

export const snapshotsOf = (db: DbOrTx, ids: string[]) =>
  ids.length ? db.select().from(docSnapshots).where(inArray(docSnapshots.id, ids)) : [];

/** Characters of a snapshot's text per row of doc_snapshot_texts (≤ 1.5 MB of UTF-8 each). */
export const TEXT_PART_CHARS = 500_000;

/** Store a snapshot's extracted text (replacing any earlier) and its length on the snapshot. */
export async function saveSnapshotText(
  db: DbOrTx,
  snapshotId: string,
  text: string,
): Promise<void> {
  await db.delete(docSnapshotTexts).where(eq(docSnapshotTexts.snapshotId, snapshotId));
  for (let part = 0; part * TEXT_PART_CHARS < text.length; part++)
    await db.insert(docSnapshotTexts).values({
      snapshotId,
      part,
      text: text.slice(part * TEXT_PART_CHARS, (part + 1) * TEXT_PART_CHARS),
    });
}

/** A snapshot's extracted text; null when it has none (not extracted, or extraction failed). */
export async function snapshotText(db: DbOrTx, snapshotId: string): Promise<string | null> {
  const [snap] = await db
    .select({ chars: docSnapshots.chars })
    .from(docSnapshots)
    .where(eq(docSnapshots.id, snapshotId));
  if (snap?.chars == null) return null;
  const parts = await db
    .select({ text: docSnapshotTexts.text })
    .from(docSnapshotTexts)
    .where(eq(docSnapshotTexts.snapshotId, snapshotId))
    .orderBy(asc(docSnapshotTexts.part));
  return parts.map((p) => p.text).join('');
}
