// The documents.* and sources.* ops. Registered when the variant imports
// `@nrvo/documents/ops/documents`; helpers are in ../documents.ts, everything outside the
// module goes through the host.

import {
  badRequest,
  type Ctx,
  conflict,
  defineOp,
  diffTokens,
  newId,
  notFound,
  snapshot,
} from '@nrvo/kernel-pg';
import {
  and,
  asc,
  count,
  desc,
  eq,
  ilike,
  inArray,
  isNull,
  notInArray,
  or,
  sql,
} from 'drizzle-orm';
import { reanchor } from '../anchors.ts';
import {
  DOCUMENT_DECISION_FIELDS,
  DOCUMENT_TRIAGE_FIELDS,
  fieldsSnapshot,
  SOURCE_FIELDS,
} from '../changes.ts';
import { documentsHost } from '../config.ts';
import { MAX_SOURCES_PER_SPACE } from '../contract/ops.ts';
import type { DocumentStatus, SectionDiff, SectionText } from '../contract/types.ts';
import {
  AUTO_APPROVE_KINDS,
  bestDomainSource,
  type DocumentRow,
  defaultApproval,
  insertDocument,
  liveTrust,
  normalizeSourceValue,
  POLLED_KINDS,
  spaceSources,
  toDocumentInfos,
  toSnapshotInfo,
  toSourceInfo,
} from '../documents.ts';
import { meaningSections } from '../meaning.ts';
import { docSections, docSnapshots, docSources, documents } from '../schema.ts';
import { basePath } from '../sections.ts';
import { hostOf, normalizeUrl } from '../urls.ts';

const host = documentsHost;
const WRITE_SURFACES = ['web', 'mcp'] as const;
const HUMAN_ONLY = ['web'] as const;
/** sources.poll refuses a feed polled less than this long ago. */
const POLL_COOLDOWN_SEC = 60;

async function loadDocument(
  ctx: Ctx,
  documentId: string,
  need: 'read' | 'write' | 'manage',
): Promise<DocumentRow> {
  const [doc] = await ctx.db.select().from(documents).where(eq(documents.id, documentId));
  if (!doc) throw notFound('Document');
  await host().requireSpace(ctx, doc.spaceId, need);
  return doc;
}

/** A document with its live trust tier (documents.ts liveTrust). */
const info = async (ctx: Ctx, row: DocumentRow) => (await toDocumentInfos(ctx.db, [row]))[0]!;

/**
 * A document for reading its text (documents.read, documents.diff). A rejected or withdrawn
 * document is the reviewers' business: only space managers may read it; everyone else gets
 * not_found, as documents.find never returns it.
 */
async function loadReadable(ctx: Ctx, documentId: string): Promise<DocumentRow> {
  const doc = await loadDocument(ctx, documentId, 'read');
  if (doc.status === 'rejected' || doc.status === 'withdrawn')
    await host()
      .requireSpace(ctx, doc.spaceId, 'manage')
      .catch(() => {
        throw notFound('Document');
      });
  return doc;
}

/** `ilike` pattern for a literal substring (%, _ and \\ escaped). */
const likeLiteral = (s: string) => `%${s.replace(/[\\%_]/g, '\\$&')}%`;

/** What each decision may follow: approve anything not approved, reject a proposal, withdraw an approval. */
const DECIDES_FROM: Record<Exclude<DocumentStatus, 'proposed'>, DocumentStatus[]> = {
  approved: ['proposed', 'rejected', 'withdrawn'],
  rejected: ['proposed'],
  withdrawn: ['approved'],
};
const DECIDED: Record<Exclude<DocumentStatus, 'proposed'>, string> = {
  approved: 'Approved',
  rejected: 'Rejected',
  withdrawn: 'Withdrew',
};

async function decide(
  ctx: Ctx,
  documentId: string,
  status: Exclude<DocumentStatus, 'proposed'>,
  note: string | undefined,
) {
  const doc = await loadDocument(ctx, documentId, 'manage');
  if (!DECIDES_FROM[status].includes(doc.status))
    throw badRequest(
      status === 'withdrawn'
        ? `Only approved documents are withdrawn; this one is ${doc.status}.`
        : status === 'rejected'
          ? `Only proposed documents are rejected; this one is ${doc.status} (withdraw an approved one).`
          : 'This document is already approved.',
    );
  const [row] = await ctx.db
    .update(documents)
    .set({
      status,
      decidedBy: ctx.actor.user.id,
      decidedAt: new Date(),
      ...(note !== undefined ? { note } : {}),
      updatedAt: new Date(),
    })
    .where(eq(documents.id, doc.id))
    .returning();
  await ctx.record({
    entity: 'document',
    entityId: doc.id,
    kind: 'update',
    summary: `${DECIDED[status]} ${doc.title ?? doc.url}`,
    showId: doc.spaceId,
    teamId: doc.teamId,
    before: fieldsSnapshot(doc, DOCUMENT_DECISION_FIELDS),
    after: fieldsSnapshot(row, DOCUMENT_DECISION_FIELDS),
  });
  // Approving fetches it (again: a withdrawn or rejected document may be stale by now; unchanged
  // bytes add no snapshot).
  if (status === 'approved')
    await host().enqueue(ctx.db, {
      kind: 'doc_fetch',
      payload: { documentId: doc.id },
      spaceId: doc.spaceId,
      teamId: doc.teamId,
      actorId: ctx.actor.user.id,
    });
  host().publish(ctx, doc.spaceId, { entity: 'document', id: doc.id });
  return info(ctx, row!);
}

