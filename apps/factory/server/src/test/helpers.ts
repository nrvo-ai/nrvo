// Shared test helpers: sign-up, op calls, error codes and a clean database.

import { upsertUser } from '@nrvo/host-node';
import { type Actor, executeOp, type Surface } from '@nrvo/kernel-pg';
import { sql } from 'drizzle-orm';
import postgres from 'postgres';
import { db } from '../db.ts';
import { runMigrations } from '../migrate.ts';

export async function signUp(email: string, via: Actor['via'] = 'web'): Promise<Actor> {
  const u = await upsertUser({ email, name: email.split('@')[0]! });
  return {
    user: {
      id: u.id,
      email: u.email,
      name: u.name,
      isSuperadmin: u.isSuperadmin,
      status: u.status,
    },
    via,
    clientName: via === 'mcp' ? 'Test Agent' : null,
    tokenId: null,
    device: null,
  };
}

export const call = (
  actor: Actor,
  op: string,
  input: unknown,
  surface: Surface = 'web',
  // biome-ignore lint/suspicious/noExplicitAny: test helper over every op's output
): Promise<any> => executeOp(op as never, input, actor, surface);

export const codeOf = (p: Promise<unknown>) =>
  p.then(
    () => 'ok',
    (e: { code?: string }) => e.code ?? String(e),
  );

/** Create Factory's test database beside AutoLogger's when it is missing (CI has only one). */
export async function ensureDatabase(): Promise<void> {
  const url = new URL(process.env.FACTORY_DATABASE_URL!);
  const name = url.pathname.slice(1);
  url.pathname = '/postgres';
  const admin = postgres(url.toString(), { max: 1, onnotice: () => {} });
  try {
    const [row] = await admin`select 1 from pg_database where datname = ${name}`;
    if (!row) await admin.unsafe(`create database "${name.replace(/"/g, '')}"`);
  } finally {
    await admin.end();
  }
}

/** Create the database if missing, migrate it and empty every table. */
export async function resetDb(): Promise<void> {
  await ensureDatabase();
  await runMigrations();
  await db.execute(
    sql`truncate kernel.users, kernel.teams, kernel.jobs, kernel.changes, factory.personal_teams, factory.installations, factory.repos, factory.orchestrators, factory.cards, factory.leads, factory.messages, factory.issue_links, factory.pulls, factory.webhook_deliveries, factory.install_states restart identity cascade`,
  );
}
