// Study as host of the documents and knowledge modules: its spaces are their spaces, the wiki's
// document citations resolve through the documents module, its recordings (recordings.ts, which
// also hosts the media and transcripts modules) are the sources time-range citations cite, and
// exports go to a GitHub App push (or a local bare repository). Imported first by ops/index.ts, so both modules are configured
// before any op runs.

import {
  configureDocuments,
  type DocumentsHost,
  entryScope,
  liveTrust,
  reanchor,
} from '@nrvo/documents';
import { docSnapshots, documents } from '@nrvo/documents/schema';
import { type DbOrTx, jobs, newId, publish, scopeTopic, unavailable } from '@nrvo/kernel-pg';
import {
  configureKnowledge,
  type DocAnchor,
  type KnowledgeHost,
  SKILL_SECTIONS,
} from '@nrvo/knowledge';
import { rangeTexts, transcriptChangesSince } from '@nrvo/transcripts';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { STUDY_KINDS } from './contract.ts';
import { env } from './env.ts';
import { pushExportFor } from './github.ts';
import type { JobKind } from './kernel.ts';
import { STUDY_WIKI_DESCRIPTIONS } from './knowledgeDescriptions.ts';
import { recordingEnds, sourceInfos, untranscribedRecordings } from './recordings.ts';
import { spaces } from './schema.ts';
import { requireSpace, teamRole } from './scopes.ts';

/** Queue a background job for a space (the worker polls the queue). */
export async function enqueueJob(
  db: DbOrTx,
  job: { kind: JobKind; spaceId: string; payload: unknown; actorId: string | null },
): Promise<string> {
  const id = newId('job');
  await db.insert(jobs).values({
    id,
    kind: job.kind,
    showId: job.spaceId,
    payload: job.payload as Record<string, unknown>,
    actorId: job.actorId,
  });
  return id;
}

const invalidate = (spaceId: string, entity: string, id?: string) =>
  publish(scopeTopic('space', spaceId), { type: 'invalidate', entity, id });

export const studyDocumentsHost: DocumentsHost = {
  async requireSpace(ctx, spaceId, need) {
    const { space } = await requireSpace(ctx, spaceId, need);
    return { teamId: space.teamId };
  },
  publish(_ctx, spaceId, change) {
    invalidate(spaceId, change.entity, change.id);
  },
  notify(spaceId, documentId) {
    invalidate(spaceId, 'document', documentId);
  },
  async enqueue(db, job) {
    await enqueueJob(db, {
      kind: job.kind,
      spaceId: job.spaceId,
      payload: job.payload,
      actorId: job.actorId,
    });
  },
  async hasActiveDocumentJob(db, documentId) {
    const [row] = await db
      .select({ id: jobs.id })
      .from(jobs)
      .where(
        and(
          inArray(jobs.kind, ['doc_fetch', 'doc_extract']),
          inArray(jobs.status, ['queued', 'running']),
          sql`${jobs.payload}->>'documentId' = ${documentId}`,
        ),
      )
      .limit(1);
    return !!row;
  },
  async hasActiveFeedPoll(db, sourceId) {
    const [row] = await db
      .select({ id: jobs.id })
      .from(jobs)
      .where(
        and(
          eq(jobs.kind, 'feed_poll'),
          inArray(jobs.status, ['queued', 'running']),
          sql`${jobs.payload}->>'sourceId' = ${sourceId}`,
        ),
      )
      .limit(1);
    return !!row;
  },
  storageKey: (spaceId, documentId, snapshotId, ext) =>
    `spaces/${spaceId}/documents/${documentId}/${snapshotId}.${ext}`,
  approvalPolicy: agentApproval,
};

/**
 * Study's approval rule for an agent's (MCP) proposal: approved at once only when a primary or
 * reputable `domain` entry names the URL explicitly — the entry's own host (example.com or
 * www.example.com, any path), any subdomain of a `*.example.com` entry, or a page under a path
 * entry (github.com/anthropics/…). A subdomain of a plain entry (docs.example.com under
 * example.com) waits for a person: an entry for a shared host must not let agents approve every
 * site hosted under it. Proposals from the web app (a person) and feeds keep the module's
 * default (any match at primary/reputable trust; feeds their own rule).
 */