defineOp({
  name: 'documents.propose',
  description:
    "Add a web page, blog post, paper or PDF to a space's documents by URL (spaceId from the variant's space listing). " +
    'If the URL falls under a `domain` entry of the space\'s allowlist (sources.list) at trust "primary" or "reputable", the document is approved at once and the server fetches it in the background (robots.txt respected; a dated snapshot of its text is kept); otherwise it waits as "proposed" until a space owner/admin approves it in the web app — agents cannot approve. The variant may narrow which matches approve an agent\'s proposal (see its documentation). ' +
    'arXiv links (abs/pdf/html) are fetched as the HTML version when arXiv has one, else the PDF. The URL is normalized (fragment and tracking parameters dropped); proposing a URL already in the space returns the existing document (created: false). ' +
    '`note` says why the document matters (shown to the reviewer). Read the text with documents.read once lastFetchedAt / latestSnapshotId are set (fetching usually takes seconds). Recorded in the change log.',
  kind: 'write',
  surfaces: WRITE_SURFACES,
  async run(ctx, input) {
    const { teamId } = await host().requireSpace(ctx, input.spaceId, 'write');
    const url = normalizeUrl(input.url);
    const urlHost = hostOf(url);
    const sources = await spaceSources(ctx.db, input.spaceId);
    const source = bestDomainSource(sources, url);
    const candidate = {
      spaceId: input.spaceId,
      url,
      host: urlHost,
      source: source ? { id: source.id, kind: source.kind, trust: source.trust } : null,
      sources: sources.map((s) => ({ id: s.id, kind: s.kind, value: s.value, trust: s.trust })),
      via: ctx.actor.via,
    };
    const status = (await host().approvalPolicy?.(ctx, candidate)) ?? defaultApproval(candidate);
    const { row, created } = await insertDocument(ctx.db, {
      spaceId: input.spaceId,
      teamId,
      url,
      title: input.title ?? null,
      sourceId: source?.id ?? null,
      trust: source?.trust ?? null,
      status,
      note: input.note ?? null,
      proposedBy: ctx.actor.user.id,
      proposedVia: ctx.actor.via,
    });
    if (created) {
      await ctx.record({
        entity: 'document',
        entityId: row.id,
        kind: 'create',
        summary: `${status === 'approved' ? 'Added' : 'Proposed'} ${row.title ?? url}`,
        showId: row.spaceId,
        teamId,
        before: null,
        after: snapshot(row),
      });
      if (row.status === 'approved')
        await host().enqueue(ctx.db, {
          kind: 'doc_fetch',
          payload: { documentId: row.id },
          spaceId: row.spaceId,
          teamId,
          actorId: ctx.actor.user.id,
        });
      host().publish(ctx, row.spaceId, { entity: 'document', id: row.id });
    }
    return { document: await info(ctx, row), created };
  },
});

defineOp({
  name: 'documents.approve',
  description:
    'Approve a proposed, rejected or withdrawn document (space owner/admin, web app only): the server then fetches it (again, for a withdrawn one: it keeps its earlier snapshots, and unchanged bytes add none). Approving an off-allowlist URL allows fetching that one document (not its whole domain). Bad request if it is already approved.',
  kind: 'write',
  surfaces: HUMAN_ONLY,
  run: (ctx, input) => decide(ctx, input.documentId, 'approved', input.note),
});

defineOp({
  name: 'documents.refetch',
  description:
    'Fetch an approved document again (documentId from documents.list): queues a background fetch — the way to retry a document whose fetch or extraction failed (documents.list shows `fetchError`), or to pick up a newer version now instead of waiting. ' +
    'New bytes add a dated snapshot; unchanged bytes add none, but if the latest snapshot has no text (its extraction failed) they are extracted again. ' +
    'Refused (bad_request) unless the document is approved, and (conflict) while a fetch or extraction of it is already queued or running — wait for it with jobs_list `documentId` and `waitSec` instead. ' +
    'Same access as documents.propose. Not in the change log (nothing to undo: fetch results are source data). Returns the document; check `fetchError` / `latestSnapshotId` again once the job is done.',
  kind: 'write',
  surfaces: WRITE_SURFACES,
  async run(ctx, input) {
    const doc = await loadDocument(ctx, input.documentId, 'write');
    if (doc.status !== 'approved')
      throw badRequest(`Only approved documents are fetched; this one is ${doc.status}.`);
    if (await host().hasActiveDocumentJob(ctx.db, doc.id))
      throw conflict('A fetch or extraction of this document is already queued or running.');
    await host().enqueue(ctx.db, {
      kind: 'doc_fetch',
      payload: { documentId: doc.id },
      spaceId: doc.spaceId,
      teamId: doc.teamId,
      actorId: ctx.actor.user.id,
    });
    host().publish(ctx, doc.spaceId, { entity: 'document', id: doc.id });
    return info(ctx, doc);
  },
});

