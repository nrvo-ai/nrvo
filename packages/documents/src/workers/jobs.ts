// The module's internal ops on Workers: what the fetch and feed Workflows record in the space's
// object between their steps (services/fetch does the fetching and extraction). Each runs as the
// system in one transaction of the space's object. Job rows are the host's (updateJob, startJob);
// job writes are not change-logged (fetch results are source data, as on Postgres).

import { type Db, defineOp, newScopedId } from '@nrvo/kernel';
import { and, desc, eq, inArray, isNotNull, isNull, lt, or, sql } from 'drizzle-orm';
import type { FeedKind } from '../service/contract.ts';
import { documentsHost } from './config.ts';
import {
  allowedHosts,
  DOCUMENT_CONTENT_TYPES,
  domainHosts,
  insertDocument,
  POLLED_KINDS,
  saveSnapshotText,
  sourceHost,
  spaceHomeOf,
  spaceRef,
  spaceScopedId,
  spaceSources,
} from './documents.ts';
import { docSections, docSnapshots, docSources, documents, feedItems } from './schema.ts';
import { arxivCandidates, arxivId, entryMatches, normalizeUrl } from './urls.ts';

const host = documentsHost;
/** Rows per insert of doc_sections: SQLite on Durable Objects binds at most 100 parameters. */
const SECTION_BATCH = 8;

/** A fetch that leaves nothing to extract, with the job's last progress (or error) line. */
const nothing = (summary: string) =>
  ({
    extractJobId: null,
    snapshotId: null,
    objectKey: null,
    contentType: null,
    finalUrl: null,
    summary,
  }) as const;

defineOp({
  name: 'documents.jobFetched',
  description:
    'Internal (fetch Workflow): record a document fetch. A document no longer approved gets nothing (the job ends "no longer approved"); unchanged bytes add no snapshot; new bytes add a snapshot and start its extraction (a doc_extract job, running).',
  kind: 'write',
  surfaces: ['internal'],
  home: ({ documentId }) => spaceHomeOf(documentId),
  async run(ctx, input) {
    const [doc] = await ctx.db.select().from(documents).where(eq(documents.id, input.documentId));
    if (doc?.status !== 'approved') {
      await host().updateJob(ctx, input.jobId, {
        status: 'done',
        progress: doc ? 'no longer approved' : 'Document was deleted',
      });
      return nothing(doc ? 'no longer approved' : 'Document was deleted');
    }
    const fetched = { fetchError: null, lastFetchedAt: new Date(), updatedAt: new Date() };
    const [latest] = await ctx.db
      .select()
      .from(docSnapshots)
      .where(eq(docSnapshots.documentId, doc.id))
      .orderBy(desc(docSnapshots.fetchedAt), desc(docSnapshots.id))
      .limit(1);
    const done = async (progress: string) => {
      await ctx.db.update(documents).set(fetched).where(eq(documents.id, doc.id));
      await host().updateJob(ctx, input.jobId, { status: 'done', progress });
      host().publish(ctx, doc.spaceId, { entity: 'document', id: doc.id });
    };
    const extract = async (snap: {
      id: string;
      objectKey: string | null;
      contentType: string;
      finalUrl: string;
    }) => {
      const extractJobId = await host().startJob(
        ctx,
        { kind: 'doc_extract', spaceId: doc.spaceId, documentId: doc.id },
        { running: true, id: input.extractJobId },
      );
      return {
        extractJobId,
        snapshotId: snap.id,
        objectKey: snap.objectKey,
        contentType: snap.contentType,
        finalUrl: snap.finalUrl,
        summary: 'extraction started',
      };
    };
    // This step ran before (its result was lost): answer as it did then.
    const [had] = await ctx.db
      .select()
      .from(docSnapshots)
      .where(eq(docSnapshots.id, input.snapshotId));
    if (had) return extract(had);
    const meta = input.meta;
    if (!meta) {
      await done('Not modified');
      return nothing('Not modified');
    }
    if (latest && latest.contentHash === meta.sha256) {
      // Unchanged bytes whose earlier extraction failed: extract them again.
      if (latest.chars === null && latest.objectKey) {
        await ctx.db
          .update(docSnapshots)
          .set({ extractError: null })
          .where(eq(docSnapshots.id, latest.id));
        const next = await extract(latest);
        await done('Unchanged; extraction queued again');
        return next;
      }
      await done('Unchanged');
      return nothing('Unchanged');
    }
    if (!input.objectKey) {
      // Changed bytes always reach R2 first: without them there is nothing to extract.
      await host().updateJob(ctx, input.jobId, {
        status: 'failed',
        error: 'Fetched bytes were not stored.',
      });
      return nothing('failed: Fetched bytes were not stored.');
    }
    const [snap] = await ctx.db
      .insert(docSnapshots)
      .values({
        id: input.snapshotId,
        documentId: doc.id,
        finalUrl: meta.finalUrl,
        contentType: meta.contentType,
        contentHash: meta.sha256,
        etag: meta.etag,
        lastModified: meta.lastModified,
        objectKey: input.objectKey,
        sizeBytes: meta.sizeBytes,
        // Snapshots order by fetchedAt: never at or before the latest one, even within a ms.
        fetchedAt: new Date(Math.max(Date.now(), (latest?.fetchedAt.getTime() ?? 0) + 1)),
      })
      .returning();
    const next = await extract(snap!);
    await done(`Fetched ${meta.sizeBytes} bytes (${meta.contentType}); extraction queued`);
    return next;
  },
});

