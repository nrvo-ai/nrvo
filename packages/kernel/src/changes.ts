// The change log's entities and undo. Every content write records before/after snapshots
// (ctx.record, op.ts); a module registers each entity it records with the table it lives in,
// and undo restores `before` (or removes the row when it was a create) through the generic path
// below, or through the module's own `revert` when a row snapshot is not enough. Undo is itself
// recorded, so undoing an undo redoes it.

import type { Column } from 'drizzle-orm';
import { eq, getTableColumns, type SQL, sql } from 'drizzle-orm';
import type { SQLiteTable } from 'drizzle-orm/sqlite-core';
import { conflict } from './errors.ts';
import { type Ctx, snapshot } from './op.ts';
import type { ChangeEntity } from './register.ts';
import { type ChangeRow, changes } from './schema.ts';

// Loosely typed on purpose: undo works on any content table through its `id` column.
// biome-ignore lint/suspicious/noExplicitAny: generic over several tables
export type ChangeTable = SQLiteTable & { id: any };

/** `state` is whatever the caller of revertChange passes (e.g. work to batch per call). */
export interface ChangeEntityDef<State = unknown> {
  /** The table the entity's rows live in (by `id`). */
  table: ChangeTable;
  /** Deleted rows stay with `deletedAt` set; undo hides and reveals them. */
  softDelete?: boolean;
  /**
   * Changes to this entity snapshot only these columns (updates only), or some of them: undo
   * writes back the ones the change's snapshot holds, and refuses when they no longer match its
   * `after` (a write outside the change log moved them on), with `fieldsMovedMessage`.
   */
  fields?: string[];
  fieldsMovedMessage?: string;
  /** Keep derived rows (an index) in step with a row an undo wrote back. */
  reindex?: (db: Ctx['db'], row: Record<string, unknown>) => Promise<void>;
  /** Replaces the generic restore (returns the undo's change id). */
  revert?: (ctx: Ctx, c: ChangeRow, state: State) => Promise<string>;
  /** Before the generic restore: take locks, refuse with a conflict. */
  beforeRevert?: (ctx: Ctx, c: ChangeRow, state: State) => Promise<void>;
  /** After the generic restore was recorded: realtime messages, follow-up work. */
  afterRevert?: (
    ctx: Ctx,
    c: ChangeRow,
    restored: Record<string, unknown> | undefined,
    state: State,
  ) => Promise<void>;
}

// biome-ignore lint/suspicious/noExplicitAny: heterogeneous registry
const entities = new Map<string, ChangeEntityDef<any>>();

export function registerChangeEntity<State = unknown>(
  entity: ChangeEntity,
  def: ChangeEntityDef<State>,
): void {
  if (entities.has(entity)) throw new Error(`duplicate change entity ${entity}`);
  entities.set(entity, def);
}

export function changeEntity(entity: ChangeEntity): ChangeEntityDef {
  const def = entities.get(entity);
  if (!def) throw new Error(`unregistered change entity ${entity}`);
  return def;
}

// SQLite reports "UNIQUE constraint failed: table.col" (the Durable Object runtime may wrap it).
const isUniqueViolation = (e: unknown) =>
  /UNIQUE constraint failed/.test(
    `${(e as Error)?.message ?? ''} ${(e as { cause?: Error })?.cause?.message ?? ''}`,
  );

/**
 * Turn a JSON snapshot back into insertable values: timestamp columns (stored as integers, but
 * snapshotted as ISO strings or numbers) become Dates; generated columns are dropped. JSON
 * columns hold their value as is (drizzle serialises it on write).
 */
export function revive(table: SQLiteTable, snap: Record<string, unknown>): Record<string, unknown> {
  const cols = getTableColumns(table);
  const out: Record<string, unknown> = {};
  for (const [key, col] of Object.entries(cols)) {
    if (!(key in snap) || col.generated) continue;
    const v = snap[key];
    out[key] =
      col.columnType === 'SQLiteTimestamp' && (typeof v === 'string' || typeof v === 'number')
        ? new Date(v)
        : v;
  }
  return out;
}

export function pickFields(
  row: Record<string, unknown> | undefined,
  fields: string[] | undefined,
): Record<string, unknown> | undefined {
  return row && fields ? Object.fromEntries(fields.map((f) => [f, row[f]])) : row;
}

/**
 * True for a `changes` row that undoes a change newer than `than` and leaves the item back where
 * it was before that newer change, so it does not block undoing an older change. Follows the
 * `revert_of` chain to its root (the original, non-undo change): an odd number of undos (undo,
 * undo of a redo, …) puts the item back at the root's `before`; an even number (a redo) re-applies
 * the root, which still blocks. Every link but the live head is already undone.
 */