defineOp({
  name: 'documents.note',
  description:
    'Triage a proposed document (documentId from documents_list with status "proposed"): set a note for the person who will approve or reject it, optionally a topic hint — the topic hub it would feed (as titled in the space\'s topic map) or "off-topic" — and a verdict: "relevant", "maybe" or "off-topic" (people filter and bulk-approve or reject the queue by it, and documents_list filters by it: always set one). ' +
    'Use it to work through many feed proposals (arXiv queries propose dozens): agents cannot approve or reject, but a note like "off-topic: about protein folding, not agents" or "relevant: first eval of tool-use reliability" lets a person decide quickly; the web app shows notes in the proposal queue. ' +
    'note replaces the previous triage note ("" clears it); topic replaces the hint ("" clears it; omit to keep it); verdict replaces the verdict (null clears it; omit to keep it). The proposer\'s own note (documents.propose `note`) is kept. Only proposed documents can be triaged (bad_request otherwise). Same access as documents.propose. Recorded in the change log (undoable). Returns the document with triageNote, triageTopic, triageVerdict, triagedBy and triagedAt.',
  kind: 'write',
  surfaces: WRITE_SURFACES,
  async run(ctx, input) {
    const doc = await loadDocument(ctx, input.documentId, 'write');
    if (doc.status !== 'proposed')
      throw badRequest(`Only proposed documents are triaged; this one is ${doc.status}.`);
    const [row] = await ctx.db
      .update(documents)
      .set({
        triageNote: input.note || null,
        ...(input.topic !== undefined ? { triageTopic: input.topic || null } : {}),
        ...(input.verdict !== undefined ? { triageVerdict: input.verdict } : {}),
        triagedBy: ctx.actor.user.id,
        triagedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(documents.id, doc.id))
      .returning();
    await ctx.record({
      entity: 'document_triage',
      entityId: doc.id,
      kind: 'update',
      summary: `Triaged ${doc.title ?? doc.url}`,
      showId: doc.spaceId,
      teamId: doc.teamId,
      before: fieldsSnapshot(doc, DOCUMENT_TRIAGE_FIELDS),
      after: fieldsSnapshot(row, DOCUMENT_TRIAGE_FIELDS),
    });
    host().publish(ctx, doc.spaceId, { entity: 'document', id: doc.id });
    return info(ctx, row!);
  },
});

defineOp({
  name: 'documents.reject',
  description:
    'Reject a proposed document (space owner/admin, web app only), with an optional note for the proposer. A rejected document is never fetched. Bad request unless the document is proposed (withdraw an approved one with documents.withdraw).',
  kind: 'write',
  surfaces: HUMAN_ONLY,
  run: (ctx, input) => decide(ctx, input.documentId, 'rejected', input.note),
});

defineOp({
  name: 'documents.withdraw',
  description:
    'Withdraw an approved document (space owner/admin, web app only) with a note saying why — it turned out unreliable, off-topic or superseded. It is never fetched again, documents.find leaves it out, and only owners/admins can still read it. ' +
    'Wiki citations of it stop counting as evidence: wiki.lint reports them (study.docCitations status "withdrawn"), every skill or agent page citing a claim that cites it gets a versions issue (approving does not clear it) that blocks export until that citation is replaced, and a claim left without enough support is also weak. Bad request unless the document is approved. Recorded in the change log; undoing it approves the document again.',
  kind: 'write',
  surfaces: HUMAN_ONLY,
  run: (ctx, input) => decide(ctx, input.documentId, 'withdrawn', input.note),
});

defineOp({
  name: 'documents.list',
  description:
    "List a space's documents, newest first: id, url, title, status (proposed/approved/rejected/withdrawn — withdrawn: approved once, then taken back by a person; never cite it), trust: the tier it counts at now, the higher of its own allowlist entry (while that still covers its URL) and the best domain entry covering its URL (null when none does), latestSnapshotId (null until fetched), lastFetchedAt and fetchError, and the triage (documents.note: triageNote, triageTopic, triageVerdict). Filter by status, by `verdict` (relevant, maybe, off-topic, or none for documents without one) or by `query` (case-insensitive, in title or URL); page with limit/offset (total = all matches).",
  kind: 'read',
  surfaces: WRITE_SURFACES,
  async run(ctx, input) {
    await host().requireSpace(ctx, input.spaceId, 'read');
    const where = and(
      eq(documents.spaceId, input.spaceId),
      input.status ? eq(documents.status, input.status) : undefined,
      input.verdict === 'none'
        ? isNull(documents.triageVerdict)
        : input.verdict
          ? eq(documents.triageVerdict, input.verdict)
          : undefined,
      input.query
        ? or(
            ilike(documents.title, likeLiteral(input.query)),
            ilike(documents.url, likeLiteral(input.query)),
          )
        : undefined,
    );
    const [rows, [total]] = await Promise.all([
      ctx.db
        .select()
        .from(documents)
        .where(where)
        .orderBy(desc(documents.createdAt), desc(documents.id))
        .limit(input.limit)
        .offset(input.offset),
      ctx.db.select({ n: count() }).from(documents).where(where),
    ]);
    return { documents: await toDocumentInfos(ctx.db, rows), total: total?.n ?? 0 };
  },
});

defineOp({
  name: 'documents.read',
  description:
    'Read a document\'s extracted text by section. Returns the snapshot read (latest unless snapshotId is given; a snapshot is a dated fetch whose bytes changed), the last 10 snapshots (ids for documents.diff), the full outline (every section\'s path such as "2.1" or "p3" for PDF pages, heading and page), and section texts starting at `fromSection` (default the first) up to about maxChars characters (default 40000) — continue with nextSection until it is null. ' +
    "Each section gives its character range [start, end) in the snapshot's text: cite passages by quoting them exactly (a quote anchor survives later re-fetches). snapshot is null until the first fetch finishes (see documents.list fetchError). Rejected and withdrawn documents are readable only by space owners/admins (not_found for others).",
  kind: 'read',
  surfaces: WRITE_SURFACES,
  async run(ctx, input) {
    const doc = await loadReadable(ctx, input.documentId);
    const recent = await ctx.db
      .select()
      .from(docSnapshots)
      .where(eq(docSnapshots.documentId, doc.id))
      .orderBy(desc(docSnapshots.fetchedAt))
      .limit(10);
    const snapId = input.snapshotId ?? doc.latestSnapshotId;
    let snap = snapId ? recent.find((s) => s.id === snapId) : undefined;
    if (snapId && !snap) {
      [snap] = await ctx.db
        .select()
        .from(docSnapshots)
        .where(and(eq(docSnapshots.id, snapId), eq(docSnapshots.documentId, doc.id)));
      if (!snap) throw notFound('Snapshot');
    }
    const base = {
      document: await info(ctx, doc),
      snapshots: recent.map(toSnapshotInfo),
    };
    if (!snap) return { ...base, snapshot: null, outline: [], sections: [], nextSection: null };
    const rows = await ctx.db
      .select()
      .from(docSections)
      .where(eq(docSections.snapshotId, snap.id))
      .orderBy(asc(docSections.ordinal));
    let from = 0;
    if (input.fromSection) {
      from = rows.findIndex((r) => r.path === input.fromSection);
      // A part path from before a refetch ("2.1~3" when the section now has two parts): read
      // from the start of its section.
      if (from < 0) from = rows.findIndex((r) => r.path === basePath(input.fromSection!));
      if (from < 0) throw badRequest(`No section ${input.fromSection} in this snapshot.`);
    }
    const sections: SectionText[] = [];
    let used = 0;
    let i = from;
    for (; i < rows.length; i++) {
      const r = rows[i]!;
      if (sections.length && used + r.text.length > input.maxChars) break;
      sections.push({
        path: r.path,
        heading: r.heading,
        level: r.level,
        page: r.page,
        start: r.start,
        end: r.end,
        text: r.text,
      });
      used += r.text.length;
    }
    return {
      ...base,
      snapshot: toSnapshotInfo(snap),
      outline: rows.map((r) => ({
        path: r.path,
        heading: r.heading,
        level: r.level,
        page: r.page,
      })),
      sections,
      nextSection: rows[i]?.path ?? null,
    };
  },
});

defineOp({
  name: 'documents.locate',
  description:
    "Find a cited quote in a document's latest snapshot (the same check wiki_lint runs on @doc citations, for one quote). Pass the quote as `exact` (as written in the citation), optionally `prefix` / `suffix` (a few words around it, to tell repeated phrases apart) and the `sectionPath` it was cited from. " +
    'Returns status "same" (found word for word, in that section when given), "moved" (word for word in another section), "changed" (only a close match: the source\'s wording changed — re-check the claim) or "gone" (not found in the latest snapshot, snapshotId set; or no snapshot yet: snapshotId null), with the snapshotId searched and, unless gone, the sectionPath (possibly a part such as "2.1~2" of a long section; parts of the cited section count as "same") and character range [start, end) of the match in that snapshot\'s text. ' +
    'Read-only; same access as documents.read (rejected and withdrawn documents: space owners/admins only).',
  kind: 'read',
  surfaces: WRITE_SURFACES,
  async run(ctx, input) {
    const doc = await loadReadable(ctx, input.documentId);
    const none = { sectionPath: null, start: null, end: null };
    if (!doc.latestSnapshotId) return { status: 'gone' as const, snapshotId: null, ...none };
    const { status, match } = await reanchor(
      ctx.db,
      {
        exact: input.exact,
        prefix: input.prefix,
        suffix: input.suffix,
        sectionPath: input.sectionPath,
      },
      doc.latestSnapshotId,
    );
    return match
      ? {
          status,
          snapshotId: match.snapshotId,
          sectionPath: match.sectionPath,
          start: match.start,
          end: match.end,
        }
      : { status, snapshotId: doc.latestSnapshotId, ...none };
  },
});

/** The query's words: letters (with their combining marks) and digits. */
const queryWords = (query: string) => query.match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];

