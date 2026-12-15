// A per-host request spacer shared by every space and every worker process: a transaction-level
// advisory lock per host serializes callers, and `documents.host_requests` remembers when the
// last request went out (database clock, so worker clocks don't matter). A caller waits — holding
// the lock, so the next one queues behind it — until the interval has passed, then stamps the row
// and goes. Used for the arXiv API, whose terms ask for at most one request every 3 seconds.

import { setTimeout as sleep } from 'node:timers/promises';
import { db } from '@nrvo/kernel-pg';
import { sql } from 'drizzle-orm';

export const ARXIV_API_HOST = 'export.arxiv.org';

/** Wait for this process's turn to send one request to `host`, at least `intervalMs` apart. */
export async function waitForHostSlot(host: string, intervalMs: number): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`documents:host:${host}`}))`);
    const rows = (await tx.execute(
      sql`select (extract(epoch from (clock_timestamp() - last_request_at)) * 1000)::float8 as ago
          from documents.host_requests where host = ${host}`,
    )) as unknown as { ago: number }[];
    const ago = rows[0]?.ago;
    if (ago !== undefined && ago < intervalMs) await sleep(intervalMs - ago);
    await tx.execute(
      sql`insert into documents.host_requests (host, last_request_at) values (${host}, clock_timestamp())
          on conflict (host) do update set last_request_at = excluded.last_request_at`,
    );
  });
}