defineOp({
  name: 'documents.jobExtracted',
  description:
    "Internal (fetch Workflow): store a snapshot's extracted text and sections; the newest snapshot with text becomes the document's latest.",
  kind: 'write',
  surfaces: ['internal'],
  home: ({ snapshotId }) => spaceHomeOf(snapshotId),
  async run(ctx, input) {
    const { result } = input;
    const [snap] = await ctx.db
      .select()
      .from(docSnapshots)
      .where(eq(docSnapshots.id, input.snapshotId));
    const [owner] = snap
      ? await ctx.db.select().from(documents).where(eq(documents.id, snap.documentId))
      : [];
    if (!snap || !owner) {
      await host().updateJob(ctx, input.jobId, {
        status: 'done',
        progress: 'Snapshot was deleted',
      });
      return { sections: 0, chars: 0 };
    }
    // Sections carry the document's title for search when the page itself has none.
    const docTitle = (result.title ?? owner.title)?.slice(0, 500) ?? null;
    await ctx.db.delete(docSections).where(eq(docSections.snapshotId, snap.id));
    const rows = result.sections.map((s, i) => ({
      id: newScopedId('dsc', spaceRef(owner.spaceId)),
      snapshotId: snap.id,
      ordinal: i,
      path: s.path,
      heading: s.heading.slice(0, 500),
      level: s.level,
      start: s.start,
      end: s.end,
      page: s.page,
      text: result.text.slice(s.start, s.end),
      headingPath: s.trail.join(' > ').slice(0, 2000),
      docTitle,
    }));
    for (let i = 0; i < rows.length; i += SECTION_BATCH)
      await ctx.db.insert(docSections).values(rows.slice(i, i + SECTION_BATCH));
    await saveSnapshotText(ctx.db, snap.id, result.text);
    await ctx.db
      .update(docSnapshots)
      .set({
        chars: result.text.length,
        title: result.title,
        licence: result.licence,
        extractor: result.extractor,
        extractedAt: new Date(),
        extractError: null,
      })
      .where(eq(docSnapshots.id, snap.id));
    // Latest = the newest snapshot that has text (a slow extraction never replaces a newer one).
    const [latest] = await ctx.db
      .select({ id: docSnapshots.id })
      .from(docSnapshots)
      .where(and(eq(docSnapshots.documentId, owner.id), isNotNull(docSnapshots.chars)))
      .orderBy(desc(docSnapshots.fetchedAt), desc(docSnapshots.id))
      .limit(1);
    await ctx.db
      .update(documents)
      .set({
        latestSnapshotId: latest?.id ?? snap.id,
        title: owner.title ?? result.title,
        fetchError: null,
        updatedAt: new Date(),
      })
      .where(eq(documents.id, owner.id));
    const n = rows.length;
    await host().updateJob(ctx, input.jobId, {
      status: 'done',
      progress: `Extracted ${n} section${n === 1 ? '' : 's'}, ${result.text.length} characters (${result.extractor})`,
    });
    host().publish(ctx, owner.spaceId, { entity: 'document', id: owner.id });
    return { sections: n, chars: result.text.length };
  },
});