/**
 * The query for the relaxed pass: every word of `query` OR-ed, none of its excluded terms
 * (`-word`, `-"a phrase"`), as a to_tsquery string of letters and digits only (always valid
 * syntax); null when fewer than two words would be OR-ed.
 */
function relaxedTsQuery(query: string): { words: string[]; tsquery: string } | null {
  const excluded: string[] = [];
  const positive = query.replace(/(^|\s)-("[^"]*"|\S+)/g, (_m, space: string, term: string) => {
    const words = queryWords(term);
    if (words.length) excluded.push(`!(${words.join(' <-> ')})`);
    return space;
  });
  const words = queryWords(positive.replace(/\bor\b/gi, ' '));
  if (words.length < 2) return null;
  const or = `(${words.join(' | ')})`;
  return {
    words: [...new Set(words.map((w) => w.toLowerCase()))],
    tsquery: excluded.length ? `${or} & ${excluded.join(' & ')}` : or,
  };
}

/** Sections the meaning ranking contributes at most, and reciprocal rank fusion's k. */
const FIND_POOL = 200;
const RRF_K = 60;
/**
 * Fusion weight of a partial words match (half the words): weaker evidence than a full match, so
 * one also matched by meaning does not crowd out the best meaning-only hits (retrieval eval, #542).
 */
const PARTIAL_WEIGHT = 0.5;