async function agentApproval(
  _ctx: Parameters<NonNullable<DocumentsHost['approvalPolicy']>>[0],
  c: Parameters<NonNullable<DocumentsHost['approvalPolicy']>>[1],
): Promise<'approved' | 'proposed' | undefined> {
  if (c.via !== 'mcp') return undefined;
  const explicit = c.sources.some((s) => {
    if (s.kind !== 'domain' || (s.trust !== 'primary' && s.trust !== 'reputable')) return false;
    const scope = entryScope(c.url, s.value);
    return scope === 'domain' || scope === 'path';
  });
  return explicit ? 'approved' : 'proposed';
}

/** Not approved (proposed, rejected or withdrawn): its quotes are no evidence. */
const withdrawnAnchor = (meta: Omit<DocAnchor, 'status' | 'snapshotId' | 'sectionPath'>) =>
  ({ status: 'withdrawn', snapshotId: null, sectionPath: null, ...meta }) as const;

const noAnchor = {
  snapshotId: null,
  sectionPath: null,
  title: null,
  url: null,
  trust: null,
  changedAt: null,
} as const;

export const studyKnowledgeHost: KnowledgeHost = {
  async teamSpaces(db, teamId) {
    return (await db.select({ id: spaces.id }).from(spaces).where(eq(spaces.teamId, teamId))).map(
      (r) => r.id,
    );
  },

  async readableSpaces(ctx, teamId) {
    // Space access follows the team role: a member reads every space of the team.
    if (!(await teamRole(ctx, teamId))) return [];
    return this.teamSpaces(ctx.db, teamId);
  },

  async lockSpace(db, spaceId) {
    const rows = await db.execute(
      sql`select 1 from study.spaces where id = ${spaceId} for key share`,
    );
    return rows.length > 0;
  },

  async spaceTeam(db, spaceId) {
    const [s] = await db
      .select({ teamId: spaces.teamId })
      .from(spaces)
      .where(eq(spaces.id, spaceId));
    return s?.teamId ?? null;
  },

  async space(ctx, spaceId) {
    const [s] = await ctx.db
      .select({
        id: spaces.id,
        name: spaces.name,
        code: spaces.code,
        pluginName: spaces.exportPluginName,
        pluginLicense: spaces.exportLicense,
        pluginAuthor: spaces.exportAuthor,
        pluginRepo: spaces.exportRepo,
      })
      .from(spaces)
      .where(eq(spaces.id, spaceId));
    return s ?? null;
  },

  // Recordings (talks, lectures) are the time-ranged sources pages cite: `[label](@rec_…:t-to)`.
  async spaceSources(ctx, spaceIds) {
    return (await sourceInfos(ctx.db, { spaceIds })).map(({ teamId: _, ...s }) => s);
  },
  async readableSources(ctx, teamId, ids) {
    if (!(await teamRole(ctx, teamId))) return [];
    return (await sourceInfos(ctx.db, { ids }))
      .filter((s) => s.teamId === teamId)
      .map(({ teamId: _, ...s }) => s);
  },
  async sourceEnds(ctx, teamId, ids) {
    const readable = (await this.readableSources(ctx, teamId, ids)).map((s) => s.id);
    return recordingEnds(ctx.db, readable);
  },
  // Recordings have no episode numbers, so there are no `@CODE-12:` short refs.
  sourceRefs: async () => new Map(),
  async sourceText(ctx, teamId, ranges) {
    const ids = [...new Set(ranges.map((r) => r.sourceId))];
    const readable = new Set((await this.readableSources(ctx, teamId, ids)).map((s) => s.id));
    return rangeTexts(
      ctx.db,
      ranges
        .filter((r) => readable.has(r.sourceId))
        .map((r) => ({ i: r.i, sessionId: r.sourceId, startSec: r.startSec, endSec: r.endSec })),
    );
  },
  // Study logs no topics or events on recordings.
  taggedMoments: async () => ({ moments: [], untagged: new Set() }),

  storage: {
    require() {
      throw unavailable('Wiki uploads are not available in Study yet.');
    },
    head: async () => null,
    getBytes: async () => null,
    delete: async () => {},
    uploadKey: (wiki, uploadId) =>
      'showId' in wiki
        ? `spaces/${wiki.showId}/wiki/${uploadId}`
        : `teams/${wiki.teamId}/wiki/${uploadId}`,
    uploadUrl: (uploadId) => `${env.publicUrl}/api/wiki-uploads/${uploadId}`,
    maxBytes: 0,
    urlTtlSec: 0,
  },

  publicUrl: () => env.publicUrl,
  transcriptChanges: (db, ids, since) => transcriptChangesSince(db, ids, since),

  async documentStates(db, spaceId, ids) {
    if (!ids.length) return new Map();
    const rows = await db
      .select({
        id: documents.id,
        status: documents.status,
        title: documents.title,
        url: documents.url,
        decidedAt: documents.decidedAt,
        changedAt: docSnapshots.fetchedAt,
      })
      .from(documents)
      .leftJoin(docSnapshots, eq(docSnapshots.id, documents.latestSnapshotId))
      .where(and(eq(documents.spaceId, spaceId), inArray(documents.id, ids)));
    return new Map(rows.map(({ id, ...d }) => [id, d]));
  },

  async docAnchors(db, spaceId, refs): Promise<DocAnchor[]> {
    const ids = [...new Set(refs.map((r) => r.docId))];
    const rows = ids.length
      ? await db
          .select({
            id: documents.id,
            spaceId: documents.spaceId,
            title: documents.title,
            url: documents.url,
            sourceId: documents.sourceId,
            trust: documents.trust,
            status: documents.status,
            latest: documents.latestSnapshotId,
            fetchedAt: docSnapshots.fetchedAt,
            hasText: sql<boolean>`${docSnapshots.text} is not null`,
          })
          .from(documents)
          .leftJoin(docSnapshots, eq(docSnapshots.id, documents.latestSnapshotId))
          .where(and(eq(documents.spaceId, spaceId), inArray(documents.id, ids)))
      : [];
    const byId = new Map(rows.map((r) => [r.id, r]));
    // The tier its allowlist entry has now (sources.save may have changed or removed it).
    const trust = await liveTrust(db, rows);
    const out: DocAnchor[] = [];
    for (const ref of refs) {
      const d = byId.get(ref.docId);
      if (!d) {
        out.push({ status: 'unknown_document', ...noAnchor });
        continue;
      }
      const meta = {
        title: d.title,
        url: d.url,
        trust: trust.get(d.id) ?? null,
        changedAt: d.fetchedAt ?? null,
      };
      if (d.status !== 'approved') {
        out.push(withdrawnAnchor(meta));
        continue;
      }
      if (!d.latest || !d.hasText) {
        out.push({ status: 'no_text', snapshotId: null, sectionPath: null, ...meta });
        continue;
      }
      const { status, match } = await reanchor(
        db,
        {
          exact: ref.exact,
          prefix: ref.prefix,
          suffix: ref.suffix,
          sectionPath: ref.sectionPath ?? null,
          snapshotId: ref.snapshotId ?? undefined,
        },
        d.latest,
      );
      out.push({
        status,
        snapshotId: d.latest,
        sectionPath: match?.sectionPath ?? null,
        ...meta,
      });
    }
    return out;
  },

  untranscribedSources: (db, spaceId, ids) => untranscribedRecordings(db, spaceId, ids),
  pushExport: (spaceId, release) => pushExportFor(spaceId, release),

  async enqueueExport(db, job) {
    return enqueueJob(db, {
      kind: 'knowledge_export',
      spaceId: job.spaceId,
      payload: job,
      actorId: job.actorId,
    });
  },
};

