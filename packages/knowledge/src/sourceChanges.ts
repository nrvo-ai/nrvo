// What changed in the sources a page cites after the page was last saved: transcript edits that
// touch its time-range citations (or a re-transcription or run switch), and — with Study's document
// citations — documents withdrawn since, or whose text changed since. Computed when read from
// the citation indexes and the host, never stored, so it is right whatever happened in between;
// the page drops out once it is saved again after the change (a later save means someone looked).

import type { Ctx } from '@nrvo/kernel-pg';
import { inArray } from 'drizzle-orm';
import { knowledgeExtensions, knowledgeHost } from './config.ts';
import type { WikiSourceChange } from './contract/index.ts';
import { wikiCitations as citations, wikiDocCitations as docCites } from './schema.ts';

/** An edit this close to a cited range (seconds) counts as touching it. */
const NEAR_SEC = 5;
/** Edited ranges listed per source and page. */
const RANGES_MAX = 5;

interface PageRef {
  id: string;
  showId: string | null;
  updatedAt: Date;
}

/**
 * The source changes of each page (absent: none). `readable` keeps transcript changes to the
 * sources the reader may see (an unreadable citation says nothing about its source).
 */
export async function pageSourceChanges(
  ctx: Ctx,
  pageRows: PageRef[],
  readable: (sourceIds: string[]) => Promise<Set<string>>,
): Promise<Map<string, WikiSourceChange[]>> {
  const out = new Map<string, WikiSourceChange[]>();
  if (!pageRows.length) return out;
  const host = knowledgeHost();
  const byId = new Map(pageRows.map((p) => [p.id, p]));
  const add = (pageId: string, c: WikiSourceChange) => {
    const list = out.get(pageId) ?? [];
    list.push(c);
    out.set(pageId, list);
  };

  if (host.transcriptChanges) {
    const cites = await ctx.db
      .select({
        pageId: citations.fromPageId,
        sourceId: citations.sessionId,
        startSec: citations.startSec,
        endSec: citations.endSec,
      })
      .from(citations)
      .where(inArray(citations.fromPageId, [...byId.keys()]));
    const ok = await readable([...new Set(cites.map((c) => c.sourceId))]);
    const mine = cites.filter((c) => ok.has(c.sourceId));
    if (mine.length) {
      const since = new Date(Math.min(...mine.map((c) => byId.get(c.pageId)!.updatedAt.getTime())));
      const changes = await host.transcriptChanges(
        ctx.db,
        [...new Set(mine.map((c) => c.sourceId))],
        since,
      );
      // Per page and source: the citations a later change touches, and the edited ranges.
      const hits = new Map<
        string,
        {
          pageId: string;
          sourceId: string;
          cites: Set<number>;
          ranges: { startSec: number; endSec: number }[];
          whole: boolean;
          at: Date;
        }
      >();
      mine.forEach((c, i) => {
        const after = byId.get(c.pageId)!.updatedAt;
        const end = c.endSec ?? c.startSec;
        for (const ch of changes) {
          if (ch.sourceId !== c.sourceId || ch.at <= after) continue;
          const touches =
            ch.kind === 'retranscribed' ||
            (ch.startSec! <= end + NEAR_SEC && ch.endSec! >= c.startSec - NEAR_SEC);
          if (!touches) continue;
          const key = `${c.pageId}\n${c.sourceId}`;
          const h = hits.get(key) ?? {
            pageId: c.pageId,
            sourceId: c.sourceId,
            cites: new Set<number>(),
            ranges: [],
            whole: false,
            at: ch.at,
          };
          h.cites.add(i);
          if (ch.kind === 'retranscribed') h.whole = true;
          else if (
            h.ranges.length < RANGES_MAX &&
            !h.ranges.some((r) => r.startSec === ch.startSec && r.endSec === ch.endSec)
          )
            h.ranges.push({ startSec: ch.startSec!, endSec: ch.endSec! });
          if (ch.at > h.at) h.at = ch.at;
          hits.set(key, h);
        }
      });
      for (const h of hits.values())
        add(h.pageId, {
          kind: h.whole ? 'retranscribed' : 'transcript_edited',
          sourceId: h.sourceId,
          at: h.at.toISOString(),
          citations: h.cites.size,
          ...(h.whole ? {} : { ranges: h.ranges }),
        });
    }
  }

  if (knowledgeExtensions()?.docCitations && host.documentStates) {
    const cites = await ctx.db
      .select({ pageId: docCites.fromPageId, docId: docCites.docId })
      .from(docCites)
      .where(inArray(docCites.fromPageId, [...byId.keys()]));
    const bySpace = new Map<string, string[]>();
    for (const c of cites) {
      const space = byId.get(c.pageId)!.showId;
      if (space) bySpace.set(space, [...(bySpace.get(space) ?? []), c.docId]);
    }
    const states = new Map<string, Awaited<ReturnType<NonNullable<typeof host.documentStates>>>>();
    for (const [space, ids] of bySpace)
      states.set(space, await host.documentStates(ctx.db, space, [...new Set(ids)]));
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
      if (d.status !== 'approved')
        add(pageId, {
          kind: 'document_withdrawn',
          documentId: docId,
          title: d.title ?? d.url,
          ...(d.decidedAt ? { at: d.decidedAt.toISOString() } : {}),
          citations: n,
        });
      else if (d.changedAt && d.changedAt > page.updatedAt)
        add(pageId, {
          kind: 'document_changed',
          documentId: docId,
          title: d.title ?? d.url,
          at: d.changedAt.toISOString(),
          citations: n,
        });
    }
  }
  return out;
}
