// The desk's authored data: exposures and notes. Each write runs in the desk object and records
// its change with before/after snapshots (undo: changes_revert), and tells the desk's clients.
// Entity ids are checked with the analysis service in `prepare` (the only I/O): an id it does not
// know is refused with the closest matches, and nothing unchecked is written.

import {
  type Actor,
  badRequest,
  type Ctx,
  defineOp,
  newScopedId,
  notFound,
  scopeTopic,
  snapshot,
  unavailable,
} from '@nrvo/kernel';
import { eq } from 'drizzle-orm';
import { AnalysisServiceError, analysisService, isWireId } from '../analysis/client.ts';
import type { EntityHit } from '../analysis/contract.ts';
import type { ChangeEntity, ExposureOut, NoteOut } from '../kernel.ts';
import { currentObject } from '../objects/current.ts';
import { type ExposureRow, exposures, type NoteRow, notes } from '../schema/desk.ts';
import { deskRef, preparing, requireDesk } from '../scopes.ts';

export const iso = (d: Date) => d.toISOString();

export const changed = (ctx: Ctx, deskId: string, entity: ChangeEntity, id: string) =>
  ctx.publish(scopeTopic('desk', deskId), { type: 'invalidate', entity, id });

/** How a change summary names an entity: its ticker, else its name, else its id. */
export const display = (hit: EntityHit | undefined, id: string) => hit?.ticker ?? hit?.name ?? id;

/** "ZIM → WMT (input_cost)". */
const exposureLabel = (from: string, to: string, kind: string) => `${from} → ${to} (${kind})`;

const describeHit = (h: EntityHit) => {
  const what = [h.ticker, h.name].filter(Boolean).join(', ');
  return what ? `${h.id} (${what})` : h.id;
};

/**
 * Check entity ids with the analysis service: each known id's hit (aliases followed: the hit's id
 * is the live one), or bad_request naming each unknown id with up to 3 closest entities. The
 * service unreachable or refusing is unavailable: nothing unchecked is written.
 */
export async function checkEntities(ids: string[]): Promise<Map<string, EntityHit>> {
  const service = analysisService(currentObject().env);
  const wanted = [...new Set(ids)];
  // Only the service failing is unavailable; any other error is a bug and propagates as one.
  const ask = async <T>(call: () => Promise<T>): Promise<T> => {
    try {
      return await call();
    } catch (e) {
      if (!(e instanceof AnalysisServiceError)) throw e;
      throw unavailable(
        `The analysis service could not check the entity ids, so nothing was written: ${e.message}`,
      );
    }
  };
  // One id per lookup: the service leaves unknown ids out and answers an alias with its live id,
  // so only a single-id answer says which id it was for.
  const found = await Promise.all(
    wanted.map(async (id) =>
      isWireId(id) ? ((await ask(() => service.entities({ ids: [id] })))[0] ?? null) : null,
    ),
  );
  const hits = new Map<string, EntityHit>();
  const unknown: string[] = [];
  for (const [i, id] of wanted.entries()) {
    const hit = found[i];
    if (hit) hits.set(id, hit);
    else unknown.push(id);
  }
  if (!unknown.length) return hits;
  const problems = await Promise.all(
    unknown.map(async (id) => {
      const near = await ask(() => service.entities({ q: id, limit: 3 }));
      return near.length
        ? `Unknown entity id ${id}; did you mean ${near.map(describeHit).join(', ')}?`
        : `Unknown entity id ${id}; no entity's ticker or name matches it.`;
    }),
  );
  throw badRequest(
    `${problems.join(' ')} Entity ids are the analysis service's own (e_…), never tickers.`,
  );
}

export const exposureOut = (deskId: string, r: ExposureRow): ExposureOut => ({
  id: r.id,
  deskId,
  fromId: r.fromId,
  toId: r.toId,
  kind: r.kind,
  effect: r.effect,
  strength: r.strength,
  citationDate: r.citationDate,
  citations: r.citations,
  note: r.note,
  createdAt: iso(r.createdAt),
  updatedAt: iso(r.updatedAt),
});

