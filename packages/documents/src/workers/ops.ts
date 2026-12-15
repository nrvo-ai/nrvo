// The documents.* and sources.* ops on Workers: the Postgres module's ops (../ops/documents.ts),
// same names, inputs, outputs and descriptions, run in the space's Durable Object. An op given a
// space id runs in that space's object; one given a document or source id runs where the id says
// (ids are scoped to their space). Registered when the app imports `@nrvo/documents/workers`.

import {
  badRequest,
  type Ctx,
  conflict,
  defineOp,
  homeOfId,
  notFound,
  type ObjectRef,
  snapshot,
} from '@nrvo/kernel';
import { and, asc, count, desc, eq, isNull, or, type SQL, type SQLWrapper, sql } from 'drizzle-orm';
import { MAX_SOURCES_PER_SPACE } from '../contract/ops.ts';
import type { DocumentStatus } from '../contract/types.ts';
import {
  DOCUMENT_DECISION_FIELDS,
  DOCUMENT_TRIAGE_FIELDS,
  fieldsSnapshot,
  SOURCE_FIELDS,
} from './changes.ts';
import { documentsHost } from './config.ts';
import {
  AUTO_APPROVE_KINDS,
  bestDomainSource,
  type DocumentRow,
  defaultApproval,
  insertDocument,
  normalizeSourceValue,
  POLLED_KINDS,
  spaceRef,
  spaceScopedId,
  spaceSources,
  toDocumentInfos,
  toSourceInfo,
} from './documents.ts';
import { docSources, documents } from './schema.ts';
import { hostOf, normalizeUrl } from './urls.ts';

/** The space object an id of the module names; a malformed or foreign id is not found. */
export function spaceHomeOf(id: string): ObjectRef {
  const home = homeOfId(id);
  if (home?.kind !== 'space') throw notFound('Not found');
  return home;
}

/** Case-insensitive LIKE with `\\` as the escape character (likeLiteral). */
const likeCi = (col: SQLWrapper, pattern: string): SQL =>
  sql`lower(${col}) like lower(${pattern}) escape '\\'`;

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
    await host().startJob(ctx, { kind: 'doc_fetch', spaceId: doc.spaceId, documentId: doc.id });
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
  home: ({ spaceId }) => spaceRef(spaceId),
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
        await host().startJob(ctx, { kind: 'doc_fetch', spaceId: row.spaceId, documentId: row.id });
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
  home: ({ documentId }) => spaceHomeOf(documentId),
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
  home: ({ documentId }) => spaceHomeOf(documentId),
  async run(ctx, input) {
    const doc = await loadDocument(ctx, input.documentId, 'write');
    if (doc.status !== 'approved')
      throw badRequest(`Only approved documents are fetched; this one is ${doc.status}.`);
    if (await host().hasActiveJob(ctx, { kinds: ['doc_fetch', 'doc_extract'], documentId: doc.id }))
      throw conflict('A fetch or extraction of this document is already queued or running.');
    await host().startJob(ctx, { kind: 'doc_fetch', spaceId: doc.spaceId, documentId: doc.id });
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
  home: ({ documentId }) => spaceHomeOf(documentId),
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
  home: ({ documentId }) => spaceHomeOf(documentId),
  run: (ctx, input) => decide(ctx, input.documentId, 'rejected', input.note),
});

defineOp({
  name: 'documents.withdraw',
  description:
    'Withdraw an approved document (space owner/admin, web app only) with a note saying why — it turned out unreliable, off-topic or superseded. It is never fetched again, documents.find leaves it out, and only owners/admins can still read it. ' +
    'Wiki citations of it stop counting as evidence: wiki.lint reports them (study.docCitations status "withdrawn"), every skill or agent page citing a claim that cites it gets a versions issue (approving does not clear it) that blocks export until that citation is replaced, and a claim left without enough support is also weak. Bad request unless the document is approved. Recorded in the change log; undoing it approves the document again.',
  kind: 'write',
  surfaces: HUMAN_ONLY,
  home: ({ documentId }) => spaceHomeOf(documentId),
  run: (ctx, input) => decide(ctx, input.documentId, 'withdrawn', input.note),
});

