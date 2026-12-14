// Database setup for the Study extension tests: real Postgres (TEST_DATABASE_URL), the kernel and
// knowledge tables from the reference variant's migrations (SQL files only, nothing imported from
// it), the kernel configured with the knowledge ops (Study page kinds) and the Study ops, and a
// fake "course" variant: spaces are courses, sources lectures, documents a map with snapshots.

import { fileURLToPath } from 'node:url';
import {
  type Actor,
  changes,
  configureKernel,
  defineOp,
  forbidden,
  notFound,
  registerChangeEntity,
  registerScopeKind,
  revertChange,
  users,
} from '@nrvo/kernel-pg';
import { eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import { z } from 'zod';
import { configureKnowledge, type KnowledgeConfig } from '../src/config.ts';
import {
  knowledgeOpInputsFor,
  SKILL_SECTIONS,
  studyKnowledgeOpInputs,
  wikiSearchOpInputs,
} from '../src/contract/index.ts';
import type { DocAnchor, DocAnchorRef, ExportJob, KnowledgeHost } from '../src/host.ts';
import * as schema from '../src/schema.ts';
import { wikiPageChangeEntity } from '../src/wiki.ts';

export const TEST_DATABASE_URL =
  process.env.TEST_DATABASE_URL ??
  'postgres://autologger:autologger@localhost:54329/autologger_test';
const VARIANT_MIGRATIONS = fileURLToPath(
  new URL('../../../apps/autologger/server/drizzle', import.meta.url),
);

export const sqlClient = postgres(TEST_DATABASE_URL, { max: 4, onnotice: () => {} });
export const db = drizzle(sqlClient, {
  schema: { ...schema, users, changes },
  casing: 'snake_case',
});

export const STUDY_KINDS = [
  'hub',
  'concept',
  'practice',
  'pattern',
  'risk',
  'decision',
  'source',
  'question',
  'theme',
  'skill',
  'agent',
] as const;

export const STUDY_CONFIG: Partial<KnowledgeConfig> = {
  scopes: { team: 'sTeam', space: 'sCourse', source: 'sLecture' },
  labels: { space: 'course', source: 'lecture' },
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
  toolWords: false,
};

type Level = 'read' | 'write' | 'manage';
const RANK: Record<Level, number> = { read: 1, write: 2, manage: 3 };

/** courseId → team and per-user access. */
export const courses = new Map<
  string,
  { teamId: string; name: string; access: Map<string, Level> }
>();
/** docId → its course, trust and snapshots (newest last). */
export const docs = new Map<
  string,
  {
    course: string;
    title: string;
    url: string;
    trust: 'primary' | 'reputable' | 'community';
    snapshots: { id: string; text: string; at: Date }[];
    /** Not approved any more (documents.withdraw): anchors as `withdrawn`. */
    withdrawn?: boolean;
    withdrawnAt?: Date;
  }
>();
export const queued: ExportJob[] = [];

/** A fake documents module: exact match, else a fuzzy match on the quote's first words. */
function anchor(ref: DocAnchorRef, course: string): DocAnchor {
  const d = docs.get(ref.docId);
  const none = {
    snapshotId: null,
    sectionPath: null,
    title: null,
    url: null,
    trust: null,
    changedAt: null,
  };
  if (!d || d.course !== course) return { status: 'unknown_document', ...none };
  const latest = d.snapshots.at(-1);
  const meta = { title: d.title, url: d.url, trust: d.trust, changedAt: latest?.at ?? null };
  if (d.withdrawn) return { status: 'withdrawn', snapshotId: null, sectionPath: null, ...meta };
  if (!latest) return { status: 'no_text', snapshotId: null, sectionPath: null, ...meta };
  const at = { snapshotId: latest.id, sectionPath: '1', ...meta };
  if (ref.exact && latest.text.includes(ref.exact)) return { status: 'same', ...at };
  const head = ref.exact.split(' ').slice(0, 3).join(' ');
  if (ref.exact && head && latest.text.includes(head)) return { status: 'changed', ...at };
  return { status: 'gone', ...at };
}

export let pushExport: KnowledgeHost['pushExport'];
export function setPushExport(fn: KnowledgeHost['pushExport']) {
  pushExport = fn;
}

const host = {
  teamSpaces: async (_db: unknown, teamId: string) =>
    [...courses].filter(([, c]) => c.teamId === teamId).map(([id]) => id),
  readableSpaces: async (ctx: { actor: Actor }, teamId: string) =>
    [...courses]
      .filter(([, c]) => c.teamId === teamId && c.access.has(ctx.actor.user.id))
      .map(([id]) => id),
  spaceTeam: async (_db: unknown, id: string) => courses.get(id)?.teamId ?? null,
  lockSpace: async (_db: unknown, id: string) => courses.has(id),
  space: async (_ctx: unknown, id: string) => {
    const c = courses.get(id);
    return c ? { id, name: c.name, code: 'C' } : null;
  },
  spaceSources: async () => [],
  readableSources: async () => [],
  sourceEnds: async () => new Map(),
  sourceRefs: async () => new Map(),
  sourceText: async () => new Map(),
  taggedMoments: async () => ({ moments: [], untagged: new Set<string>() }),
  storage: {
    require() {},
    head: async () => null,
    getBytes: async () => null,
    delete: async () => {},
    uploadKey: () => 'k',
    uploadUrl: () => 'u',
    maxBytes: 1,
    urlTtlSec: 1,
  },
  publicUrl: () => 'https://study.test',
  documentStates: async (_db: unknown, course: string, ids: string[]) =>
    new Map(
      ids.flatMap((id) => {
        const d = docs.get(id);
        return d && d.course === course
          ? [
              [
                id,
                {
                  status: d.withdrawn ? 'withdrawn' : 'approved',
                  title: d.title,
                  url: d.url,
                  changedAt: d.snapshots.at(-1)?.at ?? null,
                  decidedAt: d.withdrawnAt ?? null,
                },
              ] as const,
            ]
          : [];
      }),
    ),
  docAnchors: async (_db: unknown, spaceId: string, refs: DocAnchorRef[]) =>
    refs.map((r) => anchor(r, spaceId)),
  pushExport: (spaceId: string, release: Parameters<NonNullable<KnowledgeHost['pushExport']>>[1]) =>
    pushExport!(spaceId, release),
  enqueueExport: async (_db: unknown, job: ExportJob) => {
    queued.push(job);
    return `job_${queued.length}`;
  },
} as unknown as KnowledgeHost;

let ready: Promise<void> | null = null;

export function setupDb(): Promise<void> {
  ready ??= (async () => {
    const conn = postgres(TEST_DATABASE_URL, { max: 1, onnotice: () => {} });
    try {
      await migrate(drizzle(conn), { migrationsFolder: VARIANT_MIGRATIONS });
    } finally {
      await conn.end();
    }
    configureKernel({
      db: db as never,
      sqlClient,
      opInputs: {
        ...knowledgeOpInputsFor(STUDY_KINDS),
        ...studyKnowledgeOpInputs,
        ...wikiSearchOpInputs,
        'test.revert': z.object({ changeId: z.string() }),
      } as never,
    });
    const access = (spaceId: string, userId: string) => courses.get(spaceId)?.access.get(userId);
    registerScopeKind<{ id: string }>('sTeam', {
      label: 'Team',
      resolve: async (_ctx, id) => ({ teamId: id, parent: null, row: { id } }),
      access: async (ctx, { row }) =>
        [...courses.values()].some((c) => c.teamId === row.id && c.access.has(ctx.actor.user.id))
          ? 'write'
          : null,
    });
    registerScopeKind<{ id: string }>('sCourse', {
      label: 'Course',
      resolve: async (_ctx, id) => {
        const c = courses.get(id);
        return c
          ? { teamId: c.teamId, parent: { kind: 'sTeam', id: c.teamId }, row: { id } }
          : null;
      },
      access: async (ctx, { row }) => access(row.id, ctx.actor.user.id) ?? null,
    });
    registerScopeKind<{ id: string }>('sLecture', {
      label: 'Lecture',
      resolve: async () => null,
      access: async () => null,
    });
    configureKnowledge(host, STUDY_CONFIG);
    registerChangeEntity('wiki_page', wikiPageChangeEntity as never);
    await import('../src/ops/wiki.ts');
    await import('../src/ops/search.ts');
    const study = await import('../src/ops/study.ts');
    registerChangeEntity('wiki_gate_result', study.wikiGateResultChangeEntity as never);
    registerChangeEntity('wiki_approval', study.wikiApprovalChangeEntity as never);
    // What a variant's changes.revert does, minus its listing and access rules: undo one change.
    defineOp({
      name: 'test.revert' as never,
      description: 'test only',
      kind: 'write',
      surfaces: ['web', 'mcp'],
      async run(ctx, input) {
        const [c] = await ctx.db
          .select()
          .from(changes)
          .where(eq(changes.id, (input as { changeId: string }).changeId));
        if (!c) throw notFound('Change');
        return { undo: await revertChange(ctx, c) } as never;
      },
    });
  })();
  return ready;
}

export async function resetDb(): Promise<void> {
  await db.execute(sql`truncate knowledge.wiki_pages, kernel.changes cascade`);
  await db.execute(
    sql`insert into kernel.teams (id, name) values ('team_study', 'Study team') on conflict do nothing`,
  );
  courses.clear();
  docs.clear();
  queued.length = 0;
}

let n = 0;
export async function makeActor(via: Actor['via'] = 'web'): Promise<Actor> {
  n++;
  const id = `usr_kst_${Date.now()}_${n}`;
  const email = `${id}@example.test`;
  await db.insert(users).values({ id, email, name: id, status: 'active', isSuperadmin: false });
  return {
    user: { id, email, name: id, isSuperadmin: false, status: 'active' },
    via,
    clientName: via === 'mcp' ? 'Test Agent' : null,
    tokenId: null,
    device: null,
  };
}

export function grant(courseId: string, actor: Actor, level: Level, name = 'Claude Apps') {
  const c = courses.get(courseId) ?? { teamId: 'team_study', name, access: new Map() };
  c.access.set(actor.user.id, level);
  courses.set(courseId, c);
}

export { forbidden, notFound, RANK };