/** Study's knowledge configuration: its page kinds, their sections and the research extensions. */
export const STUDY_KNOWLEDGE_CONFIG = {
  scopes: { team: 'team', space: 'space', source: 'recording' },
  labels: { space: 'space', source: 'recording' },
  kinds: STUDY_KINDS,
  layout: {
    practice: ['Summary', 'Claims'],
    pattern: ['Summary', 'Claims'],
    risk: ['Summary', 'Claims'],
    theme: ['Summary', 'Key claims', 'Disagreements', 'Gaps', 'Pages'],
    skill: SKILL_SECTIONS,
    agent: SKILL_SECTIONS,
  },
  extensions: {
    docCitations: true,
    claimKinds: ['practice', 'pattern', 'risk'],
    skillKinds: { skill: 'skill', agent: 'agent' },
    themeKind: 'theme',
    sourceKind: 'source',
  },
  // The wiki_* tool descriptions in Study's words (AutoLogger keeps the module's).
  descriptions: STUDY_WIKI_DESCRIPTIONS,
  // Source pages describe recordings and their transcripts on purpose (#476).
  toolWords: false,
} as const;

configureDocuments(studyDocumentsHost);
configureKnowledge(studyKnowledgeHost, STUDY_KNOWLEDGE_CONFIG);