defineOp({
  name: 'documents.list',
  description:
    "List a space's documents, newest first: id, url, title, status (proposed/approved/rejected/withdrawn — withdrawn: approved once, then taken back by a person; never cite it), trust: the tier it counts at now, the higher of its own allowlist entry (while that still covers its URL) and the best domain entry covering its URL (null when none does), latestSnapshotId (null until fetched), lastFetchedAt and fetchError, and the triage (documents.note: triageNote, triageTopic, triageVerdict). Filter by status, by `verdict` (relevant, maybe, off-topic, or none for documents without one) or by `query` (case-insensitive, in title or URL); page with limit/offset (total = all matches).",
  kind: 'read',
  surfaces: WRITE_SURFACES,
  home: ({ spaceId }) => spaceRef(spaceId),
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
            likeCi(documents.title, likeLiteral(input.query)),
            likeCi(documents.url, likeLiteral(input.query)),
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
  name: 'sources.list',
  description:
    'A space\'s allowlist: what it trusts. kind "domain" (value: a domain such as anthropic.com — pages there and on its subdomains may be fetched; *.anthropic.com says "every subdomain" explicitly; a path entry such as github.com/anthropics covers only pages under that path on that host (its port, case-sensitive path) — and matching pages are approved at once when trust is primary or reputable, within the variant\'s approval rule), "rss"/"atom" (a feed URL), "arxiv_query" (an arXiv API search such as cat:cs.CR AND abs:"prompt injection") "changelog" (one page re-fetched on every poll) or "youtube_channel" (a YouTube channel id or URL: the variant\'s recording imports from it are approved at once at primary or reputable trust; never polled here); trust "primary" (the vendor\'s own docs and research), "reputable" (peer-reviewed, standards bodies, major labs) or "community". Feeds are polled every pollIntervalMin minutes (at least 15; lastPolledAt, pollError). A feed\'s new items become documents that wait as "proposed" for a person, unless the feed has autoApprove: true (set by a person in the web app; rss, atom and arxiv_query only): then items of a primary or reputable feed whose URL a domain entry covers are approved at once (a domain entry alone never approves a feed\'s items). At most 200 entries. Only owners/admins change it, in the web app.',
  kind: 'read',
  surfaces: WRITE_SURFACES,
  home: ({ spaceId }) => spaceRef(spaceId),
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
  home: ({ sourceId }) => spaceHomeOf(sourceId),
  async run(ctx, input) {
    // One op transaction at a time per space object: two calls cannot both pass the checks below.
    const [source] = await ctx.db
      .select()
      .from(docSources)
      .where(eq(docSources.id, input.sourceId));
    if (!source) throw notFound('Source');
    await host().requireSpace(ctx, source.spaceId, 'write');
    if (!POLLED_KINDS.includes(source.kind))
      throw badRequest(`Only feeds are polled; this entry is a ${source.kind} entry.`);
    if (await host().hasActiveJob(ctx, { kinds: ['feed_poll'], sourceId: source.id }))
      throw conflict('A poll of this feed is already queued or running.');
    if (
      source.lastPolledAt &&
      Date.now() - source.lastPolledAt.getTime() < POLL_COOLDOWN_SEC * 1000
    )
      throw conflict(
        `This feed was polled less than ${POLL_COOLDOWN_SEC} s ago (at ${source.lastPolledAt.toISOString()}); try again after that.`,
      );
    await host().startJob(ctx, { kind: 'feed_poll', spaceId: source.spaceId, sourceId: source.id });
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
  home: ({ spaceId }) => spaceRef(spaceId),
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
            id: spaceScopedId('dsr', input.spaceId),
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