defineOp({
  name: 'documents.jobPlan',
  description:
    'Internal (fetch Workflow): mark a doc_fetch job running and say what to fetch: the URL (arXiv: HTML, then PDF), the hosts its fetch may reach and the validators of the latest snapshot. Null when the document is gone or no longer approved (the job ends done).',
  kind: 'write',
  surfaces: ['internal'],
  home: ({ documentId }) => spaceHomeOf(documentId),
  async run(ctx, input) {
    const [doc] = await ctx.db.select().from(documents).where(eq(documents.id, input.documentId));
    if (doc?.status !== 'approved') {
      await host().updateJob(ctx, input.jobId, {
        status: 'done',
        progress: doc ? 'no longer approved' : 'Document was deleted',
      });
      return null;
    }
    await host().updateJob(ctx, input.jobId, { status: 'running', progress: 'Fetching' });
    const [latest] = await ctx.db
      .select()
      .from(docSnapshots)
      .where(eq(docSnapshots.documentId, doc.id))
      .orderBy(desc(docSnapshots.fetchedAt), desc(docSnapshots.id))
      .limit(1);
    const arxiv = arxivId(doc.url);
    // A latest snapshot without text gets no conditional request: its bytes are re-extracted.
    const withText = latest && latest.chars !== null;
    return {
      request: {
        url: doc.url,
        candidates: arxiv ? arxivCandidates(arxiv) : [doc.url],
        allowHosts: allowedHosts(await spaceSources(ctx.db, doc.spaceId), doc),
        accept: [...DOCUMENT_CONTENT_TYPES],
        etag: withText ? latest.etag : null,
        lastModified: withText ? latest.lastModified : null,
        conditionalUrl: withText ? latest.finalUrl : null,
      },
      latestHash: latest?.contentHash ?? null,
      snapshotId: spaceScopedId('dsn', doc.spaceId),
      extractJobId: spaceScopedId('job', doc.spaceId),
    };
  },
});

defineOp({
  name: 'documents.jobFailed',
  description:
    "Internal (Workflows): a job failed for good. The job ends failed with the message; a document gets it as fetchError, an extraction's snapshot as extractError, a feed as pollError.",
  kind: 'write',
  surfaces: ['internal'],
  home: ({ jobId }) => spaceHomeOf(jobId),
  async run(ctx, input) {
    const message = input.message.slice(0, 1000);
    await host().updateJob(ctx, input.jobId, { status: 'failed', error: message });
    const now = new Date();
    if (input.snapshotId)
      await ctx.db
        .update(docSnapshots)
        .set({ extractError: message })
        .where(eq(docSnapshots.id, input.snapshotId));
    if (input.documentId) {
      const [doc] = await ctx.db
        .update(documents)
        .set({ fetchError: message, lastFetchedAt: now, updatedAt: now })
        .where(eq(documents.id, input.documentId))
        .returning();
      if (doc) host().publish(ctx, doc.spaceId, { entity: 'document', id: doc.id });
    }
    if (input.sourceId) {
      const [source] = await ctx.db
        .update(docSources)
        .set({ pollError: message, lastPolledAt: now, updatedAt: now })
        .where(eq(docSources.id, input.sourceId))
        .returning();
      if (source) host().publish(ctx, source.spaceId, { entity: 'doc_source', id: source.id });
    }
    return { failed: true };
  },
});

