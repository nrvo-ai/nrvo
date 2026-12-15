// Running a variant's migrations: drizzle's migrator under a Postgres advisory lock, and the
// "what is still pending" check a worker waits on (only the API applies migrations). The variant
// owns its migrations folder and lock key; this is the mechanics every variant shares.

import { readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import { db } from './db.ts';

export type MigrationJournal = { entries: { tag: string; when: number }[] };

/**
 * Apply pending migrations from `folder`. Drizzle's migrator takes no lock (it reads the last
 * applied migration outside its transaction), so two processes migrating at once — API replicas
 * booting together, or the API plus `npm run db:migrate` — would both apply the same set. A
 * session-level advisory lock (`lockKey`, unique per variant) on a dedicated single connection
 * makes the second run wait and then find nothing pending.
 */
export async function runMigrationsLocked(
  databaseUrl: string,
  opts: { folder: string; lockKey: number },
): Promise<void> {
  const conn = postgres(databaseUrl, { max: 1, onnotice: () => {} });
  try {
    await conn`select pg_advisory_lock(${opts.lockKey})`;
    try {
      await migrate(drizzle(conn), { migrationsFolder: opts.folder });
    } finally {
      await conn`select pg_advisory_unlock(${opts.lockKey})`;
    }
  } finally {
    await conn.end();
  }
}

/** The drizzle-kit journal (`meta/_journal.json`) of a migrations folder. */
export const readMigrationJournal = (folder: string): MigrationJournal =>
  JSON.parse(readFileSync(`${folder}/meta/_journal.json`, 'utf8')) as MigrationJournal;

/**
 * Tags of the migrations in the journal that the database (the kernel's `db`) has not applied
 * yet. Uses drizzle's own rule: a migration is applied when the newest
 * `drizzle.__drizzle_migrations.created_at` is at least its journal `when`. Reads the kernel's
 * database handle: call it after the app has configured the kernel (`configureKernel`, which an
 * app's db client module does on import).
 */
export async function pendingMigrations(journal: MigrationJournal): Promise<string[]> {
  const [table] = await db.execute<{ name: string | null }>(
    sql`select to_regclass('drizzle.__drizzle_migrations')::text as name`,
  );
  let last = -1;
  if (table?.name) {
    const [row] = await db.execute<{ last: string | null }>(
      sql`select max(created_at) as last from drizzle.__drizzle_migrations`,
    );
    last = Number(row?.last ?? -1);
  }
  return journal.entries.filter((e) => e.when > last).map((e) => e.tag);
}

/**
 * Block until `pending()` is empty, logging what is still missing when it changes (a worker can
 * start before the API has applied the migrations its build ships).
 */
export async function waitForMigrations(
  pending: () => Promise<string[]>,
  retryMs = 2000,
): Promise<void> {
  let said = '';
  for (;;) {
    const left = await pending().catch((e: unknown) => [
      `(database unreachable: ${e instanceof Error ? e.message : String(e)})`,
    ]);
    if (left.length === 0) return;
    const line = `waiting for migrations (the API applies them): ${left.at(-1)}${left.length > 1 ? ` and ${left.length - 1} more` : ''}`;
    if (line !== said) console.log(line);
    said = line;
    await sleep(retryMs);
  }
}
