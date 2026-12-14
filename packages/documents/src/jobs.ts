// The module's background work. The variant's worker claims `doc_fetch`, `doc_extract` and
// `feed_poll` jobs from its queue and calls these handlers with the job's payload; each returns a
// one-line result and throws PermanentError when retrying cannot help.
//
// - doc_fetch {documentId}: an approved document, fetched under the space's allowlist, robots.txt
//   (checked on every redirect hop) and the SSRF guard (net.ts); arXiv papers try their HTML
//   version, then the PDF. Unchanged
//   bytes (304, or the same sha256) add no snapshot. New bytes go to object storage and a
//   doc_extract job is queued (without storage the text is extracted at once and no bytes kept).
//   When the latest snapshot has no text (its extraction failed), the fetch is unconditional and
//   unchanged bytes are extracted again (documents.refetch retries a failed extraction this way).
// - doc_extract {snapshotId, documentId}: bytes → text + sections, in a worker thread with a timeout and a
//   memory cap (extractRun.ts); the newest extracted snapshot becomes the document's latest.
// - feed_poll {sourceId}: a feed's new items become documents — proposed, unless a person opted
//   the feed in (`autoApprove`) AND the feed is primary/reputable AND the item's URL falls under one
//   of the space's `domain` entries: then approved and queued for fetching. A `changelog` source is one page re-fetched on
//   every poll. arXiv API requests are spaced ≥ 3 s apart across all spaces and workers
//   (rateLimit.ts).

import { createHash } from 'node:crypto';
import { db, newId, PermanentError } from '@nrvo/kernel-pg';
import { getObjectBytes, putObjectBody, storageAvailable } from '@nrvo/kernel-pg/storage';
import { and, desc, eq, isNull, lt, notInArray, or, sql } from 'drizzle-orm';
import { documentsHost, documentsSettings } from './config.ts';
import {
  allowedHosts,
  domainHosts,
  hostAllowed,
  insertDocument,
  type SourceRow,
  sourceHost,
  spaceSources,
} from './documents.ts';
import { ExtractRefused } from './extract.ts';
import { extractIsolated } from './extractRun.ts';
import { parseFeed } from './feeds.ts';
import { embedDocSections } from './meaning.ts';
import { type FetchPolicy, FetchRefused, guardedFetch } from './net.ts';
import { ARXIV_API_HOST, waitForHostSlot } from './rateLimit.ts';
import { robotsAllows } from './robots.ts';
import { docSections, docSnapshots, docSources, documents, feedItems } from './schema.ts';
import { arxivCandidates, arxivId, arxivQueryUrl, entryMatches, normalizeUrl } from './urls.ts';

export const DOCUMENT_CONTENT_TYPES = [
  'text/html',
  'application/xhtml+xml',
  'application/pdf',
  'text/plain',
  'text/markdown',
] as const;
const FEED_CONTENT_TYPES = [
  'application/rss+xml',
  'application/atom+xml',
  'application/rdf+xml',
  'application/xml',
  'text/xml',
  'text/html',
];

const EXT: Record<string, string> = {
  'text/html': 'html',
  'application/xhtml+xml': 'html',
  'application/pdf': 'pdf',
  'text/plain': 'txt',
  'text/markdown': 'md',
};

/**
 * The fetch policy for a job: `hosts` (the allowlist for this fetch) and robots.txt checked on
 * every hop, the first URL and each redirect, except on `robotsExempt` hosts (the arXiv API).
 */
function policyFor(hosts: string[], robotsExempt: string[] = []): FetchPolicy {
  const s = documentsSettings();
  const base: FetchPolicy = {
    allowHost: (h) => hostAllowed(hosts, h),
    userAgent: s.userAgent,
    maxBytes: s.maxBytes,
    timeoutMs: s.timeoutMs,
    maxRedirects: s.maxRedirects,
    ...(s.resolver ? { resolver: s.resolver } : {}),
    ...(s.allowAddress ? { allowAddress: s.allowAddress } : {}),
  };
  return {
    ...base,
    async onHop(url) {
      if (robotsExempt.includes(url.hostname)) return;
      if (!(await robotsAllows(url.toString(), s.userAgent, base)))
        throw new FetchRefused('robots', `robots.txt of ${url.origin} disallows ${url}`);
    },
  };
}