export function cancelsNewer(than: SQL | Column): SQL {
  return sql`exists (
    with recursive chain(id, revert_of, depth) as (
      select o.id, o.revert_of, 1 from ${changes} o where o.id = ${changes.revertOf}
      union all
      select p.id, p.revert_of, chain.depth + 1 from ${changes} p join chain on p.id = chain.revert_of
    )
    select 1 from chain join ${changes} root on root.id = chain.id
    where chain.revert_of is null and chain.depth % 2 = 1 and root.at > ${than}
  )`;
}

/**
 * Undo change `c`: restore the item to `c.before`, mark `c` undone and record the undo (same
 * scope, `revertOf` = c). Returns the undo's change id. Checks that `c` is the item's latest
 * change are the caller's (changes.revert / revertGroup).
 */
export async function revertChange<State = unknown>(
  ctx: Ctx,
  c: ChangeRow,
  state?: State,
): Promise<string> {
  const def = changeEntity(c.entity) as ChangeEntityDef<State | undefined>;
  if (def.revert) return def.revert(ctx, c, state);
  await def.beforeRevert?.(ctx, c, state);
  const { table, softDelete, reindex } = def;
  // A change may snapshot some of the entity's fields (one setting of several): only those count.
  const snap = (c.after ?? c.before ?? {}) as object;
  const some = def.fields?.filter((f) => f in snap);
  const fields = some?.length ? some : def.fields;
  const idCol = table.id;
  const [current] = (await ctx.db.select().from(table).where(eq(idCol, c.entityId))) as
    | Record<string, unknown>[]
    | [];
  // A soft-deleted row still exists in the table but not for users.
  const visible = Boolean(current) && !(softDelete && current?.deletedAt);
  let restored: Record<string, unknown> | undefined;
  try {
    if (c.kind === 'create') {
      if (visible && softDelete) {
        [restored] = (await ctx.db
          .update(table)
          .set({ deletedAt: new Date() })
          .where(eq(idCol, c.entityId))
          .returning()) as Record<string, unknown>[];
      } else if (visible) {
        await ctx.db.delete(table).where(eq(idCol, c.entityId));
      }
    } else if (c.kind === 'update') {
      if (!visible) throw conflict('That item no longer exists.');
      const after = c.after as Record<string, unknown>;
      if (fields?.some((f) => JSON.stringify(current?.[f]) !== JSON.stringify(after?.[f])))
        throw conflict(
          def.fieldsMovedMessage ??
            'These settings changed again since; this change can no longer be undone.',
        );
      [restored] = (await ctx.db
        .update(table)
        .set(revive(table, c.before as Record<string, unknown>))
        .where(eq(idCol, c.entityId))
        .returning()) as Record<string, unknown>[];
    } else if (softDelete && current) {
      if (visible) throw conflict('That item already exists again.');
      [restored] = (await ctx.db
        .update(table)
        .set({ ...revive(table, c.before as Record<string, unknown>), deletedAt: null })
        .where(eq(idCol, c.entityId))
        .returning()) as Record<string, unknown>[];
    } else {
      if (current) throw conflict('That item already exists again.');
      [restored] = (await ctx.db
        .insert(table)
        .values(revive(table, c.before as Record<string, unknown>))
        .returning()) as Record<string, unknown>[];
    }
  } catch (e) {
    if (isUniqueViolation(e)) {
      throw conflict(
        'Something with the same name exists now; rename or remove it, then undo again.',
      );
    }
    throw e;
  }
  if (restored && reindex) await reindex(ctx.db, restored);
  const revertId = await recordRevert(ctx, c, {
    before: snapshot(pickFields(current as Record<string, unknown> | undefined, fields)),
    after: snapshot(pickFields(restored, fields)),
  });
  await def.afterRevert?.(ctx, c, restored, state);
  return revertId;
}

/** Mark `c` undone and record its undo (the inverse kind, same scope); returns the undo's id. */
export async function recordRevert(
  ctx: Ctx,
  c: ChangeRow,
  snapshots: { before: unknown; after: unknown },
): Promise<string> {
  await ctx.db.update(changes).set({ revertedAt: new Date() }).where(eq(changes.id, c.id));
  return ctx.record({
    entity: c.entity,
    entityId: c.entityId,
    kind: c.kind === 'create' ? 'delete' : c.kind === 'delete' ? 'create' : 'update',
    summary: `Undid: ${c.summary}`,
    showId: c.showId,
    teamId: c.teamId,
    sessionId: c.sessionId,
    before: snapshots.before,
    after: snapshots.after,
    revertOf: c.id,
  });
}