defineOp({
  name: 'documents.find',
  description:
    'Full-text search (English stemming; words ANDed, "quoted phrases", -excluded and OR allowed, as web search syntax) over the latest snapshot of every approved document in a space, or one document (documentId); trust (["primary", "reputable"]…) keeps only documents counting at those tiers now (documents counting at no tier are left out; with a trust filter a page can hold fewer than limit hits). A section matches on its own text, its heading, the headings above it and the document title, so "prompt caching pricing" finds the "Pricing" section of a page about prompt caching. Returns sections ranked by relevance (a long section does not outrank a short one just by repeating words; long sections are read in parts of about 3000 characters, paths "2.1", "2.1~2"…): documentId, title, url, trust tier, snapshotId, fetchedAt (when that snapshot was fetched), sectionPath, heading and a snippet with matches marked «…». Sections matching every word come first; when fewer than limit (default 20, max 100) do, sections matching at least half of the words follow them, best first, and relaxedQuery: true says such partial matches were added. When the server has embeddings, sections are also ranked by meaning (each embedded with its document title and headings), so a question worded differently from the source still finds the passage, and the two rankings are fused (then the order is the fused score, not full word matches first: a half-the-words match weighs half a full one, and the words ranking is read at least 50 deep): each hit says matchedBy ("words", "meaning" or "both"; a meaning-only hit\'s snippet is the section\'s start, unmarked), byMeaning says whether meaning was used, and meaning: false searches words only. Read the whole section with documents.read fromSection.',
  kind: 'read',
  surfaces: WRITE_SURFACES,
  async run(ctx, input) {
    await host().requireSpace(ctx, input.spaceId, 'read');
    // By meaning too (embeddings on, meaning not false): the sections nearest the query.
    const byMeaning =
      input.meaning === false
        ? null
        : await meaningSections(
            ctx.db,
            input.spaceId,
            input.query,
            FIND_POOL,
            input.documentId ? eq(documents.id, input.documentId) : undefined,
          ).catch((e: Error) => {
            // An embedding endpoint that is down or slow costs the meaning ranking, not the search.
            console.warn(`documents.find by meaning failed, words only: ${e.message}`);
            return null;
          });
    const search = async (
      q: ReturnType<typeof sql>,
      opts: { minWords?: string[]; not?: string[] },
    ) => {
      // The relaxed pass counts the query's words a section holds (a word, not each lexeme of a
      // compound like "e-mail"); stop words count for neither side.
      const list = opts.minWords
        ? sql`(select w from jsonb_array_elements_text(${JSON.stringify(opts.minWords)}::jsonb) w
            where numnode(plainto_tsquery('english', w)) > 0)`
        : null;
      const words = list
        ? sql`(select count(*) from ${list} lw(w) where ${docSections.search} @@ plainto_tsquery('english', lw.w))`
        : null;
      const need = list ? sql`${words} * 2 >= (select count(*) from ${list} lw(w))` : undefined;
      return (
        ctx.db
          .select({
            id: docSections.id,
            documentId: documents.id,
            title: documents.title,
            url: documents.url,
            trust: documents.trust,
            sourceId: documents.sourceId,
            snapshotId: docSections.snapshotId,
            fetchedAt: docSnapshots.fetchedAt,
            sectionPath: docSections.path,
            heading: docSections.heading,
            snippet: sql<string>`ts_headline('english', ${docSections.text}, ${q}, 'StartSel=«,StopSel=»,MaxWords=40,MinWords=15,MaxFragments=2')`,
          })
          .from(docSections)
          .innerJoin(documents, eq(documents.latestSnapshotId, docSections.snapshotId))
          .innerJoin(docSnapshots, eq(docSnapshots.id, docSections.snapshotId))
          .where(
            and(
              eq(documents.spaceId, input.spaceId),
              eq(documents.status, 'approved'),
              input.documentId ? eq(documents.id, input.documentId) : undefined,
              opts.not?.length ? notInArray(docSections.id, opts.not) : undefined,
              sql`${docSections.search} @@ ${q}`,
              need,
            ),
          )
          // Normalization 1 divides by 1 + log(length): a long section can't win on word count alone.
          .orderBy(
            // The relaxed pass: sections holding more of the words first.
            ...(words ? [sql`${words} desc`] : []),
            sql`ts_rank(${docSections.search}, ${q}, 1) desc`,
            asc(docSections.ordinal),
            asc(docSections.id),
          )
          .limit(fetchLimit)
      );
    };
    // `trust` filters on the tier each document counts at now (liveTrust), which SQL can't see, so
    // a filtered search reads more rows and keeps the first `limit` that pass.
    // Fused with meaning, the words ranking is read deeper so ranks below the page still count.
    const wordsLimit = byMeaning ? Math.max(input.limit, FIND_POOL / 4) : input.limit;
    const fetchLimit = input.trust ? wordsLimit * 4 : wordsLimit;
    const live = async (rows: Awaited<ReturnType<typeof search>>, max = wordsLimit) => {
      const tiers = await liveTrust(
        ctx.db,
        rows.map((r) => ({ ...r, id: r.documentId, spaceId: input.spaceId })),
      );
      return rows
        .map((r) => ({ ...r, trust: tiers.get(r.documentId) ?? null }))
        .filter((r) => !input.trust || (r.trust !== null && input.trust.includes(r.trust)))
        .slice(0, max);
    };
    const full = await live(await search(sql`websearch_to_tsquery('english', ${input.query})`, {}));
    let partial: typeof full = [];
    const relaxed = full.length < wordsLimit ? relaxedTsQuery(input.query) : null;
    if (relaxed) {
      partial = (
        await live(
          await search(sql`to_tsquery('english', ${relaxed.tsquery})`, {
            minWords: relaxed.words,
            not: full.map((h) => h.id),
          }),
        )
      ).slice(0, wordsLimit - full.length);
    }
    const out = (
      rows: typeof full,
      matchedBy: (id: string) => 'words' | 'meaning' | 'both',
      shownPartial: boolean,
    ) => {
      const hits = rows.map(({ id, sourceId: _s, fetchedAt, ...h }) => ({
        ...h,
        fetchedAt: fetchedAt.toISOString(),
        matchedBy: matchedBy(id),
      }));
      return {
        hits,
        byMeaning: Boolean(byMeaning),
        ...(shownPartial ? { relaxedQuery: true as const } : {}),
      };
    };
    if (!byMeaning)
      return out([...full, ...partial].slice(0, input.limit), () => 'words', partial.length > 0);

    // Reciprocal rank fusion of the words ranking (full matches, then partial) and the meaning one.
    // The words ranking is trust-filtered before it is ranked; the meaning pool is filtered after
    // fusion (live), so a filtered-out document can hold a meaning rank: fine at these pool sizes.
    const words = [...full, ...partial];
    const score = new Map<string, number>();
    for (const [i, w] of words.entries())
      score.set(w.id, (i < full.length ? 1 : PARTIAL_WEIGHT) / (RRF_K + i + 1));
    for (const [i, m] of byMeaning.entries())
      score.set(m.id, (score.get(m.id) ?? 0) + 1 / (RRF_K + i + 1));
    const wordIds = new Set(words.map((w) => w.id));
    const meaningIds = new Set(byMeaning.map((m) => m.id));
    const onlyMeaning = byMeaning.filter((m) => !wordIds.has(m.id)).map((m) => m.id);
    const extra = onlyMeaning.length
      ? await live(
          await ctx.db
            .select({
              id: docSections.id,
              documentId: documents.id,
              title: documents.title,
              url: documents.url,
              trust: documents.trust,
              sourceId: documents.sourceId,
              snapshotId: docSections.snapshotId,
              fetchedAt: docSnapshots.fetchedAt,
              sectionPath: docSections.path,
              heading: docSections.heading,
              snippet: sql<string>`left(regexp_replace(${docSections.text}, '[[:space:]]+', ' ', 'g'), 300)`,
            })
            .from(docSections)
            .innerJoin(documents, eq(documents.latestSnapshotId, docSections.snapshotId))
            .innerJoin(docSnapshots, eq(docSnapshots.id, docSections.snapshotId))
            .where(inArray(docSections.id, onlyMeaning)),
          // All of them: these rows come in no order, so a cut at the words ranking's depth would
          // drop meaning hits at random (the best one included).
          onlyMeaning.length,
        )
      : [];
    const fused = [...words, ...extra]
      .sort((a, b) => (score.get(b.id) ?? 0) - (score.get(a.id) ?? 0) || a.id.localeCompare(b.id))
      .slice(0, input.limit);
    const partialIds = new Set(partial.map((p) => p.id));
    return out(
      fused,
      (id) => (wordIds.has(id) ? (meaningIds.has(id) ? 'both' : 'words') : 'meaning'),
      fused.some((h) => partialIds.has(h.id)),
    );
  },
});

