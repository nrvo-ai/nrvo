// The module's internal ops on Workers: what the fetch and feed Workflows record in the space's
// object between their steps (services/fetch does the fetching and extraction). Each runs as the
// system in one transaction of the space's object. Job rows are the host's (updateJob, startJob);
// job writes are not change-logged (fetch results are source data, as on Postgres).

import { defineOp, newScopedId } from '@nrvo/kernel';
import { and, desc, eq, isNotNull } from 'drizzle-orm';
import { documentsHost } from './config.ts';
import { saveSnapshotText, spaceHomeOf, spaceRef } from './documents.ts';
import { docSections, docSnapshots, documents } from './schema.ts';

const host = documentsHost;
/** Rows per insert of doc_sections: SQLite on Durable Objects binds at most 100 parameters. */
const SECTION_BATCH = 8;

const NOTHING = {
  extractJobId: null,
  snapshotId: null,
  objectKey: null,
  contentType: null,
  finalUrl: null,
} as const;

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
      return NOTHING;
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
        { running: true },
      );
      return {
        extractJobId,
        snapshotId: snap.id,
        objectKey: snap.objectKey,
        contentType: snap.contentType,
        finalUrl: snap.finalUrl,
      };
    };
    const meta = input.meta;
    if (!meta) {
      await done('Not modified');
      return NOTHING;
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
      return NOTHING;
    }
    if (!input.objectKey) {
      // Changed bytes always reach R2 first: without them there is nothing to extract.
      await host().updateJob(ctx, input.jobId, {
        status: 'failed',
        error: 'Fetched bytes were not stored.',
      });
      return NOTHING;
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
