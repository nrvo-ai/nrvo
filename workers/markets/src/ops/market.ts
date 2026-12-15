// Reads of the analysis service for agents and the dashboard: entity search, named reads and
// guarded SQL. Each authorizes in `prepare` (requireDesk read), calls the service there (a run's
// `run` awaits only ctx.db), and `run` checks access again and returns the prepared answer. No op
// takes or passes `mask` (replay windows arrive with their own project). Reads pass the desk as
// the service's `owner`, so a desk only ever sees its own runs. Every result of a read names the
// run and snapshot that produced it.

import { type Actor, badRequest, defineOp, unavailable } from '@nrvo/kernel';
import { AnalysisServiceError, analysisService, OPERATOR_FIXES } from '../analysis/client.ts';
import { SchemaResult } from '../analysis/contract.ts';
import schemaJson from '../analysis/schema.json' with { type: 'json' };
import { currentObject } from '../objects/current.ts';
import { deskRef, preparing, requireDesk } from '../scopes.ts';

/**
 * A call of the analysis service as an op error: a permanent refusal (the request will never
 * succeed: a bad query, an unknown read or run) is bad_request with the service's message; a
 * transient failure (unreachable, timeout, busy, no run finished yet) and a refusal only an
 * operator fixes (a refused signature, no secret set) are unavailable. Anything that is not the
 * service's error is a bug and propagates.
 */
export async function serviceCall<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (e) {
    if (!(e instanceof AnalysisServiceError)) throw e;
    throw e.permanent && !OPERATOR_FIXES.has(e.code)
      ? badRequest(e.message)
      : unavailable(e.message);
  }
}

/** The tables of `market.query`'s description: src/analysis/schema.json, a snapshot of GET /schema. */
export function describeTables(schema: SchemaResult): string {
  return schema.tables
    .map(
      (t) =>
        `${t.name} (${t.kind}): ${t.columns.map((c) => `${c.name} ${c.type.toLowerCase()}`).join(', ')}`,
    )
    .join('\n');
}

const TABLES = describeTables(SchemaResult.parse(schemaJson));

const service = () => analysisService(currentObject().env);

defineOp({
  name: 'market.entities',
  description:
    'Find reference entities in the analysis service: the source of every entity id used by the other tools (exposures, labels, graph_neighbors, market_read). Pass q to search by ticker or name (exact ticker scores 3, name prefix 2, name contains 1; ids are never searched) or ids (1..50 entity ids) to look them up (an id the service merged into another comes back as its live id; unknown ids are left out). Tickers are attributes that change, ids are permanent: always keep the id. asOf (YYYY-MM-DD, the end of that UTC day) gives, and searches, the ticker and name valid on that day and known by then, default today. limit 1..50, default 10 (search only). Returns [{ id, kind (asset, company, sector, driver, filing), ticker, name, score, backfilled }], best first; ticker and name are null when the entity has none on that day. backfilled true means the ticker or name shown is history filled in later, with no record of when it was public: right for the day, but do not count it as known then. Read only; the live catalog, not a run.',
  kind: 'read',
  surfaces: ['web', 'mcp'],
  home: ({ deskId }) => deskRef(deskId),
  async prepare(actor: Actor, input) {
    await requireDesk(preparing(actor), input.deskId, 'read');
    const asOf = input.asOf ? { asOf: input.asOf } : {};
    return serviceCall(() =>
      service().entities(
        input.ids ? { ids: input.ids, ...asOf } : { q: input.q!, limit: input.limit, ...asOf },
      ),
    );
  },
  async run(ctx, input, hits) {
    await requireDesk(ctx, input.deskId, 'read');
    return hits;
  },
});