const sha256 = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
const permanentCodes = new Set([
  'host',
  'scheme',
  'credentials',
  'address',
  'content_type',
  'too_large',
  'robots',
  'http_404',
  'http_410',
  'http_401',
  'http_403',
]);

async function setFetchError(documentId: string, message: string | null): Promise<void> {
  await db
    .update(documents)
    .set({
      fetchError: message?.slice(0, 1000) ?? null,
      lastFetchedAt: new Date(),
      updatedAt: new Date(),
    })
    .where(eq(documents.id, documentId));
}

/** Store extracted text and sections on a snapshot; make it the document's latest if newest. */
async function saveExtraction(snapshotId: string, bytes: Uint8Array): Promise<string> {
  const [snap] = await db.select().from(docSnapshots).where(eq(docSnapshots.id, snapshotId));
  if (!snap) return 'Snapshot was deleted';
  const settings = documentsSettings();
  let extracted: Awaited<ReturnType<typeof extractIsolated>>;
  try {
    extracted = await extractIsolated(bytes, snap.contentType, snap.finalUrl, {
      limits: settings.extractLimits,
      timeoutMs: settings.extractTimeoutMs,
      maxMemoryMb: settings.extractMemoryMb,
    });
  } catch (e) {
    // Hostile or oversized input (caps, timeout, out of memory): retrying the same bytes can't help.
    const message =
      e instanceof ExtractRefused ? `Extraction refused (${e.code}): ${e.message}` : String(e);
    await db
      .update(docSnapshots)
      .set({ extractError: message.slice(0, 1000) })
      .where(eq(docSnapshots.id, snapshotId));
    await setFetchError(snap.documentId, message);
    throw new PermanentError(message);
  }
  if (!extracted) {
    await db
      .update(docSnapshots)
      .set({ extractError: `No extractor for ${snap.contentType}` })
      .where(eq(docSnapshots.id, snapshotId));
    throw new PermanentError(`No extractor for ${snap.contentType}`);
  }
  // Sections carry the document's title for search when the page itself has none.
  const [owner] = extracted.title
    ? []
    : await db
        .select({ title: documents.title })
        .from(documents)
        .where(eq(documents.id, snap.documentId));
  const docTitle = owner?.title ?? null;
  const doc = await db.transaction(async (tx) => {
    await tx.delete(docSections).where(eq(docSections.snapshotId, snapshotId));
    if (extracted.sections.length)
      await tx.insert(docSections).values(
        extracted.sections.map((s, i) => ({
          id: newId('dsc'),
          snapshotId,
          ordinal: i,
          path: s.path,
          heading: s.heading.slice(0, 500),
          level: s.level,
          start: s.start,
          end: s.end,
          page: s.page,
          text: extracted.text.slice(s.start, s.end),
          headingPath: s.trail.join(' > ').slice(0, 2000),
          docTitle: (extracted.title ?? docTitle)?.slice(0, 500) ?? null,
        })),
      );
    await tx
      .update(docSnapshots)
      .set({
        text: extracted.text,
        title: extracted.title,
        licence: extracted.licence,
        extractor: extracted.extractor,
        extractedAt: new Date(),
        extractError: null,
      })
      .where(eq(docSnapshots.id, snapshotId));
    // Latest = the newest snapshot that has text (a slow extraction never replaces a newer one).
    const [latest] = await tx
      .select({ id: docSnapshots.id })
      .from(docSnapshots)
      .where(
        and(eq(docSnapshots.documentId, snap.documentId), sql`${docSnapshots.text} is not null`),
      )
      .orderBy(desc(docSnapshots.fetchedAt), desc(docSnapshots.id))
      .limit(1);
    const [row] = await tx
      .update(documents)
      .set({
        latestSnapshotId: latest?.id ?? snapshotId,
        title: sql`coalesce(${documents.title}, ${extracted.title})`,
        fetchError: null,
        updatedAt: new Date(),
      })
      .where(eq(documents.id, snap.documentId))
      .returning();
    return row;
  });
  if (doc) documentsHost().notify(doc.spaceId, doc.id);
  // Search by meaning: embed the new sections now, a batch at most (best effort: the worker's
  // backlog pass catches up what fails or is left over).
  await embedDocSections(db, { snapshotId, max: 256 }).catch((e: Error) =>
    console.warn(`could not embed sections of snapshot ${snapshotId}: ${e.message}`),
  );
  return `Extracted ${extracted.sections.length} section${extracted.sections.length === 1 ? '' : 's'}, ${extracted.text.length} characters (${extracted.extractor})`;
}

