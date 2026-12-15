// What changed in the sources a page cites after the page was last saved (the Postgres module's
// ../sourceChanges.ts): with Study's document citations, documents withdrawn since, or whose text
// changed since. Computed when read, never stored; the page drops out once it is saved again.
// Transcript changes (a source's edits and re-transcriptions) come with sources (plan 2b).

import type { Db } from '@nrvo/kernel';
import { inArray } from 'drizzle-orm';
import type { WikiSourceChange } from '../contract/index.ts';
import { knowledgeWorkerExtensions, knowledgeWorkerHost } from './config.ts';
import { chunks } from './rows.ts';
import { wikiDocCitations as docCites } from './schema.ts';

interface PageRef {
  id: string;
  showId: string | null;
  updatedAt: Date;
}

export async function pageSourceChanges(
  db: Db,
  pageRows: PageRef[],
): Promise<Map<string, WikiSourceChange[]>> {
  const out = new Map<string, WikiSourceChange[]>();
  const host = knowledgeWorkerHost();
  if (!pageRows.length || !knowledgeWorkerExtensions()?.docCitations || !host.documentStates)
    return out;
  const byId = new Map(pageRows.map((p) => [p.id, p]));
  const cites: { pageId: string; docId: string }[] = [];
  for (const batch of chunks([...byId.keys()], 90))
    cites.push(
      ...(await db
        .select({ pageId: docCites.fromPageId, docId: docCites.docId })
        .from(docCites)
        .where(inArray(docCites.fromPageId, batch))),
    );
  const bySpace = new Map<string, Set<string>>();
  for (const c of cites) {
    const space = byId.get(c.pageId)!.showId;
    if (space) bySpace.set(space, (bySpace.get(space) ?? new Set()).add(c.docId));
  }
  const states = new Map<string, Awaited<ReturnType<NonNullable<typeof host.documentStates>>>>();
  for (const [space, ids] of bySpace)
    states.set(space, await host.documentStates({ db }, space, [...ids]));
  const counted = new Map<string, number>();
  for (const c of cites) {
    const k = `${c.pageId}\n${c.docId}`;
    counted.set(k, (counted.get(k) ?? 0) + 1);
  }
  for (const [k, n] of counted) {
    const [pageId, docId] = k.split('\n') as [string, string];
    const page = byId.get(pageId)!;
    const d = page.showId ? states.get(page.showId)?.get(docId) : undefined;
    if (!d) continue;
    // A withdrawn document is no evidence whenever it was withdrawn; changed text matters only
    // after the page's last save.
    const change: WikiSourceChange | null =
      d.status !== 'approved'
        ? {
            kind: 'document_withdrawn',
            documentId: docId,
            title: d.title ?? d.url,
            ...(d.decidedAt ? { at: d.decidedAt.toISOString() } : {}),
            citations: n,
          }
        : d.changedAt && d.changedAt > page.updatedAt
          ? {
              kind: 'document_changed',
              documentId: docId,
              title: d.title ?? d.url,
              at: d.changedAt.toISOString(),
              citations: n,
            }
          : null;
    if (change) out.set(pageId, [...(out.get(pageId) ?? []), change]);
  }
  return out;
}
