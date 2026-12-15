// Study as the host of the knowledge module on Workers (@nrvo/knowledge/workers): space and team
// access, the space's record, the team object (its index and view) and, for Study's extensions,
// the documents of the same space object. Study's page kinds, layouts, extensions and op
// descriptions are Postgres Study's (apps/study/server/src/hosts.ts STUDY_KNOWLEDGE_CONFIG).
// Study has no recordings on Workers yet (plan 2b): no source functions, so every recording
// citation is an unknown recording, and no uploads (as on Postgres Study).

import { docSnapshots, documents, liveTrust, reanchor } from '@nrvo/documents/workers';
import { AppError, enqueue, type OpOutcome, routeOp } from '@nrvo/host';
import {
  type ChangeEntity,
  notFound,
  type ObjectRef,
  registerChangeEntity,
  unavailable,
} from '@nrvo/kernel';
import { SKILL_SECTIONS } from '@nrvo/knowledge/contract';
import {
  configureKnowledgeWorkers,
  type DocAnchor,
  type DocumentState,
  type IndexMessage,
  knowledgeChangeEntities,
  registerKnowledgeWorkerOps,
} from '@nrvo/knowledge/workers';
import { STUDY_KINDS } from '@nrvo/study-server/contract';
import { STUDY_WIKI_DESCRIPTIONS } from '@nrvo/study-server/knowledgeDescriptions';
import { and, eq, inArray } from 'drizzle-orm';
import type { Env } from './env.ts';
import { currentObject } from './objects/current.ts';
import { accountObject, spaceObject, teamObject } from './objects/stubs.ts';
import { routerEnv } from './router.ts';
import { spaces } from './schema/space.ts';
import { requireSpace, requireTeamWiki } from './scopes.ts';

/** The outbox message carrying a wiki index message to the space's team object. */
export const TEAM_INDEX_MESSAGE = 'wiki.team';

/** The outbox message running a wiki op in another object of the team (wiki.move). */
export const WIKI_OBJECT_MESSAGE = 'wiki.object';

/** What a `wiki.object` outbox message holds: internal op `name` to run in `to` as the system. */
export interface WikiObjectDelivery {
  to: ObjectRef;
  name: string;
  input: object;
}

/**
 * Run internal wiki op `name` as the system in object `to` (a space or team object of Study):
 * answers its output, throws its error with its code. A space the account's index does not know
 * is not found (no object is started for it).
 */
export async function runWikiElsewhere(
  env: Env,
  to: ObjectRef,
  name: string,
  input: object,
): Promise<unknown> {
  let out: OpOutcome;
  if (to.kind === 'team')
    out = (await teamObject(env, to.id).wikiSystem(to.id, name, input)) as OpOutcome;
  else {
    if (!(await accountObject(env).teamOfSpace(to.id))) throw notFound('Space');
    out = (await spaceObject(env, to.id).wikiSystem(to.id, name, input)) as OpOutcome;
  }
  if (!out.ok) throw new AppError(out.error.code, out.error.message);
  return out.data;
}

/** What a `wiki.team` outbox message holds. */
export interface TeamIndexDelivery {
  teamId: string;
  message: IndexMessage;
}

/** Study's knowledge configuration, as Postgres Study's. */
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
  descriptions: STUDY_WIKI_DESCRIPTIONS,
  // Source pages describe recordings and their transcripts on purpose (#476).
  toolWords: false,
} as const;

const noAnchor = {
  snapshotId: null,
  sectionPath: null,
  title: null,
  url: null,
  trust: null,
  changedAt: null,
} as const;