/** doc_fetch: fetch an approved document and keep a snapshot when its bytes changed. */
export async function runDocFetch(payload: { documentId?: string }): Promise<string> {
  const documentId = payload.documentId;
  if (!documentId) throw new PermanentError('Job payload has no documentId.');
  const [doc] = await db.select().from(documents).where(eq(documents.id, documentId));
  if (!doc) return 'Document was deleted';
  if (doc.status !== 'approved') throw new PermanentError('Only approved documents are fetched.');
  const policy = policyFor(allowedHosts(await spaceSources(db, doc.spaceId), doc));
  const [latest] = await db
    .select()
    .from(docSnapshots)
    .where(eq(docSnapshots.documentId, doc.id))
    .orderBy(desc(docSnapshots.fetchedAt))
    .limit(1);
  const arxiv = arxivId(doc.url);
  const candidates = arxiv ? arxivCandidates(arxiv) : [doc.url];
  let lastError: FetchRefused | Error | null = null;
  for (const [i, url] of candidates.entries()) {
    try {
      // A latest snapshot without text gets no conditional request: its bytes are re-extracted.
      const sameUrl = latest && latest.finalUrl === url && latest.text !== null;
      const res = await guardedFetch(url, {
        ...policy,
        contentTypes: DOCUMENT_CONTENT_TYPES,
        etag: sameUrl ? latest.etag : null,
        lastModified: sameUrl ? latest.lastModified : null,
      });
      if (res.notModified) {
        await setFetchError(doc.id, null);
        return 'Not modified';
      }
      const hash = sha256(res.body);
      if (latest && latest.contentHash === hash) {
        if (latest.text === null) return reextract(doc, latest, res.body);
        await setFetchError(doc.id, null);
        return 'Unchanged';
      }
      const snapshotId = newId('dsn');
      let objectKey: string | null = null;
      if (storageAvailable()) {
        objectKey = documentsHost().storageKey(
          doc.spaceId,
          doc.id,
          snapshotId,
          EXT[res.contentType] ?? 'bin',
        );
        await putObjectBody(objectKey, res.body, res.contentType);
      }
      await db.insert(docSnapshots).values({
        id: snapshotId,
        documentId: doc.id,
        finalUrl: res.finalUrl,
        contentType: res.contentType,
        contentHash: hash,
        etag: res.etag,
        lastModified: res.lastModified,
        objectKey,
        sizeBytes: res.body.length,
      });
      await setFetchError(doc.id, null);
      if (objectKey) {
        await documentsHost().enqueue(db, {
          kind: 'doc_extract',
          payload: { snapshotId, documentId: doc.id },
          spaceId: doc.spaceId,
          teamId: doc.teamId,
          actorId: null,
        });
        return `Fetched ${res.body.length} bytes (${res.contentType}); extraction queued`;
      }
      return `Fetched ${res.body.length} bytes; ${await saveExtraction(snapshotId, res.body)}`;
    } catch (e) {
      lastError = e as Error;
      // arXiv: no HTML version yet → try the PDF.
      const next = i < candidates.length - 1;
      if (next && e instanceof FetchRefused && e.code === 'http_404') continue;
      break;
    }
  }
  const message = lastError?.message ?? 'Fetch failed';
  await setFetchError(doc.id, message);
  if (lastError instanceof FetchRefused && permanentCodes.has(lastError.code))
    throw new PermanentError(message);
  throw lastError ?? new Error(message);
}