export const noteOut = (deskId: string, r: NoteRow): NoteOut => ({
  id: r.id,
  deskId,
  kind: r.kind,
  title: r.title,
  body: r.body,
  refs: r.refs,
  createdAt: iso(r.createdAt),
  updatedAt: iso(r.updatedAt),
});

async function exposureRow(ctx: Ctx, id: string): Promise<ExposureRow> {
  const [row] = await ctx.db.select().from(exposures).where(eq(exposures.id, id));
  if (!row) throw notFound('Exposure');
  return row;
}

defineOp({
  name: 'exposures.upsert',
  description:
    'Write an exposure: a directed link from one reference entity to another (fromId → toId), with its kind (supplier, customer, input_cost, competitor, holding, route, other), its effect on the "to" side (positive, negative, unknown), the strength you judge (0..1), the date its evidence speaks for (citationDate, YYYY-MM-DD) and its citations: SEC filing references { accession (e.g. 0000950170-23-012345), section, quote (copied exactly) } or quote anchors { anchor }. fromId and toId are entity ids of the analysis service (e_ followed by 16 letters and digits), never tickers: an id the service does not know (a ticker included) is refused with bad_request naming the closest entities, and an id the service merged into another is stored as the live id. Without id it creates an exposure; with id (from an earlier answer) it replaces that exposure\'s fields. Recorded in the desk\'s change log (changes_list) and undoable (changes_revert). Returns the exposure.',
  kind: 'write',
  surfaces: ['web', 'mcp'],
  home: ({ deskId }) => deskRef(deskId),
  async prepare(actor: Actor, input) {
    await requireDesk(preparing(actor), input.deskId, 'write');
    return checkEntities([input.fromId, input.toId]);
  },
  async run(ctx, input, hits) {
    await requireDesk(ctx, input.deskId, 'write');
    const from = hits.get(input.fromId)!;
    const to = hits.get(input.toId)!;
    if (from.id === to.id)
      throw badRequest(`An exposure links two different entities; both ends are ${from.id}.`);
    const values = {
      fromId: from.id,
      toId: to.id,
      kind: input.kind,
      effect: input.effect,
      strength: input.strength,
      citationDate: input.citationDate ?? null,
      citations: input.citations,
      note: input.note ?? '',
      updatedAt: new Date(),
    };
    const what = exposureLabel(display(from, from.id), display(to, to.id), input.kind);
    const common = { entity: 'exposure' as const, showId: null, teamId: input.deskId };
    let row: ExposureRow;
    if (input.id) {
      const before = await exposureRow(ctx, input.id);
      [row] = (await ctx.db
        .update(exposures)
        .set(values)
        .where(eq(exposures.id, input.id))
        .returning()) as [ExposureRow];
      await ctx.record({
        ...common,
        entityId: row.id,
        kind: 'update',
        summary: `Updated exposure ${what}`,
        before: snapshot(before),
        after: snapshot(row),
      });
    } else {
      [row] = (await ctx.db
        .insert(exposures)
        .values({ id: newScopedId('exp', deskRef(input.deskId)), ...values })
        .returning()) as [ExposureRow];
      await ctx.record({
        ...common,
        entityId: row.id,
        kind: 'create',
        summary: `Exposure ${what}`,
        after: snapshot(row),
      });
    }
    changed(ctx, input.deskId, 'exposure', row.id);
    return exposureOut(input.deskId, row);
  },
});