/** Items read from one poll at most (Postgres's maxItemsPerPoll). */
const MAX_ITEMS_PER_POLL = 50;

defineOp({
  name: 'sources.jobPlan',
  description:
    'Internal (feed Workflow): mark a feed_poll job running and say what to poll: the feed, the hosts its poll may reach and its validators. Null when the source is gone (the job ends done) or is not a feed (the job fails).',
  kind: 'write',
  surfaces: ['internal'],
  home: ({ sourceId }) => spaceHomeOf(sourceId),
  async run(ctx, input) {
    const [source] = await ctx.db
      .select()
      .from(docSources)
      .where(eq(docSources.id, input.sourceId));
    if (!source) {
      await host().updateJob(ctx, input.jobId, { status: 'done', progress: 'Source was deleted' });
      return null;
    }
    if (!POLLED_KINDS.includes(source.kind)) {
      await host().updateJob(ctx, input.jobId, {
        status: 'failed',
        error: `${source.kind} sources are not polled.`,
      });
      return null;
    }
    await host().updateJob(ctx, input.jobId, { status: 'running', progress: 'Polling' });
    // Item URLs are judged against `domain` entries only; the feed's own host is reachable for
    // polling the feed itself (the service adds the arXiv API for arxiv_query sources).
    const feedHost = sourceHost(source);
    const sources = await spaceSources(ctx.db, source.spaceId);
    return {
      url: source.value,
      kind: source.kind as FeedKind,
      allowHosts: [...new Set([...domainHosts(sources), ...(feedHost ? [feedHost] : [])])],
      etag: source.etag,
      lastModified: source.lastModified,
      maxItems: MAX_ITEMS_PER_POLL,
    };
  },
});

defineOp({
  name: 'sources.jobPolled',
  description:
    "Internal (feed Workflow): record a feed poll. New items become documents (proposed, or approved and fetched when the feed has autoApprove, is primary or reputable and a domain entry covers the item); a changelog's page is approved and fetched again.",
  kind: 'write',
  surfaces: ['internal'],
  home: ({ sourceId }) => spaceHomeOf(sourceId),
  async run(ctx, input) {
    const [source] = await ctx.db
      .select()
      .from(docSources)
      .where(eq(docSources.id, input.sourceId));
    if (!source) {
      await host().updateJob(ctx, input.jobId, { status: 'done', progress: 'Source was deleted' });
      return { summary: 'Source was deleted' };
    }
    const now = new Date();
    const polled = { lastPolledAt: now, updatedAt: now, pollError: null };
    const finish = async (summary: string, set: Partial<typeof docSources.$inferInsert> = {}) => {
      await ctx.db
        .update(docSources)
        .set({ ...polled, ...set })
        .where(eq(docSources.id, source.id));
      await host().updateJob(ctx, input.jobId, { status: 'done', progress: summary });
      host().publish(ctx, source.spaceId, { entity: 'doc_source', id: source.id });
      return { summary };
    };
    const fetchIt = (documentId: string) =>
      host().startJob(ctx, { kind: 'doc_fetch', spaceId: source.spaceId, documentId });

    if (source.kind === 'changelog') {
      const { row } = await insertDocument(ctx.db, {
        spaceId: source.spaceId,
        teamId: source.teamId,
        url: normalizeUrl(source.value),
        sourceId: source.id,
        trust: source.trust,
        status: 'approved',
        proposedBy: null,
        proposedVia: 'feed',
      });
      if (
        row.status === 'approved' &&
        !(await host().hasActiveJob(ctx, {
          kinds: ['doc_fetch', 'doc_extract'],
          documentId: row.id,
        }))
      )
        await fetchIt(row.id);
      return finish('Changelog page queued for fetching');
    }
    const result = input.result;
    if (result.unchanged) return finish('Feed not modified');
    const items = result.items.slice(0, MAX_ITEMS_PER_POLL);
    const sources = await spaceSources(ctx.db, source.spaceId);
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
      const publishedAt = item.publishedAt ? new Date(item.publishedAt) : null;
      const [fresh] = await ctx.db
        .insert(feedItems)
        .values({
          id: spaceScopedId('fdi', source.spaceId),
          sourceId: source.id,
          url,
          title: item.title,
          publishedAt,
        })
        .onConflictDoNothing({ target: [feedItems.sourceId, feedItems.url] })
        .returning();
      if (!fresh) continue;
      // An item off the allowlist's hosts is only proposed, whatever the feed's trust and opt-in.
      const onList = sources.some((s) => s.kind === 'domain' && entryMatches(url, s.value));
      const { row, created } = await insertDocument(ctx.db, {
        spaceId: source.spaceId,
        teamId: source.teamId,
        url,
        title: item.title,
        authors: item.authors,
        publishedAt,
        sourceId: source.id,
        trust: source.trust,
        status: autoApprove && onList ? 'approved' : 'proposed',
        proposedBy: null,
        proposedVia: 'feed',
      });
      await ctx.db.update(feedItems).set({ documentId: row.id }).where(eq(feedItems.id, fresh.id));
      if (created) added++;
      if (created && row.status === 'approved') {
        queued++;
        await fetchIt(row.id);
      }
    }
    const n = items.length;
    return finish(
      `Feed: ${n} item${n === 1 ? '' : 's'}, ${added} new document${added === 1 ? '' : 's'}, ${queued} queued`,
      { etag: result.etag, lastModified: result.lastModified },
    );
  },
});