/** Unchanged bytes whose earlier extraction failed: extract them again. */
async function reextract(
  doc: { id: string; spaceId: string; teamId: string },
  snap: { id: string; objectKey: string | null },
  body: Uint8Array,
): Promise<string> {
  await db.update(docSnapshots).set({ extractError: null }).where(eq(docSnapshots.id, snap.id));
  if (snap.objectKey) {
    await setFetchError(doc.id, null);
    await documentsHost().enqueue(db, {
      kind: 'doc_extract',
      payload: { snapshotId: snap.id, documentId: doc.id },
      spaceId: doc.spaceId,
      teamId: doc.teamId,
      actorId: null,
    });
    return 'Unchanged; extraction queued again';
  }
  return `Unchanged; ${await saveExtraction(snap.id, body)}`;
}

/** doc_extract: extract a stored snapshot's text and sections. */
export async function runDocExtract(payload: { snapshotId?: string }): Promise<string> {
  const snapshotId = payload.snapshotId;
  if (!snapshotId) throw new PermanentError('Job payload has no snapshotId.');
  const [snap] = await db.select().from(docSnapshots).where(eq(docSnapshots.id, snapshotId));
  if (!snap) return 'Snapshot was deleted';
  if (!snap.objectKey) throw new PermanentError('Snapshot has no stored bytes.');
  const bytes = await getObjectBytes(snap.objectKey);
  if (!bytes) throw new PermanentError('Snapshot bytes are missing from storage.');
  return saveExtraction(snapshotId, bytes);
}

