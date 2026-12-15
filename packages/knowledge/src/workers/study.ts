// Study's extensions on Workers (the Postgres module's ../study.ts, without the export): the
// document-citation and claim indexes, kept in step with every body write by indexWikiLinks, and
// the document checks of a save. Nothing here runs unless the variant turns the extensions on.
// Documents are reached only through the host (docAnchors), in the same space object.

import { createHash } from 'node:crypto';
import type { Db } from '@nrvo/kernel';
import { and, asc, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import {
  claimRefs,
  claimSupport,
  comparableUrl,
  contradictedClaims,
  docCitations,
  GATES,
  type Gate,
  longQuotes,
  normTitle,
  parseClaims,
  publisherOf,
  type SkillIssue,
  type StudyLint,
  skillIssues,
  sourceDocumentUrl,
} from '../contract/index.ts';
import type { DocAnchor, KnowledgeExtensions } from '../hostTypes.ts';
import { knowledgeWorkerExtensions, knowledgeWorkerHost } from './config.ts';
import { chunks, insertBatched } from './rows.ts';
import {
  wikiApprovals as approvals,
  wikiCitations as citations,
  wikiClaims as claims,
  wikiDocCitations as docCites,
  wikiGateResults as gates,
  wikiPages as pages,
} from './schema.ts';

const live = isNull(pages.deletedAt);
type DocCiteRow = typeof docCites.$inferSelect;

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

// ── Lookups ──────────────────────────────────────────────────────────────

export interface ClaimInfo {
  pageId: string;
  anchor: string;
  status: string;
  tags: string[];
  docIds: string[];
  sourceCites: number;
  checked: string;
  changedAt: Date;
}

/** The claims of live pages, keyed `pageId#anchor`. */
async function claimsOf(db: Db, pageIds: string[]): Promise<Map<string, ClaimInfo>> {
  const rows: ClaimInfo[] = [];
  for (const batch of chunks(pageIds, 90))
    rows.push(
      ...(await db
        .select({
          pageId: claims.pageId,
          anchor: claims.anchor,
          status: claims.status,
          tags: claims.tags,
          docIds: claims.docIds,
          sourceCites: claims.sourceCites,
          checked: claims.checked,
          changedAt: claims.changedAt,
        })
        .from(claims)
        .where(inArray(claims.pageId, batch))),
    );
  return new Map(rows.map((r) => [`${r.pageId}#${r.anchor}`, r]));
}

/** The trust tier a document counts at as evidence: none when it is not approved (withdrawn). */
const evidenceTrust = (d: DocAnchor | undefined) =>
  d && d.status !== 'withdrawn' ? d.trust : null;

/**
 * Whether a claim falls below the evidence rule, given what is known of its documents (community
 * documents of one publisher count as one source), and the publisher when that is why.
 */
const claimWeakness = (
  c: { docIds: string[]; sourceCites: number },
  docs: Map<string, DocAnchor>,
): { weak: boolean; samePublisher: string | null } => {
  if (!c.docIds.length && !c.sourceCites) return { weak: false, samePublisher: null };
  const s = claimSupport(
    c.docIds.map((d) => evidenceTrust(docs.get(d))),
    c.sourceCites,
    c.docIds.map((d) => publisherOf(docs.get(d)?.url)),
  );
  return { weak: s.weak, samePublisher: s.samePublisher };
};
const claimIsWeak = (c: { docIds: string[]; sourceCites: number }, docs: Map<string, DocAnchor>) =>
  claimWeakness(c, docs).weak;

/** Trust and change time of documents, per id, from the newest snapshot (host.docAnchors). */
async function docMeta(db: Db, spaceId: string, docIds: string[]): Promise<Map<string, DocAnchor>> {
  const host = knowledgeWorkerHost();
  const ids = [...new Set(docIds)];
  if (!ids.length || !host.docAnchors) return new Map();
  // An empty quote is never found: the call only reports the document itself.
  const found = await host.docAnchors(
    { db },
    spaceId,
    ids.map((docId) => ({ docId, exact: '' })),
  );
  return new Map(ids.map((id, i) => [id, found[i]!]));
}

export interface GateState {
  gate: Gate;
  result: 'pass' | 'pass_with_notes' | 'fail' | null;
  runId: string | null;
  createdAt: Date | null;
  current: boolean;
}

/**
 * A gate result is current when it checked the page's current revision and is newer than every
 * claim the page cites (a claim edited after the run makes it stale).
 */
export function isCurrent(
  r: { revision: number; createdAt: Date },
  page: { revision: number },
  cited: ClaimInfo[],
): boolean {
  return r.revision === page.revision && cited.every((c) => c.changedAt <= r.createdAt);
}

/** The newest result of each agent-side gate of a page, with currency. */
export async function gateStates(
  db: Db,
  page: { id: string; revision: number },
  cited: ClaimInfo[],
): Promise<GateState[]> {
  const rows = await db
    .select()
    .from(gates)
    .where(eq(gates.pageId, page.id))
    .orderBy(desc(gates.createdAt));
  return GATES.map((gate) => {
    const r = rows.find((x) => x.gate === gate);
    return r
      ? {
          gate,
          result: r.result,
          runId: r.runId,
          createdAt: r.createdAt,
          current: isCurrent(r, page, cited),
        }
      : { gate, result: null, runId: null, createdAt: null, current: false };
  });
}

/** The latest approval of a page (any revision). */
async function latestApproval(db: Db, pageId: string) {
  const [a] = await db
    .select()
    .from(approvals)
    .where(eq(approvals.pageId, pageId))
    .orderBy(desc(approvals.createdAt), desc(approvals.id))
    .limit(1);
  return a ?? null;
}

// ── Skill and agent pages ───────────────────────────────────────────────

export interface SkillReport {
  issues: SkillIssue[] | { gate: string; message: string }[];
  /** The issues approving the current revision clears (approval, and claims or sources changed since). */
  clearedByApproval: { gate: string; message: string }[];
  /** The claims the page cites (resolved). */
  cited: ClaimInfo[];
  gates: GateState[];
  approvedRevision: number | null;
}

/**
 * Everything that decides whether a skill or agent page can ship: the app-side checks
 * (skillIssues), version pinning against its last approval, the agent-side gates' currency and
 * the approval itself. `byName` resolves [[link]] targets to page ids (wikiNames of the layer).
 */
export async function skillReport(
  db: Db,
  spaceId: string | null,
  page: { id: string; kind: string; bodyMd: string; revision: number },
  byName: Map<string, string>,
): Promise<SkillReport> {
  const ext = knowledgeWorkerExtensions();
  const sk = skillKindOf(ext, page.kind);
  if (!sk)
    return { issues: [], clearedByApproval: [], cited: [], gates: [], approvedRevision: null };
  const refs = claimRefs(page.bodyMd);
  const targets = [...new Set(refs.map((r) => byName.get(normTitle(r.target))).filter(Boolean))];
  const known = await claimsOf(db, targets as string[]);
  // The documents the cited claims cite (trust now, withdrawn or not, when they last changed).
  const meta = spaceId
    ? await docMeta(
        db,
        spaceId,
        refs.flatMap((r) => {
          const id = byName.get(normTitle(r.target));
          return (id && known.get(`${id}#${r.anchor}`)?.docIds) || [];
        }),
      )
    : new Map<string, DocAnchor>();
  const cited: ClaimInfo[] = [];
  const issues: { gate: string; message: string }[] = skillIssues(
    page.bodyMd,
    sk,
    (t, a) => {
      const id = byName.get(normTitle(t));
      const c = id ? known.get(`${id}#${a}`) : undefined;
      if (c) cited.push(c);
      return c ? { status: c.status, tags: c.tags, weak: claimIsWeak(c, meta) } : null;
    },
    // Notes may name a contested claim by an alias or old title of its page.
    (t) => byName.get(normTitle(t)) ?? normTitle(t),
  );
  const clearedByApproval: { gate: string; message: string }[] = [];
  const clearable = (i: { gate: string; message: string }) => {
    issues.push(i);
    clearedByApproval.push(i);
  };
  // A cited claim citing a document no longer approved: the skill rests on withdrawn evidence
  // until the claim is re-sourced (approving again does not clear it).
  for (const c of cited) {
    const gone = c.docIds.map((d) => meta.get(d)).find((d) => d?.status === 'withdrawn');
    if (gone)
      issues.push({
        gate: 'versions',
        message: `a cited claim (${c.anchor}) cites a document that is no longer approved (${gone.title ?? gone.url ?? 'withdrawn'}): replace that citation, then approve again`,
      });
  }
  const approval = await latestApproval(db, page.id);
  if (approval) {
    const changedClaim = cited.find((c) => c.changedAt > approval.createdAt);
    if (changedClaim)
      clearable({
        gate: 'versions',
        message: `a cited claim changed after revision ${approval.revision} was approved (${changedClaim.anchor}): re-check and approve again`,
      });
    const moved = [...meta.entries()].find(
      ([, d]) => d.changedAt && d.changedAt > approval.createdAt,
    );
    if (moved)
      clearable({
        gate: 'versions',
        message: `a cited source changed after revision ${approval.revision} was approved (${moved[1].title ?? moved[0]}): re-check and approve again`,
      });
  }
  const states = await gateStates(db, page, cited);
  for (const g of states) {
    if (!g.result) issues.push({ gate: g.gate, message: `${g.gate}: no result recorded yet` });
    else if (g.result === 'fail')
      issues.push({ gate: g.gate, message: `${g.gate}: failed (run ${g.runId})` });
    else if (!g.current)
      issues.push({
        gate: g.gate,
        message: `${g.gate}: stale — run it again on revision ${page.revision} (the page or a claim it cites changed)`,
      });
  }
  if (!approval) clearable({ gate: 'approval', message: 'not approved yet' });
  else if (approval.revision !== page.revision)
    clearable({
      gate: 'approval',
      message: `revision ${approval.revision} was approved; the page is now at ${page.revision}`,
    });
  return {
    issues,
    clearedByApproval,
    cited,
    gates: states,
    approvedRevision: approval?.revision ?? null,
  };
}

// ── wiki.lint's study part ─────────────────────────────────────────────

const DAY_MS = 86_400_000;

/** wiki.lint's `study` part for a layer's live pages (bodies already read by the lint). */
export async function studyLint(
  db: Db,
  spaceId: string | null,
  bodies: { id: string; title: string; kind: string; bodyMd: string; sessionId: string | null }[],
  byName: Map<string, string>,
  now = new Date(),
): Promise<StudyLint> {
  const ext = knowledgeWorkerExtensions()!;
  const out: StudyLint = {
    docCitations: [],
    claims: [],
    skills: [],
    longQuotes: [],
    untranscribedCitations: [],
    counts: {
      docCitations: 0,
      docCitationIssues: 0,
      claims: 0,
      claimIssues: 0,
      skillIssues: 0,
      longQuotes: 0,
      untranscribedCitations: 0,
    },
  };
  const ids = bodies.map((b) => b.id);
  const host = knowledgeWorkerHost();
  // Document citations: re-anchor each from where it was found onto the newest snapshot.
  const rows: DocCiteRow[] = [];
  for (const batch of chunks(ids, 90))
    rows.push(
      ...(await db
        .select()
        .from(docCites)
        .where(inArray(docCites.fromPageId, batch))
        .orderBy(asc(docCites.fromPageId), asc(docCites.ord))),
    );
  out.counts.docCitations = rows.length;
  const anchors =
    spaceId && host.docAnchors && rows.length
      ? await host.docAnchors(
          { db },
          spaceId,
          rows.map((r) => ({
            docId: r.docId,
            ...r.selector,
            snapshotId: r.snapshotId,
            sectionPath: r.sectionPath,
          })),
        )
      : [];
  const docInfo = new Map<string, DocAnchor>();
  rows.forEach((r, i) => {
    const a = anchors[i];
    if (a) docInfo.set(r.docId, a);
  });
  const byPage = new Map<string, StudyLint['docCitations'][number]['items']>();
  rows.forEach((r, i) => {
    const a = anchors[i];
    // A team page has no space, so its document citations name no document it can resolve.
    const status = !spaceId
      ? 'team_page'
      : !a
        ? 'unknown_document'
        : a.status === 'same' && r.snapshotId && a.snapshotId !== r.snapshotId
          ? 'stale_snapshot'
          : a.status;
    if (status === 'same') return;
    const list = byPage.get(r.fromPageId) ?? [];
    list.push({
      docId: r.docId,
      exact:
        r.selector.exact.length > 120 ? `${r.selector.exact.slice(0, 117)}…` : r.selector.exact,
      status,
    });
    byPage.set(r.fromPageId, list);
  });
  // Source citations of sources with no transcript to cite (a recording not approved).
  const cited: {
    fromPageId: string;
    sessionId: string;
    startSec: number;
    endSec: number | null;
    label: string;
  }[] = [];
  for (const batch of chunks(ids, 90))
    cited.push(
      ...(await db
        .select({
          fromPageId: citations.fromPageId,
          sessionId: citations.sessionId,
          startSec: citations.startSec,
          endSec: citations.endSec,
          label: citations.label,
        })
        .from(citations)
        .where(inArray(citations.fromPageId, batch))
        .orderBy(asc(citations.fromPageId), asc(citations.ord))),
    );
  const untranscribed =
    spaceId && host.untranscribedSources && cited.length
      ? await host.untranscribedSources({ db }, spaceId, [
          ...new Set(cited.map((c) => c.sessionId)),
        ])
      : new Map<string, string>();
  const untranscribedByPage = new Map<
    string,
    StudyLint['untranscribedCitations'][number]['items']
  >();
  for (const c of cited) {
    const reason = untranscribed.get(c.sessionId);
    if (!reason) continue;
    const list = untranscribedByPage.get(c.fromPageId) ?? [];
    list.push({
      sessionId: c.sessionId,
      startSec: c.startSec,
      ...(c.endSec != null ? { endSec: c.endSec } : {}),
      label: c.label,
      reason,
    });
    untranscribedByPage.set(c.fromPageId, list);
  }
  // Claims: as written (parse problems) and as indexed (sources, staleness).
  const staleMs = (ext.claimStaleDays ?? 180) * DAY_MS;
  const indexed = await claimsOf(db, ids);
  const missingDocs = [...indexed.values()].flatMap((c) => c.docIds).filter((d) => !docInfo.has(d));
  if (spaceId && missingDocs.length)
    for (const [id, a] of await docMeta(db, spaceId, missingDocs)) docInfo.set(id, a);
  // Claims some page (a source page) lists under `## Contradicts`, keyed `pageId#claim-N`: list
  // items only, and not those marked "(qualifies)" or "(partial)".
  const contradicted = new Map<string, string[]>();
  for (const b of bodies)
    for (const r of contradictedClaims(b.bodyMd)) {
      const id = byName.get(normTitle(r.target));
      if (!id) continue;
      const key = `${id}#${r.anchor}`;
      const list = contradicted.get(key) ?? [];
      if (!list.includes(b.title)) list.push(b.title);
      contradicted.set(key, list);
    }
  for (const b of bodies) {
    const head = { pageId: b.id, title: b.title, kind: b.kind };
    const items = byPage.get(b.id);
    if (items?.length) {
      out.docCitations.push({ ...head, items });
      out.counts.docCitationIssues += items.length;
    }
    const untranscribedItems = untranscribedByPage.get(b.id);
    if (untranscribedItems?.length) {
      out.untranscribedCitations.push({ ...head, items: untranscribedItems });
      out.counts.untranscribedCitations += untranscribedItems.length;
    }
    if (ext.claimKinds?.includes(b.kind)) {
      const issues: string[] = [];
      for (const c of parseClaims(b.bodyMd, b.sessionId)) {
        out.counts.claims++;
        for (const p of c.problems) issues.push(`${c.anchor}: ${p}`);
        const docs = c.docIds.map((d) => docInfo.get(d));
        const weakness = claimWeakness(c, docInfo);
        if (weakness.weak) {
          const withdrawn = docs.filter((d) => d?.status === 'withdrawn').length;
          issues.push(
            `${c.anchor}: needs a primary or reputable source, or two community ones${
              withdrawn
                ? ` (${withdrawn} cited document${withdrawn > 1 ? 's are' : ' is'} not approved: no evidence)`
                : ''
            }${
              weakness.samePublisher
                ? ` — community citations all from one publisher (${weakness.samePublisher}): count as one source`
                : ''
            }`,
          );
        }
        const against = c.status === 'consensus' ? contradicted.get(`${b.id}#${c.anchor}`) : null;
        if (against)
          issues.push(
            `${c.anchor}: status consensus, but ${against.map((t) => `[[${t}]]`).join(', ')} list${against.length > 1 ? '' : 's'} it under ## Contradicts: mark it contested (or fix the source page)`,
          );
        const checked = Date.parse(c.checked);
        if (!Number.isNaN(checked)) {
          if (now.getTime() - checked > staleMs)
            issues.push(
              `${c.anchor}: checked ${c.checked}, over ${Math.round(staleMs / DAY_MS)} days ago`,
            );
          const changed = docs.find(
            (d) => d?.changedAt && d.changedAt.getTime() > checked + DAY_MS,
          );
          if (changed)
            issues.push(
              `${c.anchor}: ${changed.title ?? 'a cited document'} changed after it was checked`,
            );
        }
      }
      if (issues.length) {
        out.claims.push({ ...head, issues });
        out.counts.claimIssues += issues.length;
      }
    }
    if (skillKindOf(ext, b.kind)) {
      const [row] = await db
        .select({ revision: pages.revision })
        .from(pages)
        .where(and(eq(pages.id, b.id), live));
      const report = await skillReport(
        db,
        spaceId,
        { id: b.id, kind: b.kind, bodyMd: b.bodyMd, revision: row?.revision ?? 1 },
        byName,
      );
      // Every skill page is listed (approval state included); counts add only its issues.
      {
        // Approving clears approval issues and claims or sources changed since the last
        // approval; everything else blocks it.
        const cleared = new Set(report.clearedByApproval);
        const blockers = report.issues.filter((i) => !cleared.has(i));
        out.skills.push({
          ...head,
          issues: report.issues,
          revision: row?.revision ?? 1,
          approvedRevision: report.approvedRevision,
          approvable: blockers.length === 0,
          blockers,
          gates: report.gates.map((g) => ({
            gate: g.gate,
            result: g.result,
            runId: g.runId,
            at: g.createdAt ? g.createdAt.toISOString() : null,
            current: g.current,
          })),
        });
        out.counts.skillIssues += report.issues.length;
      }
    } else {
      const quotes = longQuotes(b.bodyMd);
      if (quotes.length) {
        out.longQuotes.push({ ...head, excerpts: quotes });
        out.counts.longQuotes += quotes.length;
      }
    }
  }
  if (ext.sourceKind && spaceId) {
    out.docsWithoutSourcePage = docsWithoutSourcePage(ext.sourceKind, bodies, rows, docInfo);
    out.counts.docsWithoutSourcePage = out.docsWithoutSourcePage.length;
  }
  return out;
}

/**
 * Approved documents with text that some page cites (@doc) and no source page of the space
 * describes. A source
 * page describes the document its `**Document:** [title](url)` line links (matched by URL,
 * scheme, www. and trailing slash ignored); one whose line matches no cited document's URL (or
 * that has none) describes the documents it cites itself.
 */
function docsWithoutSourcePage(
  sourceKind: string,
  bodies: { id: string; title: string; kind: string; bodyMd: string }[],
  rows: { fromPageId: string; docId: string }[],
  docInfo: Map<string, DocAnchor>,
): NonNullable<StudyLint['docsWithoutSourcePage']> {
  const byUrl = new Map<string, string[]>();
  for (const [id, d] of docInfo)
    if (d.url) {
      const key = comparableUrl(d.url);
      byUrl.set(key, [...(byUrl.get(key) ?? []), id]);
    }
  const described = new Set<string>();
  for (const b of bodies) {
    if (b.kind !== sourceKind) continue;
    const url = sourceDocumentUrl(b.bodyMd);
    const named = url ? (byUrl.get(comparableUrl(url)) ?? []) : [];
    if (named.length) for (const d of named) described.add(d);
    else for (const r of rows) if (r.fromPageId === b.id) described.add(r.docId);
  }
  const titles = new Map(bodies.map((b) => [b.id, b.title]));
  const citedBy = new Map<string, string[]>();
  for (const r of rows) {
    const d = docInfo.get(r.docId);
    // Only documents a reader can read into a source page: approved, with text. (`gone` is a
    // quote's state, not the document's, so it does not exclude one.)
    if (
      described.has(r.docId) ||
      !d ||
      d.status === 'withdrawn' ||
      d.status === 'unknown_document' ||
      d.status === 'no_text'
    )
      continue;
    const list = citedBy.get(r.docId) ?? [];
    const title = titles.get(r.fromPageId);
    if (title && !list.includes(title)) list.push(title);
    citedBy.set(r.docId, list);
  }
  return [...citedBy]
    .map(([documentId, pages]) => {
      const d = docInfo.get(documentId)!;
      return { documentId, title: d.title ?? d.url ?? documentId, citedBy: pages };
    })
    .sort((a, b) => a.title.localeCompare(b.title));
}

// ── wiki.list citesDocument ─────────────────────────────────────────────

/** wiki.list `citesDocument` (a variant's catalog only): the document id, when the extension is on. */
export function citesDocumentInput(input: object): string | undefined {
  const v = (input as { citesDocument?: unknown }).citesDocument;
  return knowledgeWorkerExtensions()?.docCitations && typeof v === 'string' ? v : undefined;
}

/** The ids of pages citing a document. */
export async function pagesCitingDocument(db: Db, docId: string): Promise<Set<string>> {
  const rows = await db
    .selectDistinct({ id: docCites.fromPageId })
    .from(docCites)
    .where(eq(docCites.docId, docId));
  return new Set(rows.map((r) => r.id));
}

/** Per page: how often it cites a document, and the anchors of its claims citing it. */
export async function documentCitationsOf(
  db: Db,
  docId: string,
  pageIds: string[],
): Promise<Map<string, { docCitationCount: number; docClaims: string[] }>> {
  const out = new Map<string, { docCitationCount: number; docClaims: string[] }>();
  for (const id of pageIds) out.set(id, { docCitationCount: 0, docClaims: [] });
  for (const batch of chunks(pageIds, 90)) {
    for (const c of await db
      .select({ id: docCites.fromPageId, n: sql<number>`count(*)` })
      .from(docCites)
      .where(and(eq(docCites.docId, docId), inArray(docCites.fromPageId, batch)))
      .groupBy(docCites.fromPageId))
      out.get(c.id)!.docCitationCount = c.n;
    for (const c of await db
      .select({ pageId: claims.pageId, anchor: claims.anchor })
      .from(claims)
      .where(
        and(
          inArray(claims.pageId, batch),
          sql`exists (select 1 from json_each(${claims.docIds}) where value = ${docId})`,
        ),
      )
      .orderBy(asc(claims.pageId), asc(claims.ord)))
      out.get(c.pageId)!.docClaims.push(c.anchor);
  }
  return out;
}
