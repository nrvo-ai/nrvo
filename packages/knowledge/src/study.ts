// Study extensions on the server side: the document-citation and claim indexes (kept in step
// with every body write by indexWikiLinks), wiki.lint's `study` part, gate currency, and the
// plugin tree knowledge.export ships. Nothing here runs unless the variant turns the extensions
// on (configureKnowledge `extensions`), so AutoLogger never reaches it.

import { createHash } from 'node:crypto';
import type { DbOrTx } from '@nrvo/kernel-pg';
import { and, asc, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { type KnowledgeExtensions, knowledgeExtensions, knowledgeHost } from './config.ts';
import {
  claimRefs,
  claimSupport,
  comparableUrl,
  contradictedClaims,
  docCitations,
  frontmatter,
  GATES,
  type Gate,
  isExportLicense,
  longQuotes,
  normTitle,
  parseClaims,
  parseHeading,
  publisherOf,
  quoteTooLong,
  type SkillIssue,
  type StudyLint,
  sectionLines,
  skillIssues,
  sourceDocumentUrl,
  WIKI_LINK,
  wikiCitationSpans,
  withoutFragment,
} from './contract/index.ts';
import type { DocAnchor, SpaceInfo } from './host.ts';
import { licenseText } from './licenses.ts';
import {
  wikiApprovals as approvals,
  wikiCitations as citations,
  wikiClaims as claims,
  wikiDocCitations as docCites,
  wikiGateResults as gates,
  wikiPages as pages,
} from './schema.ts';

const live = isNull(pages.deletedAt);
const md5 = (s: string) => createHash('md5').update(s).digest('hex');

/** The normalized target a [[link]] resolves by: with extensions on, `Page#claim-3` → `page`. */
export function linkNorm(target: string): string {
  return normTitle(knowledgeExtensions() ? withoutFragment(target) : target);
}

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

// ── Indexes ──────────────────────────────────────────────────────────────

/**
 * Rebuild a page's document-citation and claim rows from its current body (indexWikiLinks calls
 * it when extensions are on). Document quotes are looked up in the newest snapshot so lint can
 * re-anchor from there later. A claim keeps its changedAt while its text, status and applies-to
 * stay the same.
 */
export async function indexStudy(db: DbOrTx, pageId: string): Promise<void> {
  const ext = knowledgeExtensions();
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
      const host = knowledgeHost();
      const anchors =
        page.showId && host.docAnchors
          ? await host.docAnchors(
              db,
              page.showId,
              found.map((c) => ({
                docId: c.docId,
                exact: c.exact,
                prefix: c.prefix,
                suffix: c.suffix,
              })),
            )
          : [];
      await db.insert(docCites).values(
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
  const parsed = parseClaims(page.bodyMd, page.sessionId);
  const seen = new Set<string>();
  const rows = parsed
    .filter((c) => !seen.has(c.anchor) && seen.add(c.anchor))
    .map((c) => {
      const hash = md5(
        [c.text, c.status, c.applies, c.checked, c.tags.join(','), c.docIds.join(',')].join(
          '\u241f',
        ),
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
        ...(prev && prev.hash === hash ? { changedAt: prev.changedAt } : {}),
      };
    });
  if (rows.length) await db.insert(claims).values(rows);
}

/**
 * The document citations of a body that wiki.lint would flag, for wiki.upsert / wiki.patch
 * `strictCitations`: a quote passes only when found word for word (same or moved) in an approved
 * document of the space. `team_page`: document citations work only on space pages. Empty when
 * the extension is off.
 */
export async function docCitationProblems(
  db: DbOrTx,
  spaceId: string | null,
  bodyMd: string,
): Promise<{ docId: string; label: string; status: string }[]> {
  if (!knowledgeExtensions()?.docCitations) return [];
  const found = docCitations(bodyMd);
  if (!found.length) return [];
  const host = knowledgeHost();
  if (!spaceId || !host.docAnchors)
    return found.map((c) => ({ docId: c.docId, label: c.label, status: 'team_page' }));
  const anchors = await host.docAnchors(
    db,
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
async function claimsOf(db: DbOrTx, pageIds: string[]): Promise<Map<string, ClaimInfo>> {
  if (!pageIds.length) return new Map();
  const rows = await db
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
    .where(inArray(claims.pageId, pageIds));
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
async function docMeta(
  db: DbOrTx,
  spaceId: string,
  docIds: string[],
): Promise<Map<string, DocAnchor>> {
  const host = knowledgeHost();
  const ids = [...new Set(docIds)];
  if (!ids.length || !host.docAnchors) return new Map();
  // An empty quote is never found: the call only reports the document itself.
  const found = await host.docAnchors(
    db,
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
  db: DbOrTx,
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
async function latestApproval(db: DbOrTx, pageId: string) {
  const [a] = await db
    .select()
    .from(approvals)
    .where(eq(approvals.pageId, pageId))
    .orderBy(desc(approvals.createdAt), desc(approvals.id))
    .limit(1);
  return a ?? null;
}

// ── wiki.list citesDocument ─────────────────────────────────────────────

/** wiki.list's citesDocument (only a variant's catalog has it; ignored unless document citations are on). */
export function citesDocumentInput(input: object): string | undefined {
  const v = (input as { citesDocument?: unknown }).citesDocument;
  return knowledgeExtensions()?.docCitations && typeof v === 'string' ? v : undefined;
}

/** The ids of pages citing a document (a subquery for wiki.list; wiki_doc_citations_doc index). */
export const pagesCitingDocument = (db: DbOrTx, docId: string) =>
  db.selectDistinct({ id: docCites.fromPageId }).from(docCites).where(eq(docCites.docId, docId));

/** Per page: how often it cites a document, and the anchors of its claims citing it. */
export async function documentCitationsOf(
  db: DbOrTx,
  docId: string,
  pageIds: string[],
): Promise<Map<string, { docCitationCount: number; docClaims: string[] }>> {
  const out = new Map<string, { docCitationCount: number; docClaims: string[] }>();
  if (!pageIds.length) return out;
  for (const id of pageIds) out.set(id, { docCitationCount: 0, docClaims: [] });
  const counts = await db
    .select({ id: docCites.fromPageId, n: sql<number>`count(*)::int` })
    .from(docCites)
    .where(and(eq(docCites.docId, docId), inArray(docCites.fromPageId, pageIds)))
    .groupBy(docCites.fromPageId);
  for (const c of counts) out.get(c.id)!.docCitationCount = c.n;
  const cl = await db
    .select({ pageId: claims.pageId, anchor: claims.anchor })
    .from(claims)
    .where(
      and(
        inArray(claims.pageId, pageIds),
        sql`${claims.docIds} @> ${JSON.stringify([docId])}::jsonb`,
      ),
    )
    .orderBy(asc(claims.pageId), asc(claims.ord));
  for (const c of cl) out.get(c.pageId)!.docClaims.push(c.anchor);
  return out;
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
  db: DbOrTx,
  spaceId: string | null,
  page: { id: string; kind: string; bodyMd: string; revision: number },
  byName: Map<string, string>,
): Promise<SkillReport> {
  const ext = knowledgeExtensions();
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

/** What wiki.lint's description adds when extensions are on ('' otherwise: AutoLogger). */
export function studyLintNote(): string {
  if (!knowledgeExtensions()) return '';
  return ' study (this wiki\'s research extensions): docCitations — document citations ([label](@doc:<docId>#"exact quote"), optionally before="…" after="…") whose quote moved (another section), changed (only a fuzzy match: the wording changed — re-read it), is gone, sits on an older snapshot (stale_snapshot: save the page again), names an unknown document / one with no text yet, names a document that is not approved (withdrawn: a person withdrew it, or it was never approved — no evidence; cite another source), or is on a team page (team_page: document citations work only on the pages of a space — move the passage to a space page and link it); claims — ## Claims items with problems: written as `- <claim> — status: consensus|contested|superseded; applies: <versions>; checked: YYYY-MM-DD; tags: cost, latency; [cite](@doc:…)` with an optional {#claim-N} anchor ([[Page#claim-N]] links it), each needing a primary or reputable source or two community ones (at the trust its allowlist entry has now; withdrawn documents count for nothing; community documents from one publisher — the same registrable domain, e.g. docs.strongdm.com and strongdm.com, or the same account on github.com, medium.com or huggingface.co — count as one source, and the issue says "community citations all from one publisher (…): count as one source": cite an independent source), flagged when checked long ago or a cited document changed since, when it has more than 3 citations (keep the strongest), when it is superseded without a "superseded by [[Page#claim-M]]" link, when a figure in its text (a percentage, money, "N of M", a decimal or a number of two or more digits; formatting such as 1,200 or "40 percent" tolerated) is in none of its document quotes (`number "40.3%" is in none of its quotes`: quote the passage that states it, or drop the figure; a heuristic that may still flag a figure the quote says another way, e.g. "doubled" for 2x or a sum of quoted numbers — leave those and say so; ranges such as 40-60%, dates and versions are not checked), or when it is consensus but a list item under a page\'s ## Contradicts links it (only list items count, not links in prose there; an item marked "(qualifies)" or "(partial)" narrows the claim without contradicting it, so it is not counted); skills — skill and agent pages with what stops them shipping: traceability (every exported line outside ## Evals, ## Security review, ## Versions and ## Notes — instructions, text before the first heading, other headings — must end in a [[Page#claim-N]] link to a live claim that is neither superseded nor weak, every contested claim cited must be named with its link under ## Notes, and a code block there needs one on the line right after it; no other ## sections), versions (no ## Versions; a cited claim cites a document no longer approved; or a cited claim or source changed since approval), privilege (no explicit allowed-tools / tools, comma- or space-separated; Write, Edit, unrestricted Bash, Bash(*) or a wildcard, or a frontmatter key beyond name, description, tools, model and the like — hooks, mcpServers, permissionMode… — not justified under ## Security review with a claim link), copyright (a quote over 50 words or 2 sentences), cost (a cited claim tagged cost or latency with no ## Notes about it), the agent-side gates (evals, trigger, security, validation: missing, failed, or stale — run again and record with wiki_recordGate) and approval (a person approves each revision in the web app); longQuotes — other pages\' quotes over the export limit; untranscribedCitations — citations of sources with no transcript to cite, each with a reason such as "no transcript (recording not approved)": a proposed or rejected recording is never transcribed until a person approves it, so cite another source or remove the citation; docsWithoutSourcePage — approved documents with text cited (@doc) on some page that no source page describes (a source page describes the document its **Document:** [title](url) line links, or else the documents it cites), each { documentId, title, citedBy (titles of the pages citing it) }: read each into a source page (counts.docsWithoutSourcePage). Theme pages whose ## Key claims list has fewer than 5 or more than 12 items are reported under layout.';
}

const DAY_MS = 86_400_000;

/** wiki.lint's `study` part for a layer's live pages (bodies already read by the lint). */
export async function studyLint(
  db: DbOrTx,
  spaceId: string | null,
  bodies: { id: string; title: string; kind: string; bodyMd: string; sessionId: string | null }[],
  byName: Map<string, string>,
  now = new Date(),
): Promise<StudyLint> {
  const ext = knowledgeExtensions()!;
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
  const host = knowledgeHost();
  // Document citations: re-anchor each from where it was found onto the newest snapshot.
  const rows = ids.length
    ? await db
        .select()
        .from(docCites)
        .where(inArray(docCites.fromPageId, ids))
        .orderBy(asc(docCites.fromPageId), asc(docCites.ord))
    : [];
  out.counts.docCitations = rows.length;
  const anchors =
    spaceId && host.docAnchors && rows.length
      ? await host.docAnchors(
          db,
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
  const cited = ids.length
    ? await db
        .select({
          fromPageId: citations.fromPageId,
          sessionId: citations.sessionId,
          startSec: citations.startSec,
          endSec: citations.endSec,
          label: citations.label,
        })
        .from(citations)
        .where(inArray(citations.fromPageId, ids))
        .orderBy(asc(citations.fromPageId), asc(citations.ord))
    : [];
  const untranscribed =
    spaceId && host.untranscribedSources && cited.length
      ? await host.untranscribedSources(db, spaceId, [...new Set(cited.map((c) => c.sessionId))])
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

// ── Export ───────────────────────────────────────────────────────────────

/** A skill or agent page's file name: its frontmatter `name`, else its title, as a slug. */
export function slugOf(name: string): string {
  return (
    name
      .toLowerCase()
      .normalize('NFKD')
      .replace(/[^\w\s-]/g, '')
      .trim()
      .replace(/[\s_]+/g, '-')
      .replace(/-+/g, '-')
      .slice(0, 64) || 'unnamed'
  );
}

const unquote = (s: string) => s.trim().replace(/^(["'])(.*)\1$/, '$2');

/** An export's README.md: what ships, how to install it, how it was built, its license. */
function exportReadme(r: {
  name: string;
  description: string;
  version: string;
  repo: string | null;
  license: string | null;
  listed: { skill: string[]; agent: string[] };
}): string {
  const none = (items: string[], what: string) =>
    items.length ? items : [`No ${what} in this release.`];
  const repoName = r.repo?.split('/')[1];
  return `${[
    `# ${r.name}`,
    '',
    r.description,
    '',
    '## Skills',
    '',
    ...none(r.listed.skill, 'skills'),
    '',
    '## Agents',
    '',
    ...none(r.listed.agent, 'agents'),
    '',
    '## Install',
    '',
    ...(r.repo
      ? [
          // The marketplace name is assumed to be the repository name (a marketplace.json on the
          // default branch lists the release); the release itself lives on tag v<version>.
          `In Claude Code, add the repository's marketplace and install the plugin:`,
          '',
          '```',
          `/plugin marketplace add ${r.repo}`,
          `/plugin install ${r.name}@${repoName}`,
          '```',
          '',
          `Or load this release from a clone of its tag:`,
          '',
          '```',
          `git clone --branch v${r.version} --depth 1 https://github.com/${r.repo}.git ${r.name}`,
          `claude --plugin-dir ./${r.name}`,
          '```',
        ]
      : [
          'Load the plugin from a local clone of this repository:',
          '',
          '```',
          'claude --plugin-dir <path to the clone>',
          '```',
        ]),
    '',
    '## How it was built',
    '',
    'This plugin was exported from a Study research wiki. Every instruction in a skill or agent traces to a cited claim in that wiki. Each skill and agent passed the evals, trigger, security and validation gates, and a person approved it before it shipped.',
    '',
    'SOURCES.md lists every cited claim with the documents behind it. Each skill’s EVALS.md and SECURITY.md (`docs/agents/<name>/` for an agent) hold its evals and security review.',
    '',
    '## License',
    '',
    r.license ? `${r.license}. See LICENSE.` : 'No license specified.',
  ].join('\n')}\n`;
}

/** A body with its `## <name>` section cut out (heading included), code kept intact. */
function withoutSection(bodyMd: string, name: string): string {
  const lines = bodyMd.split('\n');
  const out: string[] = [];
  let skip = false;
  let fence: string | null = null;
  for (const line of lines) {
    const f = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
    if (f) fence = fence ? (line.trimStart().startsWith(fence) ? null : fence) : f[1]!;
    const h = !fence && !f ? parseHeading(line) : null;
    if (h && h[1].length <= 2)
      skip = h[1] === '##' && h[2].trim().toLowerCase() === name.toLowerCase();
    if (!skip) out.push(line);
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n');
}

/** Wiki links made readable outside the wiki: `[[Page#claim-3|x]]` → `x (Page, claim 3)`. */
function unlink(bodyMd: string): string {
  return bodyMd.replace(new RegExp(WIKI_LINK.source, 'g'), (_m, target: string, label?: string) => {
    const t = target.trim();
    const hash = t.lastIndexOf('#claim-');
    const name = hash > 0 ? `${t.slice(0, hash).trim()}, claim ${t.slice(hash + 7)}` : t;
    return label ? `${label.trim()} (${name})` : `(${name})`;
  });
}

/**
 * Citations made plain for a shipped file: a document citation becomes its label and the
 * document's title (never the internal id), a source citation its label (bare `[@…]` forms go).
 */
function plainCitations(bodyMd: string, titles: Map<string, string>): string {
  const spans = [
    ...docCitations(bodyMd).map((c) => ({
      start: c.start,
      end: c.end,
      text: [c.label, titles.get(c.docId) ? `(${titles.get(c.docId)})` : '']
        .filter(Boolean)
        .join(' '),
    })),
    ...wikiCitationSpans(bodyMd).map((c) => ({ start: c.start, end: c.end, text: c.label })),
  ].sort((a, b) => b.start - a.start);
  let out = bodyMd;
  for (const s of spans) out = out.slice(0, s.start) + s.text + out.slice(s.end);
  return out;
}

export interface ExportTree {
  ok: boolean;
  pages: {
    pageId: string;
    title: string;
    kind: string;
    approvedRevision: number | null;
    ships: boolean;
    /** Left out on purpose (knowledge.export `exclude`). */
    excluded: boolean;
    issues: { gate: string; message: string }[];
  }[];
  files: { path: string; content: string }[];
}

/**
 * The plugin tree of a space's skill and agent pages, after every gate. A page ships when it has
 * an approval; one approved but edited since (or failing any gate) blocks the release (ok false)
 * unless the manager excludes it on purpose (`exclude`). Pages never approved are listed (ships
 * false) and do not block. Paths: .claude-plugin/plugin.json (license and author when the space
 * sets them), skills/<name>/SKILL.md (+ EVALS.md, SECURITY.md), agents/<name>.md (+
 * docs/agents/<name>/EVALS.md, SECURITY.md: Claude Code loads every .md under agents/ as an agent),
 * SOURCES.md, README.md (what ships, how to install it, how it was built) and LICENSE (the SPDX
 * license's text, only when the space sets one).
 */
export async function buildExport(
  db: DbOrTx,
  space: Omit<SpaceInfo, 'code'>,
  version: string,
  byName: Map<string, string>,
  exclude: ReadonlySet<string> = new Set(),
): Promise<ExportTree> {
  const ext = knowledgeExtensions();
  if (!ext?.skillKinds) return { ok: false, pages: [], files: [] };
  const rows = await db
    .select()
    .from(pages)
    .where(
      and(
        live,
        eq(pages.showId, space.id),
        inArray(pages.kind, [ext.skillKinds.skill, ext.skillKinds.agent] as never[]),
      ),
    )
    .orderBy(asc(pages.title));
  const report: ExportTree['pages'] = [];
  const shipping: {
    page: (typeof rows)[number];
    name: string;
    report: ExportTree['pages'][number];
  }[] = [];
  const citedAll = new Map<string, { claim: ClaimInfo; skills: Set<string> }>();
  const names = new Set<string>();
  for (const p of rows) {
    const head = { pageId: p.id, title: p.title, kind: p.kind };
    if (exclude.has(p.id)) {
      report.push({ ...head, approvedRevision: null, ships: false, excluded: true, issues: [] });
      continue;
    }
    const r = await skillReport(db, space.id, p, byName);
    const ships = r.approvedRevision !== null;
    const fm = frontmatter(p.bodyMd);
    const name = slugOf(fm?.get('name')?.[0] ?? p.title);
    const issues = [...r.issues];
    if (ships && names.has(name))
      issues.push({ gate: 'privilege', message: `another page exports as "${name}"` });
    const entry = { ...head, approvedRevision: r.approvedRevision, ships, excluded: false, issues };
    report.push(entry);
    if (!ships) continue;
    names.add(name);
    shipping.push({ page: p, name, report: entry });
    for (const c of r.cited) {
      const key = `${c.pageId}#${c.anchor}`;
      const e = citedAll.get(key) ?? { claim: c, skills: new Set<string>() };
      e.skills.add(name);
      citedAll.set(key, e);
    }
  }
  // SOURCES.md carries every cited claim's text: a claim over the quote limit blocks its skills.
  const claimPageIds = [...new Set([...citedAll.values()].map((v) => v.claim.pageId))];
  const claimPages = new Map(
    (claimPageIds.length
      ? await db
          .select({
            id: pages.id,
            title: pages.title,
            bodyMd: pages.bodyMd,
            sessionId: pages.sessionId,
          })
          .from(pages)
          .where(inArray(pages.id, claimPageIds))
      : []
    ).map((p) => [p.id, p]),
  );
  const claimText = new Map<string, string>();
  for (const [key, { claim, skills }] of citedAll) {
    const page = claimPages.get(claim.pageId);
    const text =
      (page &&
        parseClaims(page.bodyMd, page.sessionId).find((c) => c.anchor === claim.anchor)?.text) ??
      '';
    claimText.set(key, text);
    if (quoteTooLong(text))
      for (const s of shipping)
        if (skills.has(s.name))
          s.report.issues.push({
            gate: 'copyright',
            message: `${page?.title ?? 'a page'} ${claim.anchor} is over 50 words or 2 sentences: SOURCES.md would quote it — shorten the claim`,
          });
  }
  const docs = await docMeta(db, space.id, [
    ...[...citedAll.values()].flatMap((v) => v.claim.docIds),
    ...shipping.flatMap((s) => docCitations(s.page.bodyMd).map((c) => c.docId)),
  ]);
  const titles = new Map(
    [...docs].filter(([, d]) => d.title).map(([id, d]) => [id, d.title as string]),
  );
  const files: { path: string; content: string }[] = [];
  const listed = { skill: [] as string[], agent: [] as string[] };
  for (const { page: p, name } of shipping) {
    const plain = (s: string) => unlink(plainCitations(s, titles));
    const description = plain(unquote(frontmatter(p.bodyMd)?.get('description')?.[0] ?? ''));
    const folded = /^[>|][+-]?$/.test(description);
    listed[skillKindOf(ext, p.kind) === 'skill' ? 'skill' : 'agent'].push(
      `- **${name}**${description && !folded ? `: ${description}` : ''}`,
    );
    const evals = sectionLines(p.bodyMd, 'Evals').join('\n').trim();
    const security = sectionLines(p.bodyMd, 'Security review').join('\n').trim();
    const main = plain(withoutSection(withoutSection(p.bodyMd, 'Evals'), 'Security review')).trim();
    if (skillKindOf(ext, p.kind) === 'skill') {
      files.push({ path: `skills/${name}/SKILL.md`, content: `${main}\n` });
      if (evals)
        files.push({ path: `skills/${name}/EVALS.md`, content: `# Evals\n\n${plain(evals)}\n` });
      if (security)
        files.push({
          path: `skills/${name}/SECURITY.md`,
          content: `# Security review\n\n${plain(security)}\n`,
        });
    } else {
      files.push({ path: `agents/${name}.md`, content: `${main}\n` });
      // Claude Code loads every .md under agents/ as an agent, so the notes live outside it.
      if (evals)
        files.push({
          path: `docs/agents/${name}/EVALS.md`,
          content: `# Evals\n\n${plain(evals)}\n`,
        });
      if (security)
        files.push({
          path: `docs/agents/${name}/SECURITY.md`,
          content: `# Security review\n\n${plain(security)}\n`,
        });
    }
  }
  const ok = report.every((p) => !p.ships || !p.issues.length) && files.length > 0;
  if (!files.length && report.length)
    report.forEach((p) => {
      if (!p.issues.length && !p.excluded)
        p.issues.push({ gate: 'approval', message: 'nothing to ship' });
    });
  const lines = [`# Sources`, '', `What the skills and agents of ${space.name} rest on.`, ''];
  for (const [key, { claim, skills }] of [...citedAll].sort(([a], [b]) => a.localeCompare(b))) {
    const page = claimPages.get(claim.pageId);
    lines.push(
      `- **${page?.title ?? 'A wiki page'}, ${claim.anchor.replace('-', ' ')}**: ${claimText.get(key) ?? ''} (${claim.status}; checked ${claim.checked}; used by ${[...skills].sort().join(', ')})`,
    );
    for (const d of claim.docIds) {
      const m = docs.get(d);
      lines.push(
        `  - ${m?.title ?? 'A cited document'}${m?.url && /^https:\/\//.test(m.url) ? ` — ${m.url}` : ''}${m?.trust ? ` (${m.trust})` : ''}`,
      );
    }
  }
  if (files.length) {
    const name = space.pluginName || slugOf(space.name);
    const description = `Skills and agents from the ${space.name} research wiki, each instruction traced to a cited claim (SOURCES.md).`;
    const license =
      space.pluginLicense && isExportLicense(space.pluginLicense) ? space.pluginLicense : null;
    const author = space.pluginAuthor?.trim() || null;
    files.push({ path: 'SOURCES.md', content: `${lines.join('\n')}\n` });
    files.push({
      path: 'README.md',
      content: exportReadme({
        name,
        description,
        version,
        repo: space.pluginRepo ?? null,
        license,
        listed,
      }),
    });
    if (license)
      files.push({
        path: 'LICENSE',
        content: licenseText(license, new Date().getUTCFullYear(), author ?? `The ${name} authors`),
      });
    files.unshift({
      path: '.claude-plugin/plugin.json',
      content: `${JSON.stringify(
        {
          name,
          version,
          description,
          ...(license && { license }),
          ...(author && { author: { name: author } }),
        },
        null,
        2,
      )}\n`,
    });
  }
  return { ok, pages: report, files };
}
