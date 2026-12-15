import { fileURLToPath } from 'node:url';
import {
  type MigrationJournal,
  pendingMigrations as pendingIn,
  readMigrationJournal,
  runMigrationsLocked,
  waitForMigrations as waitFor,
} from '@nrvo/kernel-pg/migrate';
import { env } from '../env.ts';
import { sqlClient } from './client.ts';

const MIGRATIONS_FOLDER = fileURLToPath(new URL('../../drizzle', import.meta.url));

/** Fixed `pg_advisory_lock` key that serializes migration runs across processes. */
const MIGRATION_LOCK_KEY = 7_114_020_114;

/** Apply pending migrations under AutoLogger's advisory lock (see runMigrationsLocked). */
export async function runMigrations(databaseUrl: string = env.databaseUrl): Promise<void> {
  await runMigrationsLocked(databaseUrl, {
    folder: MIGRATIONS_FOLDER,
    lockKey: MIGRATION_LOCK_KEY,
  });
}

/** Tags of the migrations in AutoLogger's journal that the database has not applied yet. */
export async function pendingMigrations(
  journal: MigrationJournal = readMigrationJournal(MIGRATIONS_FOLDER),
): Promise<string[]> {
  return pendingIn(journal);
}

/**
 * Block until the API has applied every migration this build ships (only the API runs them; the
 * worker can start first, e.g. when `node --watch` restarts both after a merge).
 */
export async function waitForMigrations(retryMs = 2000): Promise<void> {
  await waitFor(() => pendingMigrations(), retryMs);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  await runMigrations();
  console.log('migrations applied');
  await sqlClient.end();
}
