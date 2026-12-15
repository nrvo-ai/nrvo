// Study's extensions on Workers (the Postgres module's ../study.ts, without the export): the
// document-citation and claim indexes, kept in step with every body write by indexWikiLinks, and
// the document checks of a save. Nothing here runs unless the variant turns the extensions on.
// Documents are reached only through the host (docAnchors), in the same space object.

import { createHash } from 'node:crypto';
import type { Db } from '@nrvo/kernel';
import { eq } from 'drizzle-orm';
import { docCitations, parseClaims } from '../contract/index.ts';
import type { KnowledgeExtensions } from '../hostTypes.ts';
import { knowledgeWorkerExtensions, knowledgeWorkerHost } from './config.ts';
import { insertBatched } from './rows.ts';
import {
  wikiClaims as claims,
  wikiDocCitations as docCites,
  wikiPages as pages,
} from './schema.ts';

const md5 = (s: string) => createHash('md5').update(s).digest('hex');

/** The skill/agent kind of a page kind, or null. */
export function skillKindOf(
  ext: KnowledgeExtensions | null,
  kind: string,
): 'skill' | 'agent' | null {
  if (!ext?.skillKinds) return null;
  if (kind === ext.skillKinds.skill) return 'skill';
  if (kind === ext.skillKinds.agent) return 'agent';
  return null;
}

/**
 * Rebuild a page's document-citation and claim rows from its current body (indexWikiLinks calls
 * it when extensions are on). Document quotes are looked up in the newest snapshot so lint can
 * re-anchor from there later. A claim keeps its changedAt while its text, status and applies-to
 * stay the same.
 */
export async function indexStudy(db: Db, pageId: string): Promise<void> {
  const ext = knowledgeWorkerExtensions();
  if (!ext) return;
  const [page] = await db
    .select({
      showId: pages.showId,
      kind: pages.kind,
      bodyMd: pages.bodyMd,
      sessionId: pages.sessionId,
    })
    .from(pages)
    .where(eq(pages.id, pageId));
  if (!page) return;
  if (ext.docCitations) {
    await db.delete(docCites).where(eq(docCites.fromPageId, pageId));
    const found = docCitations(page.bodyMd);
    if (found.length) {
      const host = knowledgeWorkerHost();
      const anchors =
        page.showId && host.docAnchors
          ? await host.docAnchors(
              { db },
              page.showId,
              found.map((c) => ({
                docId: c.docId,
                exact: c.exact,
                prefix: c.prefix,
                suffix: c.suffix,
              })),
            )
          : [];
      await insertBatched(
        db,
        docCites,
        found.map((c, i) => {
          const a = anchors[i];
          const placed = a && a.status !== 'gone' && a.status !== 'unknown_document';
          return {
            fromPageId: pageId,
            ord: i + 1,
            docId: c.docId,
            selector: {
              exact: c.exact,
              ...(c.prefix ? { prefix: c.prefix } : {}),
              ...(c.suffix ? { suffix: c.suffix } : {}),
            },
            label: c.label,
            snapshotId: placed ? a.snapshotId : null,
            sectionPath: placed ? a.sectionPath : null,
          };
        }),
      );
    }
  }
  const old = await db
    .select({ anchor: claims.anchor, hash: claims.hash, changedAt: claims.changedAt })
    .from(claims)
    .where(eq(claims.pageId, pageId));
  await db.delete(claims).where(eq(claims.pageId, pageId));
  if (!ext.claimKinds?.includes(page.kind)) return;
  const before = new Map(old.map((c) => [c.anchor, c]));
  const seen = new Set<string>();
  const rows = parseClaims(page.bodyMd, page.sessionId)
    .filter((c) => !seen.has(c.anchor) && seen.add(c.anchor))
    .map((c) => {
      const hash = md5(
        [c.text, c.status, c.applies, c.checked, c.tags.join(','), c.docIds.join(',')].join('␟'),
      );
      const prev = before.get(c.anchor);
      return {
        pageId,
        anchor: c.anchor,
        ord: c.ord,
        text: c.text,
        hash,
        status: c.status,
        applies: c.applies,
        checked: c.checked,
        tags: c.tags,
        docIds: c.docIds,
        sourceCites: c.sourceCites,
        changedAt: prev && prev.hash === hash ? prev.changedAt : new Date(),
      };
    });
  await insertBatched(db, claims, rows);
}

/**
 * The document citations of a body that wiki.lint would flag, for wiki.upsert / wiki.patch
 * `strictCitations`: a quote passes only when found word for word (same or moved) in an approved
 * document of the space. `team_page`: document citations work only on space pages. Empty when
 * the extension is off.
 */
export async function docCitationProblems(
  db: Db,
  spaceId: string | null,
  bodyMd: string,
): Promise<{ docId: string; label: string; status: string }[]> {
  if (!knowledgeWorkerExtensions()?.docCitations) return [];
  const found = docCitations(bodyMd);
  if (!found.length) return [];
  const host = knowledgeWorkerHost();
  if (!spaceId || !host.docAnchors)
    return found.map((c) => ({ docId: c.docId, label: c.label, status: 'team_page' }));
  const anchors = await host.docAnchors(
    { db },
    spaceId,
    found.map((c) => ({ docId: c.docId, exact: c.exact, prefix: c.prefix, suffix: c.suffix })),
  );
  return found.flatMap((c, i) => {
    const status = anchors[i]?.status ?? 'unknown_document';
    return status === 'same' || status === 'moved'
      ? []
      : [{ docId: c.docId, label: c.label, status }];
  });
}