defineOp({
  name: 'market.read',
  description:
    'Run a named read over an analysis run. Prefer it to market_query. name and params: "run.orphans" (no params): the entity ids in the desk\'s exposures and memberships that the catalog could not resolve, rows { source (exposure|membership), id (the authored item\'s id), entityId }; "entity.attrs" (params { ids: [entity ids] }, from market_entities): rows { entityId, attr, value, knownAt, knownBasis } for the attributes ticker, name, sic, exchange, listed, delisted, delist_reason (values are text, dates YYYY-MM-DD) valid on asOf and known by then (today without asOf), from the catalog frozen when the run executed; an attribute with no value that day has no row. knownBasis says how the date is known: "published" (the source gives it) or "observed" (the service saw the fact then), both with knownAt (ISO time, UTC), or "backfilled" (history filled in later, knownAt null: valid on asOf, but nothing says it was public by then, so do not use it as something known on that day). asOf (YYYY-MM-DD) means the end of that UTC day and never returns a fact dated as known later: rows of computed tables whose data_through (and pit_date) is on or before it, attributes as above, and nothing (not an error) when asOf is before any data. It does not filter the desk\'s authored data by when it was written: that is the run\'s snapshot, taken at snapshotAt. A result whose snapshotAt is later than asOf may contain hindsight (exposures and labels written after that day) and must not be used to score a past window. runId (from runs_get\'s service run) picks one of this desk\'s finished runs, default its latest finished one; none finished yet is unavailable. limit 1..2000 rows, default 200; at most 256 KiB, cut from the end with truncated true. Returns { runId, baseRunId, snapshotSeq, snapshotAt, rows, truncated }: the run and authored snapshot that produced the rows (snapshotAt: when that snapshot was taken). Read only.',
  kind: 'read',
  surfaces: ['web', 'mcp'],
  home: ({ deskId }) => deskRef(deskId),
  async prepare(actor: Actor, input) {
    await requireDesk(preparing(actor), input.deskId, 'read');
    return serviceCall(() =>
      service().read({
        name: input.name,
        owner: input.deskId,
        params: input.params,
        asOf: input.asOf ?? null,
        runId: input.runId ?? null,
        limit: input.limit,
      }),
    );
  },
  async run(ctx, input, result) {
    await requireDesk(ctx, input.deskId, 'read');
    return result;
  },
});

defineOp({
  name: 'market.query',
  description: `Run one read-only SQL SELECT (DuckDB) over an analysis run, for what the named reads of market_read do not cover; prefer market_read. Tables: run.* are the run's computed tables, run.run_info and run.snapshot (the authored snapshot as JSON); cat.* is the entity catalog frozen when the run executed (join on entity ids, never tickers). Every computed row has run_id and data_through (the date it was usable from); asOf is not applied, so filter data_through yourself (and pit_date: take the latest snapshot at or before the day) to see only what was computed by a day. cat.entity_attrs holds every version of every attribute, not one row each: value (null: the attribute ended), valid_from and valid_to (exclusive, null: open), known_at (UTC; null when known_basis is 'backfilled': no record of when it was public) and recorded_at (when the service wrote the row). For day D keep valid_from <= D and (valid_to is null or D < valid_to) and (known_at::date <= D or known_basis = 'backfilled'; drop the backfilled ones to see only what was known), then per entity_id and attr the latest valid_from, then known_at (nulls last), then recorded_at: market_read's entity.attrs does this for you. Also, the desk's authored data is the run's snapshot, taken at snapshotAt, so a run whose snapshotAt is later than a day may contain hindsight for it. Tables (name (kind): columns):\n${TABLES}\nOne statement, SELECT only (anything else is refused with bad_request, as are syntax errors, with DuckDB's message); no files or URLs. runId picks one of this desk's finished runs (from runs_get), default its latest finished one. limit 1..2000 rows, default 500, at most 256 KiB cut from the end with truncated true; timeoutMs 1..30000, default 15000 (a timeout is unavailable: retry cheaper). Returns { runId, baseRunId, snapshotSeq, snapshotAt, columns, rows: [[value]], truncated }: the run and snapshot the SQL saw. Read only.`,
  kind: 'read',
  surfaces: ['web', 'mcp'],
  home: ({ deskId }) => deskRef(deskId),
  async prepare(actor: Actor, input) {
    await requireDesk(preparing(actor), input.deskId, 'read');
    return serviceCall(() =>
      service().query({
        sql: input.sql,
        owner: input.deskId,
        runId: input.runId ?? null,
        limit: input.limit,
        timeoutMs: input.timeoutMs,
      }),
    );
  },
  async run(ctx, input, result) {
    await requireDesk(ctx, input.deskId, 'read');
    return result;
  },
});