const MAX_EXCERPTS = 3;

/** Sections (in order) with the parts of a split section joined back into one, under its base path. */
function wholeSections<T extends { id: string; path: string; heading: string; text: string }>(
  rows: T[],
): T[] {
  const out: T[] = [];
  for (const r of rows) {
    const last = out.at(-1);
    const base = basePath(r.path);
    if (last && base !== r.path && basePath(last.path) === base) last.text += r.text;
    else out.push({ ...r, path: base });
  }
  return out;
}

defineOp({
  name: 'documents.diff',
  description:
    'What changed in a document between two snapshots, by section (default: the latest snapshot against the one before it; ids from documents.read snapshots). Sections are matched by path, then by heading (a long section\'s parts, "2.1", "2.1~2"…, are compared as one section under its path); each changed section reports words removed/added and up to 3 excerpts ("- old words" / "+ new words"), plus added and removed sections. Only snapshots with extracted text count ("the one before it" is the previous one with text); bad request when the document has only one. Also returns unchangedSections. Same access as documents.read (rejected and withdrawn documents: space owners/admins only). Use it to update claims and citations after a source changed.',
  kind: 'read',
  surfaces: WRITE_SURFACES,
  async run(ctx, input) {
    const doc = await loadReadable(ctx, input.documentId);
    const snaps = await ctx.db
      .select({ id: docSnapshots.id, fetchedAt: docSnapshots.fetchedAt })
      .from(docSnapshots)
      .where(and(eq(docSnapshots.documentId, doc.id), sql`${docSnapshots.text} is not null`))
      .orderBy(desc(docSnapshots.fetchedAt));
    const toId = input.toSnapshotId ?? snaps[0]?.id;
    const toIdx = snaps.findIndex((s) => s.id === toId);
    if (!toId || toIdx < 0) throw notFound('Snapshot');
    const fromId = input.fromSnapshotId ?? snaps[toIdx + 1]?.id;
    if (!fromId)
      throw badRequest('This document has only one extracted snapshot; nothing to diff.');
    if (!snaps.some((s) => s.id === fromId)) throw notFound('Snapshot');
    const rows = await ctx.db
      .select()
      .from(docSections)
      .where(inArray(docSections.snapshotId, [fromId, toId]))
      .orderBy(asc(docSections.ordinal));
    // A long section's parts ("2.1", "2.1~2"…) are compared as one section: cut points move
    // when a paragraph is added, and older snapshots have the section unsplit.
    const before = wholeSections(rows.filter((r) => r.snapshotId === fromId));
    const after = wholeSections(rows.filter((r) => r.snapshotId === toId));
    const matched = new Set<string>();
    const out: SectionDiff[] = [];
    let unchanged = 0;
    for (const a of after) {
      const b =
        before.find((x) => !matched.has(x.id) && x.path === a.path) ??
        before.find((x) => !matched.has(x.id) && x.heading === a.heading);
      if (!b) {
        out.push({
          path: a.path,
          heading: a.heading,
          change: 'added',
          removedWords: 0,
          addedWords: a.text.split(/\s+/).filter(Boolean).length,
          excerpts: [],
        });
        continue;
      }
      matched.add(b.id);
      if (b.text === a.text) {
        unchanged++;
        continue;
      }
      const ta = b.text.split(/\s+/).filter(Boolean);
      const tb = a.text.split(/\s+/).filter(Boolean);
      const hunks = diffTokens(ta, tb);
      if (!hunks.length) {
        unchanged++;
        continue;
      }
      out.push({
        path: a.path,
        heading: a.heading,
        change: 'changed',
        removedWords: hunks.reduce((n, h) => n + (h.i1 - h.i0), 0),
        addedWords: hunks.reduce((n, h) => n + h.added.length, 0),
        excerpts: hunks.slice(0, MAX_EXCERPTS).map((h) => {
          const old = ta.slice(h.i0, h.i1).join(' ').slice(0, 300);
          const neu = h.added.join(' ').slice(0, 300);
          return [old && `- ${old}`, neu && `+ ${neu}`].filter(Boolean).join('\n');
        }),
      });
    }
    for (const b of before)
      if (!matched.has(b.id))
        out.push({
          path: b.path,
          heading: b.heading,
          change: 'removed',
          removedWords: b.text.split(/\s+/).filter(Boolean).length,
          addedWords: 0,
          excerpts: [],
        });
    return {
      documentId: doc.id,
      fromSnapshotId: fromId,
      toSnapshotId: toId,
      unchangedSections: unchanged,
      sections: out,
    };
  },
});