/** feed_poll: turn a feed's new items into documents. */
export async function runFeedPoll(payload: { sourceId?: string }): Promise<string> {
  const sourceId = payload.sourceId;
  if (!sourceId) throw new PermanentError('Job payload has no sourceId.');
  const [source] = await db.select().from(docSources).where(eq(docSources.id, sourceId));
  if (!source) return 'Source was deleted';
  if (source.kind === 'domain') throw new PermanentError('Domain sources are not polled.');
  const host = documentsHost();
  const settings = documentsSettings();
  const sources = await spaceSources(db, source.spaceId);
  // Item URLs are judged against `domain` entries only; the feed's own host is reachable for
  // polling the feed itself (and the arXiv API only for arxiv_query sources).
  const domains = domainHosts(sources);
  const feedHost = sourceHost(source);
  const apiExempt = source.kind === 'arxiv_query';
  const policy = policyFor(
    [...domains, ...(feedHost ? [feedHost] : [])],
    apiExempt ? [ARXIV_API_HOST] : [],
  );
  const polled = { lastPolledAt: new Date(), updatedAt: new Date() };

  if (source.kind === 'changelog') {
    const url = normalizeUrl(source.value);
    const { row } = await insertDocument(db, {
      spaceId: source.spaceId,
      teamId: source.teamId,
      url,
      sourceId: source.id,
      trust: source.trust,
      status: 'approved',
      proposedBy: null,
      proposedVia: 'feed',
    });
    await db
      .update(docSources)
      .set({ ...polled, pollError: null })
      .where(eq(docSources.id, source.id));
    if (row.status === 'approved')
      await host.enqueue(db, {
        kind: 'doc_fetch',
        payload: { documentId: row.id },
        spaceId: source.spaceId,
        teamId: source.teamId,
        actorId: null,
      });
    return 'Changelog page queued for fetching';
  }

  const feedUrl = source.kind === 'arxiv_query' ? arxivQueryUrl(source.value) : source.value;
  let res: Awaited<ReturnType<typeof guardedFetch>>;
  try {
    // The arXiv API is exempt from robots.txt: export.arxiv.org's robots.txt addresses crawlers,
    // while API access is governed by arXiv's API terms — at most one request every 3 s, which
    // waitForHostSlot enforces across all spaces and workers (a source polls at most every 15
    // min, and dueFeeds hands out one arXiv source per call). Every other feed, and every
    // document fetch including arXiv papers, honours robots.txt on every hop.
    if (apiExempt) await waitForHostSlot(ARXIV_API_HOST, settings.arxivApiIntervalMs);
    res = await guardedFetch(feedUrl, {
      ...policy,
      contentTypes: FEED_CONTENT_TYPES,
      etag: source.etag,
      lastModified: source.lastModified,
    });
  } catch (e) {
    // A feed redirected to a host off the allowlist (github.blog/feed → blog.github.com/feed/):
    // name the target, so the fix (update the feed URL or add the host) is plain.
    const message =
      e instanceof FetchRefused && e.redirectedTo
        ? `feed moved to ${e.redirectedTo} (host not on the allowlist)`
        : (e as Error).message;
    await db
      .update(docSources)
      .set({ ...polled, pollError: message.slice(0, 1000) })
      .where(eq(docSources.id, source.id));
    if (e instanceof FetchRefused && permanentCodes.has(e.code)) throw new PermanentError(message);
    throw e;
  }
  if (res.notModified) {
    await db
      .update(docSources)
      .set({ ...polled, pollError: null })
      .where(eq(docSources.id, source.id));
    return 'Feed not modified';
  }
  const items = parseFeed(res.body.toString('utf8'), res.finalUrl).slice(
    0,
    settings.maxItemsPerPoll,
  );
  // Items wait for a person unless the feed itself opted in: a domain entry trusted for citing a
  // few pages must not approve every post of that site's feed.
  const autoApprove =
    source.autoApprove && (source.trust === 'primary' || source.trust === 'reputable');
  let added = 0;
  let queued = 0;
  for (const item of items) {
    let url: string;
    try {
      url = normalizeUrl(item.url);
    } catch {
      continue;
    }
    const [fresh] = await db
      .insert(feedItems)
      .values({
        id: newId('fdi'),
        sourceId: source.id,
        url,
        title: item.title,
        publishedAt: item.publishedAt,
      })
      .onConflictDoNothing({ target: [feedItems.sourceId, feedItems.url] })
      .returning();
    if (!fresh) continue;
    // An item off the allowlist's hosts is only proposed, whatever the feed's trust and opt-in.
    const onList = sources.some((s) => s.kind === 'domain' && entryMatches(url, s.value));
    const { row, created } = await insertDocument(db, {
      spaceId: source.spaceId,
      teamId: source.teamId,
      url,
      title: item.title,
      authors: item.authors,
      publishedAt: item.publishedAt,
      sourceId: source.id,
      trust: source.trust,
      status: autoApprove && onList ? 'approved' : 'proposed',
      proposedBy: null,
      proposedVia: 'feed',
    });
    await db.update(feedItems).set({ documentId: row.id }).where(eq(feedItems.id, fresh.id));
    if (created) added++;
    if (created && row.status === 'approved') {
      queued++;
      await host.enqueue(db, {
        kind: 'doc_fetch',
        payload: { documentId: row.id },
        spaceId: source.spaceId,
        teamId: source.teamId,
        actorId: null,
      });
    }
  }
  await db
    .update(docSources)
    .set({ ...polled, pollError: null, etag: res.etag, lastModified: res.lastModified })
    .where(eq(docSources.id, source.id));
  return `Feed: ${items.length} item${items.length === 1 ? '' : 's'}, ${added} new document${added === 1 ? '' : 's'}, ${queued} queued`;
}

/**
 * Feeds due for polling (never polled, or polled longer ago than their interval), oldest first.
 * The variant's scheduler queues a feed_poll for each. At most ONE `arxiv_query` source is
 * returned per call, so a scheduler tick never queues a burst of arXiv API requests (and
 * waitForHostSlot spaces whatever does queue up).
 */
export async function dueFeeds(limit = 100): Promise<SourceRow[]> {
  const due = or(
    isNull(docSources.lastPolledAt),
    lt(docSources.lastPolledAt, sql`now() - make_interval(mins => ${docSources.pollIntervalMin})`),
  );
  const [feeds, arxiv] = await Promise.all([
    db
      .select()
      .from(docSources)
      .where(and(notInArray(docSources.kind, ['domain', 'arxiv_query', 'youtube_channel']), due))
      .orderBy(sql`${docSources.lastPolledAt} asc nulls first`)
      .limit(limit),
    db
      .select()
      .from(docSources)
      .where(and(eq(docSources.kind, 'arxiv_query'), due))
      .orderBy(sql`${docSources.lastPolledAt} asc nulls first`)
      .limit(1),
  ]);
  return [...arxiv, ...feeds].slice(0, limit);
}