configureKnowledgeWorkers(
  {
    async requireSpace(ctx, spaceId, need) {
      const { space } = await requireSpace(ctx, spaceId, need);
      return { teamId: space.teamId };
    },
    requireTeamMember: (ctx, teamId) => requireTeamWiki(ctx, teamId),
    async space(ctx, spaceId) {
      const [s] = await ctx.db.select().from(spaces).where(eq(spaces.id, spaceId));
      return s
        ? {
            id: s.id,
            name: s.name,
            code: s.code,
            pluginName: s.exportPluginName,
            pluginLicense: s.exportLicense,
            pluginAuthor: s.exportAuthor,
            pluginRepo: s.exportRepo,
          }
        : null;
    },
    async teamOf(ctx) {
      const self = currentObject().self;
      if (self?.kind === 'team') return self.id;
      const [s] = await ctx.db.select({ teamId: spaces.teamId }).from(spaces).limit(1);
      if (!s) throw new Error('This space object holds no space.');
      return s.teamId;
    },
    objectCtx(actor) {
      const { db, role } = currentObject();
      return { actor, db, role };
    },
    readElsewhere(actor, name, input) {
      const { env } = currentObject();
      return routeOp(routerEnv(env), name, input, actor, actor.via === 'mcp' ? 'mcp' : 'web');
    },
    teamView: (teamId, q) => teamObject(currentObject().env, teamId).wikiView(teamId, q),
    wikiSystem: (to, name, input) => runWikiElsewhere(currentObject().env, to, name, input),
    async sendWiki(ctx, to, name, input) {
      const payload: WikiObjectDelivery = { to, name, input };
      await enqueue(ctx.db, { kind: WIKI_OBJECT_MESSAGE, payload });
    },
    async sendToTeam(ctx, message) {
      const [s] = await ctx.db.select({ teamId: spaces.teamId }).from(spaces).limit(1);
      if (!s) throw new Error('This space object holds no space.');
      const payload: TeamIndexDelivery = { teamId: s.teamId, message };
      await enqueue(ctx.db, { kind: TEAM_INDEX_MESSAGE, payload });
    },
    uploadsUnavailable: () => unavailable('Wiki uploads are not available in Study yet.'),

    // Each cited document's status and when its text last changed (wiki.get sourceChanges).
    async documentStates(ctx, spaceId, ids) {
      const out = new Map<string, DocumentState>();
      for (let i = 0; i < ids.length; i += 90)
        for (const { id, ...d } of await ctx.db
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
          .where(and(eq(documents.spaceId, spaceId), inArray(documents.id, ids.slice(i, i + 90)))))
          out.set(id, d);
      return out;
    },

    // The quotes of @doc: citations, found in the newest snapshot of the space's documents (as
    // Postgres Study's docAnchors).
    async docAnchors(ctx, spaceId, refs) {
      const ids = [...new Set(refs.map((r) => r.docId))];
      const rows = [];
      for (let i = 0; i < ids.length; i += 90)
        rows.push(
          ...(await ctx.db
            .select({
              id: documents.id,
              spaceId: documents.spaceId,
              title: documents.title,
              url: documents.url,
              sourceId: documents.sourceId,
              status: documents.status,
              latest: documents.latestSnapshotId,
              fetchedAt: docSnapshots.fetchedAt,
              chars: docSnapshots.chars,
            })
            .from(documents)
            .leftJoin(docSnapshots, eq(docSnapshots.id, documents.latestSnapshotId))
            .where(
              and(eq(documents.spaceId, spaceId), inArray(documents.id, ids.slice(i, i + 90))),
            )),
        );
      const byId = new Map(rows.map((r) => [r.id, r]));
      // The tier its allowlist entry has now (sources.save may have changed or removed it).
      const trust = await liveTrust(ctx.db, rows);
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
          out.push({ status: 'withdrawn', snapshotId: null, sectionPath: null, ...meta });
          continue;
        }
        if (!d.latest || d.chars == null) {
          out.push({ status: 'no_text', snapshotId: null, sectionPath: null, ...meta });
          continue;
        }
        const { status, match } = await reanchor(
          ctx.db,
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
  },
  STUDY_KNOWLEDGE_CONFIG,
);

registerKnowledgeWorkerOps();
for (const [name, def] of Object.entries(knowledgeChangeEntities))
  registerChangeEntity(name as ChangeEntity, def);