defineOp({
  name: 'sources.list',
  description:
    'A space\'s allowlist: what it trusts. kind "domain" (value: a domain such as anthropic.com — pages there and on its subdomains may be fetched; *.anthropic.com says "every subdomain" explicitly; a path entry such as github.com/anthropics covers only pages under that path on that host (its port, case-sensitive path) — and matching pages are approved at once when trust is primary or reputable, within the variant\'s approval rule), "rss"/"atom" (a feed URL), "arxiv_query" (an arXiv API search such as cat:cs.CR AND abs:"prompt injection") "changelog" (one page re-fetched on every poll) or "youtube_channel" (a YouTube channel id or URL: the variant\'s recording imports from it are approved at once at primary or reputable trust; never polled here); trust "primary" (the vendor\'s own docs and research), "reputable" (peer-reviewed, standards bodies, major labs) or "community". Feeds are polled every pollIntervalMin minutes (at least 15; lastPolledAt, pollError). A feed\'s new items become documents that wait as "proposed" for a person, unless the feed has autoApprove: true (set by a person in the web app; rss, atom and arxiv_query only): then items of a primary or reputable feed whose URL a domain entry covers are approved at once (a domain entry alone never approves a feed\'s items). At most 200 entries. Only owners/admins change it, in the web app.',
  kind: 'read',
  surfaces: WRITE_SURFACES,
  async run(ctx, input) {
    await host().requireSpace(ctx, input.spaceId, 'read');
    const rows = await ctx.db
      .select()
      .from(docSources)
      .where(eq(docSources.spaceId, input.spaceId))
      .orderBy(asc(docSources.kind), asc(docSources.value));
    return { sources: rows.map(toSourceInfo) };
  },
});

defineOp({
  name: 'sources.poll',
  description:
    'Poll one feed of a space now instead of waiting for its nextPollAt (sourceId from sources.list; kinds rss, atom, arxiv_query and changelog — bad_request for domain and youtube_channel entries, which are never polled): queues the same background feed_poll the scheduler would. Its new items become documents as on a scheduled poll (proposed unless the feed has autoApprove); lastPolledAt, nextPollAt and pollError update when it finishes. ' +
    `Agents may call it (it fetches only what the allowlist already allows, like documents.refetch), and it is bounded: at most one poll of a feed queued or running at a time, none within ${POLL_COOLDOWN_SEC} s of its last poll (conflict otherwise: wait with jobs_list kinds ["feed_poll"], status ["queued","running"], waitSec 30, or until the cooldown passes), and arXiv API requests stay at least 3 s apart. ` +
    'Same access as documents.propose. Not in the change log (nothing to undo: poll results are source data). Returns the source as it is before the poll.',
  kind: 'write',
  surfaces: WRITE_SURFACES,
  async run(ctx, input) {
    // Lock the entry for this transaction: two calls at once cannot both pass the checks below.
    const [source] = await ctx.db
      .select()
      .from(docSources)
      .where(eq(docSources.id, input.sourceId))
      .for('update');
    if (!source) throw notFound('Source');
    const { teamId } = await host().requireSpace(ctx, source.spaceId, 'write');
    if (!POLLED_KINDS.includes(source.kind))
      throw badRequest(`Only feeds are polled; this entry is a ${source.kind} entry.`);
    if (await host().hasActiveFeedPoll(ctx.db, source.id))
      throw conflict('A poll of this feed is already queued or running.');
    if (
      source.lastPolledAt &&
      Date.now() - source.lastPolledAt.getTime() < POLL_COOLDOWN_SEC * 1000
    )
      throw conflict(
        `This feed was polled less than ${POLL_COOLDOWN_SEC} s ago (at ${source.lastPolledAt.toISOString()}); try again after that.`,
      );
    await host().enqueue(ctx.db, {
      kind: 'feed_poll',
      payload: { sourceId: source.id },
      spaceId: source.spaceId,
      teamId,
      actorId: ctx.actor.user.id,
    });
    host().publish(ctx, source.spaceId, { entity: 'doc_source', id: source.id });
    return toSourceInfo(source);
  },
});