defineOp({
  name: 'sources.sweep',
  description:
    "Internal (the space's feed alarm): start a feed_poll for each of the space's feeds that is due (never polled, or polled longer ago than its interval) and has no poll queued or running. At most one arxiv_query source per sweep.",
  kind: 'write',
  surfaces: ['internal'],
  home: ({ spaceId }) => spaceRef(spaceId),
  async run(ctx, input) {
    const due = or(
      isNull(docSources.lastPolledAt),
      lt(
        docSources.lastPolledAt,
        sql`(cast(strftime('%s','now') as integer) * 1000) - ${docSources.pollIntervalMin} * 60000`,
      ),
    );
    const rows = await ctx.db
      .select()
      .from(docSources)
      .where(and(eq(docSources.spaceId, input.spaceId), due))
      .orderBy(sql`${docSources.lastPolledAt} asc nulls first`);
    let arxiv = 0;
    let started = 0;
    for (const s of rows) {
      if (!POLLED_KINDS.includes(s.kind)) continue;
      if (s.kind === 'arxiv_query' && arxiv++ > 0) continue;
      if (await host().hasActiveJob(ctx, { kinds: ['feed_poll'], sourceId: s.id })) continue;
      await host().startJob(ctx, { kind: 'feed_poll', spaceId: s.spaceId, sourceId: s.id });
      started++;
    }
    return { started };
  },
});

/**
 * When the space's next feed poll is due (ms since the epoch; a feed never polled is due since
 * long ago), or null when the space has no polled feeds. Stable between calls: it never reads
 * the clock. The space object keeps its alarm there.
 */
export async function nextPollAt(db: Db): Promise<number | null> {
  const [row] = await db
    .select({
      at: sql<
        number | null
      >`min(coalesce(${docSources.lastPolledAt}, 0) + ${docSources.pollIntervalMin} * 60000)`,
    })
    .from(docSources)
    .where(inArray(docSources.kind, POLLED_KINDS as (typeof docSources.kind._.data)[]));
  return row?.at == null ? null : Number(row.at);
}
