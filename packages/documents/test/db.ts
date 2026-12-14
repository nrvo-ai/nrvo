// Database setup for the documents ops tests: real Postgres (TEST_DATABASE_URL), the kernel's
// tables from the reference variant's migrations (read as SQL files, nothing imported from it),
// then the module's own migrations; the kernel configured with only the documents ops; and a
// fake host with spaces whose access is set per test.

import { fileURLToPath } from 'node:url';
import {
  type Actor,
  type Ctx,
  changes,
  configureKernel,
  type DbOrTx,
  forbidden,
  notFound,
  type ScopeCtx,
  users,
} from '@nrvo/kernel-pg';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import { configureDocuments } from '../src/config.ts';
import { documentOpInputs } from '../src/contract/ops.ts';
import type { DocumentJob, DocumentsHost } from '../src/host.ts';
import { migrateDocuments } from '../src/migrate.ts';
import * as documentsSchema from '../src/schema.ts';
import { fakeResolver, fixtureOnly } from './server.ts';

export const TEST_DATABASE_URL =
  process.env.TEST_DATABASE_URL ??
  'postgres://autologger:autologger@localhost:54329/autologger_test';

/** The kernel tables come from the reference variant's migrations folder (SQL files only). */
const VARIANT_MIGRATIONS = fileURLToPath(
  new URL('../../../apps/autologger/server/drizzle', import.meta.url),
);

export const sqlClient = postgres(TEST_DATABASE_URL, { max: 4, onnotice: () => {} });
export const db = drizzle(sqlClient, {
  schema: { ...documentsSchema, users, changes },
  casing: 'snake_case',
});

type Level = 'read' | 'write' | 'manage';
const RANK: Record<Level, number> = { read: 1, write: 2, manage: 3 };

/** spaceId → { teamId, userId → access }. */
export const spaces = new Map<string, { teamId: string; access: Map<string, Level> }>();
export const queued: DocumentJob[] = [];
export const published: { spaceId: string; entity: string; id: string }[] = [];

export const host: DocumentsHost = {
  async requireSpace(ctx: ScopeCtx, spaceId, need) {
    const space = spaces.get(spaceId);
    const have = space?.access.get(ctx.actor.user.id);
    if (!space || !have) throw notFound('Space');
    if (RANK[have] < RANK[need]) throw forbidden('You do not have access to do this.');
    return { teamId: space.teamId };
  },
  publish(_ctx: Ctx, spaceId, change) {
    published.push({ spaceId, ...change });
  },
  notify(spaceId, documentId) {
    published.push({ spaceId, entity: 'document', id: documentId });
  },
  async enqueue(_db: DbOrTx, job) {
    queued.push(job);
  },
  async hasActiveDocumentJob(_db: DbOrTx, documentId) {
    return queued.some(
      (j) =>
        (j.kind === 'doc_fetch' || j.kind === 'doc_extract') && j.payload.documentId === documentId,
    );
  },
  async hasActiveFeedPoll(_db: DbOrTx, sourceId) {
    return queued.some((j) => j.kind === 'feed_poll' && j.payload.sourceId === sourceId);
  },
  storageKey: (spaceId, documentId, snapshotId, ext) =>
    `spaces/${spaceId}/documents/${documentId}/${snapshotId}.${ext}`,
};

let ready: Promise<void> | null = null;

export function setupDb(): Promise<void> {
  ready ??= (async () => {
    const conn = postgres(TEST_DATABASE_URL, { max: 1, onnotice: () => {} });
    try {
      await migrate(drizzle(conn), { migrationsFolder: VARIANT_MIGRATIONS });
      await migrateDocuments(conn);
    } finally {
      await conn.end();
    }
    configureKernel({ db: db as never, sqlClient, opInputs: documentOpInputs });
    configureDocuments(host, () => ({ resolver: fakeResolver(), allowAddress: fixtureOnly }));
    await import('../src/ops/documents.ts');
  })();
  return ready;
}

export async function resetDb(): Promise<void> {
  await db.execute(
    sql`truncate documents.doc_sources, documents.documents, documents.doc_snapshots, documents.doc_sections, documents.feed_items, documents.host_requests, kernel.changes cascade`,
  );
  await db.execute(
    sql`insert into kernel.teams (id, name) values ('team_docs', 'Docs team') on conflict do nothing`,
  );
  spaces.clear();
  queued.length = 0;
  published.length = 0;
}

let n = 0;
export async function makeActor(via: Actor['via'] = 'web'): Promise<Actor> {
  n++;
  const id = `usr_doc_${Date.now()}_${n}`;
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

export function grant(spaceId: string, actor: Actor, level: Level, teamId = 'team_docs'): void {
  const space = spaces.get(spaceId) ?? { teamId, access: new Map() };
  space.access.set(actor.user.id, level);
  spaces.set(spaceId, space);
}