defineOp({
  name: 'sources.save',
  description:
    "Change a space's allowlist (space owner/admin, web app only), in one of two forms. Replace: `sources` is the whole list — entries with an id are updated, entries without one added, and existing entries left out are removed. Add/remove: `add` adds entries (no id) or updates them (with id) and `remove` lists ids to remove; every other entry stays as it is. Domain entries are stored bare (no scheme, www., port, query or trailing slash) as a domain (anthropic.com), a whole-domain wildcard (*.anthropic.com) or a domain with a path prefix (github.com/anthropics, the path matched case-sensitively at segment boundaries, on the default port unless the entry names one (paths.example:8443/docs), never through an encoded / or \\ (%2F, %5C)); anything else is a bad request. A document counts at the most trusted of its own entry (while that still covers it) and any domain entry covering its URL, so changing an entry's trust or removing it changes what its documents count at in wiki.lint at once. At most 200 entries (more is a bad request). `autoApprove` (feeds only: rss, atom, arxiv_query; bad request on other kinds) approves a feed's new items at once when the feed is primary or reputable and a domain entry covers the item's URL; off by default (items wait as proposed), and omitting it keeps an entry's current setting. Each added, changed or removed entry is one change in the log. Returns the whole allowlist.",
  kind: 'write',
  surfaces: HUMAN_ONLY,
  async run(ctx, input) {
    const { teamId } = await host().requireSpace(ctx, input.spaceId, 'manage');
    const existing = await spaceSources(ctx.db, input.spaceId);
    const byId = new Map(existing.map((s) => [s.id, s]));
    let list = input.sources;
    if (!list) {
      // Add/remove: the current list with the removals dropped and the additions merged in.
      for (const rid of input.remove ?? []) if (!byId.has(rid)) throw notFound('Source');
      const gone = new Set(input.remove ?? []);
      const add = input.add ?? [];
      const updated = new Map(add.filter((a) => a.id).map((a) => [a.id!, a]));
      if ([...updated.keys()].some((k) => gone.has(k)))
        throw badRequest('An entry cannot be both updated and removed.');
      list = [
        ...existing
          .filter((s) => !gone.has(s.id))
          .map(
            (s) =>
              updated.get(s.id) ?? {
                id: s.id,
                kind: s.kind,
                value: s.value,
                trust: s.trust,
                label: s.label ?? undefined,
                notes: s.notes ?? undefined,
                pollIntervalMin: s.pollIntervalMin,
                autoApprove: s.autoApprove,
              },
          ),
        ...add.filter((a) => !a.id || !byId.has(a.id)),
      ];
      if (list.length > MAX_SOURCES_PER_SPACE)
        throw badRequest(`An allowlist holds at most ${MAX_SOURCES_PER_SPACE} entries.`);
    }
    const keep = new Set<string>();
    const seen = new Set<string>();
    const now = new Date();
    for (const s of list) {
      let value: string;
      try {
        value = normalizeSourceValue(s.kind, s.value);
      } catch (e) {
        throw badRequest(`Invalid ${s.kind} source "${s.value}": ${(e as Error).message}`);
      }
      if (s.autoApprove && !AUTO_APPROVE_KINDS.includes(s.kind))
        throw badRequest(
          `autoApprove applies to feeds (rss, atom, arxiv_query) only, not ${s.kind} ${value}.`,
        );
      const key = `${s.kind}\u0000${value}`;
      if (seen.has(key)) throw badRequest(`Duplicate source ${s.kind} ${value}.`);
      seen.add(key);
      const fields = {
        kind: s.kind,
        value,
        trust: s.trust,
        label: s.label ?? null,
        notes: s.notes ?? null,
        ...(s.pollIntervalMin ? { pollIntervalMin: s.pollIntervalMin } : {}),
        // Only feeds approve their items; any other kind (also one changed from a feed) is off.
        ...(!AUTO_APPROVE_KINDS.includes(s.kind)
          ? { autoApprove: false }
          : s.autoApprove !== undefined
            ? { autoApprove: s.autoApprove }
            : {}),
        updatedAt: now,
      };
      const old = s.id ? byId.get(s.id) : undefined;
      if (s.id && !old) throw notFound('Source');
      if (old) {
        keep.add(old.id);
        const before = fieldsSnapshot(old, SOURCE_FIELDS);
        if (
          JSON.stringify(before) ===
          JSON.stringify(fieldsSnapshot({ ...old, ...fields }, SOURCE_FIELDS))
        )
          continue;
        const [row] = await ctx.db
          .update(docSources)
          .set(fields)
          .where(eq(docSources.id, old.id))
          .returning();
        const after = fieldsSnapshot(row, SOURCE_FIELDS);
        if (JSON.stringify(before) !== JSON.stringify(after))
          await ctx.record({
            entity: 'doc_source',
            entityId: old.id,
            kind: 'update',
            summary: `Changed source ${value}`,
            showId: input.spaceId,
            teamId,
            before,
            after,
          });
      } else {
        const [row] = await ctx.db
          .insert(docSources)
          .values({
            id: newId('dsr'),
            spaceId: input.spaceId,
            teamId,
            approvedBy: ctx.actor.user.id,
            ...fields,
          })
          .returning();
        keep.add(row!.id);
        await ctx.record({
          entity: 'doc_source',
          entityId: row!.id,
          kind: 'create',
          summary: `Added source ${value}`,
          showId: input.spaceId,
          teamId,
          before: null,
          after: snapshot(row),
        });
      }
    }
    for (const old of existing)
      if (!keep.has(old.id)) {
        await ctx.db.delete(docSources).where(eq(docSources.id, old.id));
        await ctx.record({
          entity: 'doc_source',
          entityId: old.id,
          kind: 'delete',
          summary: `Removed source ${old.value}`,
          showId: input.spaceId,
          teamId,
          before: snapshot(old),
          after: null,
        });
      }
    host().publish(ctx, input.spaceId, { entity: 'doc_source', id: input.spaceId });
    const rows = await spaceSources(ctx.db, input.spaceId);
    return { sources: rows.map(toSourceInfo) };
  },
});
