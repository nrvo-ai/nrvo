// The durable outbox. An op in a scoped object calls `enqueue` inside its transaction; once the
// op commits, the object delivers its due messages oldest first through its `deliver` (an RPC to
// the receiving object, which must be idempotent). A failed delivery is retried with backoff:
// after an op, from the object's alarm, never dropped. The first undelivered message holds back
// the ones after it, so a receiver sees them in order.

import { type Db, newId } from '@nrvo/kernel';
import { asc, eq, sql } from 'drizzle-orm';
import { outbox } from './outboxSchema.ts';

export { outbox };

/** Queue a message in the current op's transaction: sent only if the op commits. */
export async function enqueue(db: Db, msg: { kind: string; payload: unknown }): Promise<void> {
  const now = Date.now();
  await db.insert(outbox).values({
    id: newId('obx'),
    kind: msg.kind,
    payload: JSON.stringify(msg.payload ?? null),
    attempts: 0,
    nextAt: now,
    createdAt: now,
  });
}

/** The wait before the next try after `attempts` failures: 2^attempts s, at most 10 minutes. */
export const backoffMs = (attempts: number): number =>
  Math.min(2 ** attempts * 1000, 10 * 60 * 1000);

const BATCH = 50;

/**
 * Deliver due messages in order until one fails or none is due. Returns the time the next
 * message is due (to set the alarm for), or null when the outbox is empty.
 */
export async function drainOutbox(
  db: Db,
  deliver: (kind: string, payload: unknown) => Promise<void>,
): Promise<number | null> {
  for (;;) {
    const rows = await db
      .select()
      .from(outbox)
      .orderBy(asc(outbox.createdAt), asc(sql`rowid`))
      .limit(BATCH);
    if (!rows.length) return null;
    for (const row of rows) {
      const now = Date.now();
      if (row.nextAt > now) return row.nextAt;
      try {
        await deliver(row.kind, JSON.parse(row.payload));
      } catch {
        const attempts = row.attempts + 1;
        const nextAt = now + backoffMs(row.attempts + 1);
        console.warn(`outbox: delivering ${row.kind} failed (attempt ${attempts})`);
        await db.update(outbox).set({ attempts, nextAt }).where(eq(outbox.id, row.id));
        return nextAt;
      }
      await db.delete(outbox).where(eq(outbox.id, row.id));
    }
  }
}