defineOp({
  name: 'exposures.delete',
  description:
    'Delete an exposure of the desk (id from exposures_upsert or changes_list). Recorded in the change log and undoable (changes_revert restores it).',
  kind: 'write',
  surfaces: ['web', 'mcp'],
  home: ({ deskId }) => deskRef(deskId),
  // Best effort: the summary names the ends by ticker when the service can say, else by id.
  async prepare(actor: Actor, input) {
    const scope = preparing(actor);
    await requireDesk(scope, input.deskId, 'write');
    const [row] = await scope.db.select().from(exposures).where(eq(exposures.id, input.id));
    if (!row) return new Map<string, EntityHit>();
    const service = analysisService(currentObject().env);
    const named = await Promise.all(
      [row.fromId, row.toId].map((id) =>
        service.entities({ ids: [id] }).then(
          (h) => [id, h[0]] as const,
          () => [id, undefined] as const,
        ),
      ),
    );
    return new Map(named.flatMap(([id, h]) => (h ? [[id, h] as const] : [])));
  },
  async run(ctx, input, hits) {
    await requireDesk(ctx, input.deskId, 'write');
    const before = await exposureRow(ctx, input.id);
    await ctx.db.delete(exposures).where(eq(exposures.id, input.id));
    const what = exposureLabel(
      display(hits.get(before.fromId), before.fromId),
      display(hits.get(before.toId), before.toId),
      before.kind,
    );
    await ctx.record({
      entity: 'exposure',
      entityId: before.id,
      kind: 'delete',
      summary: `Deleted exposure ${what}`,
      showId: null,
      teamId: input.deskId,
      before: snapshot(before),
    });
    changed(ctx, input.deskId, 'exposure', before.id);
    return { id: before.id, deleted: true as const };
  },
});

const noteName = (kind: 'note' | 'writeup', title: string) =>
  `${kind === 'writeup' ? 'write-up' : 'note'} “${title}”`;

defineOp({
  name: 'notes.upsert',
  description:
    "Write a note (kind note: a short observation) or a write-up (kind writeup: a longer analysis) on the desk: a title, a Markdown body and refs to what it is about, each { kind, ref, runId? }: kind exposure, label or note (ref: its id on this desk), entity (ref: an analysis-service entity id), anchor (a documents quote anchor), filing (an SEC accession number) or run (ref: a run id of the analysis service; runId optional, the run a result came from). Without id it creates one; with id it replaces that note's fields. Recorded in the change log and undoable (changes_revert). Returns the note.",
  kind: 'write',
  surfaces: ['web', 'mcp'],
  home: ({ deskId }) => deskRef(deskId),
  async run(ctx, input) {
    await requireDesk(ctx, input.deskId, 'write');
    const values = {
      kind: input.kind,
      title: input.title,
      body: input.body,
      refs: input.refs,
      updatedAt: new Date(),
    };
    const common = { entity: 'note' as const, showId: null, teamId: input.deskId };
    let row: NoteRow;
    if (input.id) {
      const [before] = await ctx.db.select().from(notes).where(eq(notes.id, input.id));
      if (!before) throw notFound('Note');
      [row] = (await ctx.db
        .update(notes)
        .set(values)
        .where(eq(notes.id, input.id))
        .returning()) as [NoteRow];
      await ctx.record({
        ...common,
        entityId: row.id,
        kind: 'update',
        summary: `Updated ${noteName(row.kind, row.title)}`,
        before: snapshot(before),
        after: snapshot(row),
      });
    } else {
      [row] = (await ctx.db
        .insert(notes)
        .values({ id: newScopedId('note', deskRef(input.deskId)), ...values })
        .returning()) as [NoteRow];
      const name = noteName(row.kind, row.title);
      await ctx.record({
        ...common,
        entityId: row.id,
        kind: 'create',
        summary: name.charAt(0).toUpperCase() + name.slice(1),
        after: snapshot(row),
      });
    }
    changed(ctx, input.deskId, 'note', row.id);
    return noteOut(input.deskId, row);
  },
});

defineOp({
  name: 'notes.delete',
  description:
    'Delete a note or write-up of the desk (id from notes_upsert or changes_list). Recorded in the change log and undoable (changes_revert restores it).',
  kind: 'write',
  surfaces: ['web', 'mcp'],
  home: ({ deskId }) => deskRef(deskId),
  async run(ctx, input) {
    await requireDesk(ctx, input.deskId, 'write');
    const [before] = await ctx.db.select().from(notes).where(eq(notes.id, input.id));
    if (!before) throw notFound('Note');
    await ctx.db.delete(notes).where(eq(notes.id, input.id));
    await ctx.record({
      entity: 'note',
      entityId: before.id,
      kind: 'delete',
      summary: `Deleted ${noteName(before.kind, before.title)}`,
      showId: null,
      teamId: input.deskId,
      before: snapshot(before),
    });
    changed(ctx, input.deskId, 'note', before.id);
    return { id: before.id, deleted: true as const };
  },
});
