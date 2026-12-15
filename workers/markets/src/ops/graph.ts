// Reads over the desk's authored graph: exposures as edges between entities.

import { type Actor, defineOp } from '@nrvo/kernel';
import { inArray, sql } from 'drizzle-orm';
import type { NeighborEdge } from '../kernel.ts';
import { exposures } from '../schema/desk.ts';
import { deskRef, preparing, requireDesk } from '../scopes.ts';
import { exposureOut } from './authored.ts';

defineOp({
  name: 'graph.neighbors',
  description:
    'The exposures around one entity on the desk, within `depth` hops (1..3, default 1), nearest first. An edge reads: fromId is exposed to toId through kind (supplier, customer, input_cost, competitor, holding, route, other), with effect on the "to" side (positive, negative, unknown) and strength 0..1. entityId is an analysis-service entity id (from market_entities), never a ticker. direction out follows edges from the entity onward (fromId = the entity, then the toId it reaches), in follows them backwards (toId = the entity), both (default) either way. Depth 1 is the edges touching the entity; depth 2 adds the edges touching the entities those reach; an entity is never visited twice. Returns { edges: [the exposure plus depth], truncated } ordered by depth then id; truncated is true when more than `limit` (1..200, default 50) edges qualified. Reads the authored data only; nothing is written.',
  kind: 'read',
  surfaces: ['web', 'mcp'],
  home: ({ deskId }) => deskRef(deskId),
  async prepare(actor: Actor, input) {
    await requireDesk(preparing(actor), input.deskId, 'read');
  },
  async run(ctx, input) {
    await requireDesk(ctx, input.deskId, 'read');
    const { entityId: start, depth: maxDepth, direction } = input;
    const goesOut = direction !== 'in' ? 1 : 0;
    const goesIn = direction !== 'out' ? 1 : 0;
    // walk: one row per (edge, path) reached. `node` is the far end of the edge (the entity the
    // walk continues from); `path` lists the entities passed so none is visited twice.
    const rows = (await ctx.db.all(sql`
      with recursive walk(id, node, depth, path) as (
        select e.id,
          case when e.from_id = ${start} then e.to_id else e.from_id end,
          1,
          ',' || ${start} || ',' || case when e.from_id = ${start} then e.to_id else e.from_id end || ','
        from exposures e
        where (${goesOut} and e.from_id = ${start}) or (${goesIn} and e.to_id = ${start})
        union all
        select e.id,
          case when e.from_id = w.node then e.to_id else e.from_id end,
          w.depth + 1,
          w.path || case when e.from_id = w.node then e.to_id else e.from_id end || ','
        from walk w
        join exposures e
          on (${goesOut} and e.from_id = w.node) or (${goesIn} and e.to_id = w.node)
        where w.depth < ${maxDepth}
          and instr(w.path, ',' || case when e.from_id = w.node then e.to_id else e.from_id end || ',') = 0
      )
      select id, min(depth) as depth from walk group by id order by depth, id limit ${input.limit + 1}
    `)) as { id: string; depth: number }[];
    const shown = rows.slice(0, input.limit);
    const found = shown.length
      ? await ctx.db
          .select()
          .from(exposures)
          .where(
            inArray(
              exposures.id,
              shown.map((r) => r.id),
            ),
          )
      : [];
    const byId = new Map(found.map((e) => [e.id, e]));
    const edges: NeighborEdge[] = shown.map((r) => ({
      ...exposureOut(input.deskId, byId.get(r.id)!),
      depth: Number(r.depth),
    }));
    return { edges, truncated: rows.length > input.limit };
  },
});
