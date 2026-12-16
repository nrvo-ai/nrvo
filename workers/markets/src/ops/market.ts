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
    'Find reference entities in the analysis service: the source of every entity id used by the other tools (exposures, labels, graph_neighbors, market_read). Pass q to search by ticker or name (exact ticker scores 3, name prefix 2, name contains 1; ids are never searched) or ids (1..50 entity ids) to look them up (an id that another one continues, as after a change of name and ticker, comes back as the live id; unknown ids are left out). Tickers are attributes that change, ids are permanent: always keep the id. A search also finds a joined asset by what its old id is called on that day, and shows the live id once. asOf (YYYY-MM-DD, the end of that UTC day) gives, and searches, the ticker and name valid on that day and known by then, default today. limit 1..50, default 10 (search only). Returns [{ id, kind (asset, company, sector, driver, filing), ticker, name, score, backfilled }], best first; ticker and name are null when the entity has none on that day. backfilled true means the ticker or name shown is history filled in later, with no record of when it was public: right for the day, but do not count it as known then. Read only; the live catalog, not a run.',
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
  description: `Run a named read over one analysis run of the desk. Prefer it to market_query. Pass name and params (unknown params are refused with bad_request):
"bars.series" { ids, interval: "1d" (default), "1w" or "1mo", adjust: "split" (default), "none" or "full", from, to, last }: price bars { entityId, date, open, high, low, close, volume, beforeListing }, USD per share and shares; volume is rounded to three significant digits and hundreds of shares (too coarse to screen liquidity under about 1,000 shares a day); volume 0: the source reports no trading and usually repeats the last price. adjust none: as traded; split: in the shares of asOf (earlier prices divided, volumes multiplied by the splits since); full: dividends taken out of earlier prices too, so a change between two days is the total return. Only splits and dividends with an ex-date on or before asOf are used, so never mix rows of two asOf days. last keeps each id's newest 1..2000 rows; without it rows start at the oldest. 1w and 1mo rows are dated by the period's first day (Monday, or the 1st; from and to compare with that) and add through (its last session so far), sessions (how many it has) and complete (false: more sessions may come, or the id's bars stop before the period's end, so do not compare it with whole periods); open, high, low and volume can be null. beforeListing true: the row (or a day of the period) is from before the day the exchange files first listed the id it comes from, so it may belong to an earlier company with the same symbol (or to the same one on another market): do not rely on it without checking.
"actions.list" { ids, kinds: ["split","dividend"] (default both), from, to }: { entityId, exDate, kind, ratio (splits: new shares per old), amount (dividends: USD per share as paid, not split-adjusted), knownOn, beforeListing (as above) }.
"drivers.series" { ids, from, to }: an economic driver's values { entityId, date, value, vintage, knownBasis }, all from the latest release the service had downloaded by asOf (vintage: that day); no rows before its first download. The only driver is the NY Fed Global Supply Chain Pressure Index (GSCPI): monthly, in standard deviations from its average. GSCPI and BDRY (Breakwave Dry Bulk Shipping ETF, an ordinary asset: use bars.series) are shipping PROXIES, not container spot rates: say so when you use them.
"ingest.coverage" { by: "summary" (default), "year" or "asset", ids (only with asset) }: what price history there is. Read it first when a long history matters: companies delisted before the service began collecting listings and prices have none here, so earlier years hold survivors only and flatter any result. summary: { assets (with bars), listed, delisted, unknown (these three add up to assets), delistedWithoutBars (companies delisted before their prices were ever downloaded, not in assets), listedInFiles (all listed assets, with bars or not), symbolsReused (assets that took a symbol another one had before), barsBeforeListing (assets with such bars), bars, firstBar, lastBar, listingsSince, barsSince (first download of prices), note }; year: { year, assets, delisted, delistedWithoutBars, survivorsOnly }; asset (a joined asset counts once, in all three, with its whole history): { entityId, firstBar, lastBar, sessions, missingSessions (days in between when another asset traded and this one has no bar), firstTradeDate, status (listed, delisted, unknown), listedSince (the day the files first listed it, or the first of its joined ids; null: it was in the first file), barsBeforeListing (how many bars have beforeListing true), actionsInDoubt (splits and dividends the source no longer gives, not settled yet), symbolSince and formerHolder (the id that had its symbol before that day), nextHolder (the first id that took a symbol over from it; null when none, and never an id it is joined with: two such ids may still be one company under a new name, so look at both, and prices and dividends from before symbolSince may be missing or the other's), lastFetchStatus (ok, failed), lastFetchAt, lastFetchError }.
"ingest.status" { last: 1..100 (default 5) }: the newest downloads of market data, one row per ingest and source (listings, drivers, bars, companies): { ingestId, key, status, requestedAt, startedAt, finishedAt, source, sourceStatus, sourceStartedAt, sourceFinishedAt, message, requested, fetched, failed, rows }; sourceStatus unconfigured: the operator has not set what the source needs, so it was not asked. This and the lastFetch fields are the service's live state, not the run's and not as of asOf.
"entity.attrs" { ids }: { entityId, attr, value, knownAt, knownBasis } for ticker, name, sic, exchange, listed, delisted, delist_reason, cik (of a company), company (the company id of an asset) (values are text, dates YYYY-MM-DD) valid on asOf and known by then, from the catalog frozen when the run executed; an attribute with no value that day has no row. knownBasis: "published" (the source gives the date) or "observed" (the service saw it then), both with knownAt (ISO time, UTC), or "backfilled" (filled in later, knownAt null: valid on asOf, but do not use it as something known on that day).
"company.profile" { ids }: the company and industry of each asset (or company) id on asOf: { entityId, companyId, linkBasis, cik (the SEC's number), name, sic (4-digit industry code), sicKnownAt, sicBasis, division, divisionName, majorGroup, majorGroupName, industryGroup }. The code is the one in the company's last annual report by that day, so it can differ from today's. companyId null: no company is known (most funds, and assets missing from the SEC's list). linkBasis "backfilled": which company it was is filled in later.
"company.history" { ids, attrs: ["ticker","name","sic","company"] (default all) }: every version known by asOf of the tickers and names of an asset (also of the ids it continues) and of the names and codes of its company: { entityId, sourceId (the entity the fact is about), attr, value, validFrom, validTo (exclusive; null: open on asOf, also when it ended later), knownAt, knownBasis }. Use it for renames and changes of industry; several sources can give the same value.
"company.coverage" { by: "summary" (default) or "joins" }: the service's live state, not the run's; only the joins (their rows and counts) are as of asOf. summary: how many listed assets have a company, how many annual reports were read or wait, and a note on what is missing; read it before you take a missing industry code for a fact. joins: pairs of assets that may be one security under two ids (a company's change of name or ticker), { oldId, newId, companyId, status, reason, since, decidedAt, foundAt, oldSymbol, oldName, newSymbol, newName, leftOn, cameOn, oldClose, newClose (as traded, next to the change), split }. The service joins nothing by itself, its operator does: "proposed" and "unsure" (reason says all that is in doubt) wait for a decision and are two assets, so look at both; "joined" is one asset with one history, the new id's days beginning on since, counted from the UTC day of decidedAt on; "set_aside" is joined but the old id is listed again, so both stand for themselves; "rejected", "undone" and "replaced" are apart. A pair that is not here can still be one company: not every case can be found.
"run.orphans" {}: the entity ids in the desk's exposures and memberships that the catalog could not resolve, { source (exposure|membership), id (the authored item's), entityId }.
ids are entity ids from market_entities, never tickers (1..20 in the market and company reads); an unknown id gives no rows. Joined ids: when the operator of the service has confirmed that a new id continues an old one (a company that changed name and ticker), both ids answer with the one joined history, under the id you passed: the old id's days up to its last bar before the new one was listed, then the new one's, adjusted as one series; entity.attrs gives the live id's attributes. This counts from the day it was confirmed until a day it is undone: for any other asOf each id has only its own rows. from and to are days (YYYY-MM-DD), both included. Rows are ordered by entityId, then date, oldest first.
asOf (YYYY-MM-DD, default today) means the end of that UTC day and returns only what was known by then: bars on their date, splits and dividends on their ex-date, corrections (a late or moved split or dividend too) and releases on the day they were downloaded, computed tables by data_through and pit_date. Before any data there are no rows (not an error). It does not filter the desk's authored data, which is the run's snapshot, taken at snapshotAt: a result whose snapshotAt is later than asOf may contain hindsight (exposures and labels written after that day) and must not be used to score a past window.
runId (from runs_get's service run) picks one of this desk's finished runs, default its latest finished one; none finished yet is unavailable. A run sees the market data that was there when it was made, however much came later; one without any answers unavailable: start a full run with runs_start. limit 1..2000 rows, default 200, at most 256 KiB, cut from the end with truncated true: pass fewer ids, or go on with from set to the day after the last row. Returns { runId, baseRunId, snapshotSeq, snapshotAt, rows, truncated }. Read only.`,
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
  description: `Run one read-only SQL SELECT (DuckDB) over an analysis run, for what the named reads of market_read do not cover; prefer market_read. Tables: run.* are the run's computed tables, run.run_info and run.snapshot (the authored snapshot as JSON); cat.* is the entity catalog frozen when the run executed (join on entity ids, never tickers); mkt.* is the market data up to that run (empty when it had none). Every computed row has run_id and data_through (the date it was usable from); asOf is not applied, so filter data_through yourself (and pit_date: take the latest snapshot at or before the day) to see only what was computed by a day. cat.entity_attrs holds every version of every attribute, not one row each: value (null: the attribute ended), valid_from and valid_to (exclusive, null: open), known_at (UTC; null when known_basis is 'backfilled': no record of when it was public) and recorded_at (when the service wrote the row). For day D keep valid_from <= D and (valid_to is null or D < valid_to) and (known_at::date <= D or known_basis = 'backfilled'; drop the backfilled ones to see only what was known), then per entity_id and attr the latest valid_from, then known_at (nulls last), then recorded_at: market_read's entity.attrs does this for you. cat.aliases has the operator's decisions about which ids are one asset, in the order of n: decision 'joined' (new_id continues old_id from the day since on), 'undone' or 'rejected', known at known_at; for day D the last one per old_id with known_at::date <= D that is not 'rejected' holds, if it is 'joined' (and the old_id is not listed again since: then the two are apart); new_id can itself be an old_id. mkt prices and amounts are as traded (USD per share, shares), never adjusted and not joined: each id has its own rows; bars.series of market_read adjusts and joins. To join in SQL, for the aliases that hold on D, take the old_id's rows with date < since and the new_id's with date >= since. mkt.bars has one row per entity and date, the latest version, with known_on, the day it became known; mkt.bar_revisions has every version, the first too, of the bars that were corrected; mkt.corporate_actions every version of each split and dividend (voided: there was no such action); mkt.driver_values every release whole (one src_seq each); mkt.series what the source says of each asset, the greatest src_seq holding. mkt volumes are rounded like those of bars.series. For day D: bars, take mkt.bars union all mkt.bar_revisions of your entities with known_on <= D and keep per entity_id and date the latest known_on, then src_seq; actions, the same per entity_id, ex_date and kind, then drop voided; drivers, the one src_seq with the latest known_on <= D. Name entity ids or dates: mkt.bars can hold tens of millions of rows. Also, the desk's authored data is the run's snapshot, taken at snapshotAt, so a run whose snapshotAt is later than a day may contain hindsight for it. Tables (name (kind): columns):\n${TABLES}\nOne statement, SELECT only (anything else is refused with bad_request, as are syntax errors, with DuckDB's message), over run.*, cat.*, mkt.*, your own CTEs and range, generate_series, unnest, json_each or json_tree; no other tables or table functions, files or URLs. runId picks one of this desk's finished runs (from runs_get), default its latest finished one. limit 1..2000 rows, default 500, at most 256 KiB cut from the end with truncated true; timeoutMs 1..30000, default 15000 (a timeout is unavailable: retry cheaper). Returns { runId, baseRunId, snapshotSeq, snapshotAt, columns, rows: [[value]], truncated }: the run and snapshot the SQL saw. Read only.`,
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
