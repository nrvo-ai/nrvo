# Market graph — design

Status: draft, 2026-12-15. Replaces the Neo4j design drafted the same day (deleted before commit)
and the Neo4j parts of `2026-12-14-nrvo-on-open-compute-design.md` as far as this app goes. No
Neo4j server: the graph lives in the analysis service's DuckDB store and the desk object's SQLite.

## Why

The user wants a personal market-research app on Nrvo: ingest stocks, ETFs, other assets, market
drivers (shipping rates, commodities, rates) and 10-K filings, and find interesting moments to buy
or sell. They want to see large market trends — which sectors and companies move together, how
they affect each other — and how a shock (a spike in shipping rates) propagates through the market
over time, lined up with each asset's price action, volume, chart patterns across daily, weekly
and monthly scales, and patterns across the year (seasonality), to time entries, exits and risks.
They want a visual dashboard and agent-written write-ups. Code is MIT; data and anything extracted
from it is for the user's personal use only (not sold, not investment advice).

On top of that, a team of specialist agents walks the graph over several passes and builds
**labels**: names for assets, then for groups built from those labels, then themes above them
("container-freight sensitive" → "import-heavy retailers exposed to Asia–US freight" → …). Labels
feed both the dashboard and the analysis (a label is a basket the analysis measures).

Every stock is also placed in a standard industry taxonomy (like GICS), so official sectors can be
measured and compared with the groups that actually move together.

Finally, an **investment agent improves itself in a Karpathy-style loop**: it runs a simulated
portfolio over a window of 30–180 days, deciding from the graph; every decision goes in a
ledger; each window gets a score; between windows the agent edits its own strategy and keeps the
changes that score better.

The structure is a graph (exposure chains, reaction and co-movement networks, communities that
shift per window, label hierarchies), but at this scale (a few thousand assets, one user, batch
analytics) it does not need a graph database: edge tables, SQL and Python graph libraries do it.

## Decided (by the user)

- **Self-managed, free software only.** No paid services.
- **Approach A — split by who made the data.** _Authored_ data (anything an agent or person
  writes: exposure links with 10-K citations, labels, notes, write-ups) lives in the market
  Worker's desk object, recorded in the change log so it can be undone. _Computed_ data (bars,
  patterns, seasonality, reactions, co-movement, communities, basket series, flags) is produced
  by a Python analysis service and only ever recomputed.
- **No Neo4j and no GraphRAG framework.** GraphRAG's useful step — an LLM summarising groups —
  is done by the user's agents through ops (labels, write-ups), which keeps the "apps never call
  an LLM" rule and makes every label undoable. 10-K text goes through `@nrvo/documents`
  (snapshots, sections, full-text search, quote anchors).
- **Labels feed both the analysis and the dashboard.**
- **Each stock carries a standard taxonomy** ("such as GICS"; see the taxonomy section for which).
- **The investment loop runs on both kinds of window (option C):** fast iterations on disguised
  past windows to learn, and a leaderboard of live forward windows (paper trading) as the score
  that counts. Past-window scores alone are not trusted: the agent is an LLM that may remember
  what happened, and authored data carries hindsight.
- Simulated portfolios only: no real orders.
- Daily bars are the finest scale (rolled up to weekly and monthly); "sessional" means patterns
  across the year.
- Personal use, one user.

## Goals

- One computed store the analysis owns, and one authored store with undo, with a simple, exact
  link between them: every computed output says which authored state it used.
- Labels exact enough to measure (explicit membership, a hierarchy) and readable enough to show.
- Agents can walk the graph and read results through bounded ops.
- A foundation the four projects below build on without changing it.

## Non-goals

- Intraday data; trading or broker integration; anything shared with other users.
- A graph database or ad-hoc graph query language (see Approaches; Neo4j's embedded Relate is
  the door left open).
- Running the specialist agent team inside Nrvo (agents are the user's own Claude Code, as
  elsewhere in Nrvo; project 3 supplies their tools and skills).

## Anti-goals (a failure even if it works)

- An agent's or person's write that can't be undone, or a computed result that can't say which
  authored state produced it.
- I/O to the service inside an op's transaction (`run` awaits only `ctx.db`).
- Unbounded agent reads that can hang the service or return huge results.
- Replays of past shocks silently using labels or exposures written with hindsight, without
  saying so.
- Service credentials reaching a browser or an agent's prompt.

## Constraints and facts

- New behaviour is an op; authorize inside it; MCP descriptions are agent documentation. The only
  non-op routes are the listed ones, so the Worker calls the service, never the reverse.
- An op's `run` is one storage transaction; external I/O goes in `prepare` or after commit.
- Workers reach Docker services on the open-compute host over HMAC-signed HTTP
  (`services/fetch`, contract in `packages/documents/src/service/`): follow that pattern.
- Python services exist (`apps/stt`: own pyproject, Dockerfile, CI job, contract doc).
- DuckDB: one writer process per database file, many readers in that process; read-only
  connections; `enable_external_access = false` and `lock_configuration = true` to sandbox SQL;
  no statement timeout of its own (interrupt a running query from another thread).
- Graph libraries: igraph + leidenalg (GPL; fine to import from MIT code) or NetworkX /
  graspologic (permissive). Leiden results vary unless the seed is pinned.

## Approaches considered

Where the data lives (chosen with the user): **A. split by who made the data — chosen**; B. one
graph store holding everything with app-side undo; C. everything in Workers/TypeScript.

Where the graph lives (chosen with the user after two critiques):

- **No graph database: edge tables in DuckDB and the desk's SQLite, algorithms in Python —
  chosen.** Communities, centrality and paths run in-process on edge lists the analysis already
  computes; shock propagation is a recursive SQL join of exposure chains with lagged returns.
- Neo4j Community + GDS: mature Cypher and algorithms, but a JVM server plus a push projection
  (parking, tombstones, versions, rebuild, reconciliation) and outbox changes across every app,
  almost all to keep a second copy consistent.
- Postgres + Apache AGE: a server for partial Cypher and no algorithms. Rejected.
- Embedded graph DBs: Kùzu was abandoned (Oct 2025; forks exist); Neo4j's Relate (Nov 2026) is
  the best future "Cypher without a server" view but is a month old. Left as a later option: a
  rebuild-only Cypher view of the DuckDB tables, no sync protocol.
- GraphRAG frameworks (Microsoft GraphRAG, LightRAG, nano-graphrag): text retrieval that calls an
  LLM while indexing; covers only the 10-K side, which agents and `@nrvo/documents` already cover.

How authored data reaches the analysis:

- **Pull at run time — chosen.** The Worker sends the analysis a snapshot of the authored state,
  stamped with its change sequence, when it starts a run; outputs carry that number. An undo
  just makes the next run differ.
- Push every change into a projection (the Neo4j draft): needs the consistency machinery above.

## Design

### The pieces

```
workers/markets (name: builder)     Hono Worker on open-compute: account object + one desk object
  desk object (SQLite)              authored data with undo: exposures, labels, notes, write-ups;
                                    runs, schedules; ops for agents and the dashboard
services/analysis (name: builder)   Python service, Docker: DuckDB/Parquet store, ingest, analysis,
                                    graph algorithms; signed HTTP contract; only the Worker calls it
@nrvo/documents                     10-K snapshots, sections, search, quote anchors (in the desk)
web app                             the dashboard (project 4)
```

### Authored data (desk object)

- **Exposure:** from a reference entity (asset, company, sector, driver) to another, with a kind
  (supplier, customer, input cost, competitor, holding, route…), direction, a strength the agent
  judged, a citation date, and citations. Endpoints are reference-entity ids owned by the
  analysis service; the op checks them in `prepare` against the service and refuses unknown ids
  with the closest matches.
  - A citation is either a `@nrvo/documents` quote anchor or, until the desk hosts documents
    (project 3), a filing reference: the SEC accession number, the section and the quoted text.
    Project 1 accepts both; project 3 adds documents to the desk and re-anchors filing
    references to quote anchors.
  - 10-Ks come from SEC EDGAR. When the desk hosts documents, `sec.gov` is a primary entry of its
    allowlist, so agents' proposals of filings there are approved at once (the documents module's
    existing rule for explicitly listed domains); nothing else changes in the module. Filings
    match the service's filing records by accession number.
- **Label:** a stable id, a name, a description, a level (0: about single assets; 1+: built from
  labels below), the specialist that wrote it (supply chain, macro, technicals…), and evidence
  (exposure ids, quote anchors, references to computed results with the run they came from).
  - **Membership is explicit:** level 0 lists assets; higher levels list child labels (and may
    add assets directly). Membership changes are recorded changes, so they're undoable and the
    change log says when membership changed.
  - Each membership entry has optional `since` and `until` dates: when the agent believes the
    member belonged (for example from a filing's date). Two different writes: **ending** a
    membership sets `until` (it belonged, and no longer does; history keeps counting it), while
    **removing** one deletes it (it was a mistake). Baskets use the members in effect on each
    date; replays use the dates (see Replays).
  - Labels form a hierarchy (a label's children are labels), with no cycles.
  - **Weighting:** a label has a `weighting` field; project 1 implements `equal` (the default):
    equal weight across all assets under the label, the hierarchy flattened, on each date.
    `equal_children` (equal across child baskets) and `cap` (market-cap weight, once the service
    has caps) are reserved values for later.
- **Note** and **write-up:** text with references to any of the above and to computed results.
- Agents walk authored data with bounded read ops in the desk (neighbours, paths up to a depth,
  a label's tree), run as recursive SQL in the object.

### The analysis service

Python; its own pyproject, Dockerfile, CI job and `CLAUDE.md`; contract document in
`docs/developers/`. Owns:

- **Reference entities** (assets, companies, sectors, drivers, filings' metadata) and **daily
  bars**, rolled up to weekly and monthly.
  - **Ids are permanent and the service's own** (never a ticker): tickers, names and listings are
    dated attributes. A merger or a re-ingest from another source maps old ids to new ones in an
    alias table; ids are never reused. Authored rows that point at a retired id are resolved
    through the aliases, and anything unresolvable is listed in the run's results as an orphan
    (the desk shows them; the run still completes).
  - **Raw bars are source data**, kept apart from derived tables and backed up (free sources
    often can't be re-downloaded in full). Everything derived can be dropped and recomputed.
- **Taxonomy:** each company's SEC **SIC code** (free from EDGAR for every filer) as a dated
  attribute, with SIC's own hierarchy (division → major group → industry). GICS is proprietary
  (MSCI and S&P) and not free to store, so it is not the default; the taxonomy tables are shaped
  for any hierarchy (a scheme name and levels), so GICS-style levels (sector → industry group →
  industry → sub-industry) can be added from a licensed source later. ETFs have no SIC: their
  taxonomy exposure is the weighted mix of their holdings (project 2). Every taxonomy node is
  also a basket the analysis measures, like a label.
- **Ingest is separate from runs:** a scheduled ingest job (after the close) updates entities and
  bars; it is not an analysis run.
- **Computed edge tables per window:** co-movement (correlation), reactions to drivers (lag,
  beta), and communities per window (Leiden, seed pinned), with community tracking across
  windows (which group became which).
- **Pattern events** per asset and scale, **seasonal profiles**, **propagation traces** (a shock
  followed along exposure chains with measured reactions), **basket series** (each label as an
  equal-weight basket, its members as of each date), and **flags** with their evidence.
- Each run records the authored snapshot sequence it used; every output row carries its run id.
- **Run scopes:** `full` recomputes everything (nightly, after ingest); `authored` recomputes only
  what depends on authored data (baskets and their measures, propagation traces, flags that use
  labels or exposures) against the latest full run's computed tables, so an agent pass gets
  results in minutes, not hours.
- **Past runs stay readable.** Results are stored per run. The service keeps the last runs (a
  retention the builder sets) and every run the snapshot says is referenced by authored evidence,
  notes or write-ups (the snapshot carries those run ids), so evidence never points at a deleted
  run. Reads default to the latest completed run and take an optional run id; a run in progress
  is never read, so reads don't wait on it.

**Contract** (HMAC-signed HTTP, `GET /healthz` unsigned; the Worker is the only caller):

- `POST /runs` — start a run (`scope`: `full` or `authored`) with the authored snapshot
  (exposures, labels with membership and dates, the run ids authored data references, sequence
  number); answers a run id. Runs are serialized (one writer).
- `GET /runs/:id` — status, the snapshot sequence used, what it produced.
- `GET /entities` — search reference entities (for op validation and agents).
- `POST /read` — a named, parameterized read the service defines (series, reactions, communities,
  traces, flags, basket stats), with row and size caps. **Every read takes an optional `asOf`
  date and an optional `mask` (a window id)** from project 1 on, so the investment loop can read
  the world as it was, disguised, without changing the contract later: with `asOf`, nothing after
  that date is returned (bars, events, filings, and computed results built only from data up to
  that date); with `mask`, the service disguises the answer (below).
- `POST /query` — guarded read-only SQL for agents: a read-only connection with external access
  and configuration locked, a row cap, an output-size cap, and a timeout enforced by interrupting
  the query.
- Errors `{ code, message, permanent }`.

### How labels flow

1. Agents (a team of specialists, in several passes) read graph and computed results through ops,
   then write labels, membership and evidence through ops in the desk.
2. A run (scheduled by the Worker, or started by an op) sends the current authored snapshot to the
   service; the service builds basket series for every label, measures them like assets
   (reactions, seasonality, patterns, community membership), and may raise flags on them.
3. The next pass of agents reads those results and refines labels: N passes, each anchored to the
   run it read. A pass's bookkeeping (what it looked at, which run) is a note, so a pass is
   traceable and undoable like any authored write.

### Replays and hindsight

A replay of a past shock uses each membership's `since` date and each exposure's citation date
where present; anything without a date is used and the replay **says how many hindsight items it
relied on**. Results of replays are marked as replays.

### The investment loop (project 5)

**Strategy.** An authored, versioned document in the desk (a playbook of rules, optionally with
code the service can run): edits are recorded changes, and every window names the version it
ran. The agent edits it between windows; a version is kept when it beats its parent on the
replay set, and promoted when it does well on the live leaderboard.

**Windows.** A window has a kind (`replay` or `live`), a start, a length (30–180 days), a
benchmark (an index ETF or a taxonomy/label basket), starting cash, the strategy version and the
authored snapshot sequence it used.

- **Live windows** run forward in real time. Several overlap (a new one can start every week), so
  scores arrive weekly even though each window lasts months.
- **Replay windows** run on the past, fast, and are **disguised** by the service: entity ids,
  tickers and names replaced by per-window aliases; dates replaced by day numbers; prices rebased;
  filing text with names removed. They read only data `asOf` the simulated day, and only authored
  data dated before the window's start (memberships' `since`, exposures' citation dates); undated
  authored data is excluded from replays used for scoring.
- An agent acting in a replay window uses a credential that can call only that window's masked
  reads and its own ledger ops, so it can't look up the real names.

**Ledger.** Each decision: instrument, side, size, the agent's reasoning, its evidence (graph
paths, labels, flags, the run it read). The service fills it at the next open with costs
(commission and slippage settings) and keeps positions and cash. **Entries are append-only once
in effect:** undo works until the next open, never after — a deliberate exception to "every
agent write can be undone", so a score can't be improved by rewriting history.

**Scores.** At a window's end the service scores it: excess return over the benchmark, a
risk-adjusted return, maximum drawdown and turnover; the exact composite is project 5's call.
Two leaderboards: replay (learning signal) and live (the score that counts); the dashboard shows
both and how far they disagree, which measures how much the replay scores flatter the strategy.

### Agent and dashboard reads (ops in the Worker)

- Specific read ops, each forwarding to a named `/read` or running in the desk, with documented
  units and id sources. Project 3 defines the set; project 1 defines the plumbing and one or two.
- `market.query` — forwards to `/query` for ad-hoc SQL over the computed store; its description
  documents the tables (generated from the service's schema).
- Every computed result returned names its run and snapshot sequence.

## Build order (each project planned separately)

1. **Foundation:** the service skeleton (store, contract, signing, `/runs` with an empty analysis,
   `/entities`, `/read`, `/query` with its guard); the market Worker with the desk object, the
   authored tables (exposures, labels, membership, notes, write-ups) and their write ops with
   undo; the snapshot builder and run scheduling; `market.query`.
2. **Ingest and analysis:** reference entities and daily bars from a free/cheap source allowed for
   personal use; rollups; co-movement, reactions, communities with tracking, patterns,
   seasonality, propagation traces, basket series, flags; replays.
3. **Agent tools and the specialist team:** the read ops, skills and agent definitions for the
   labelling passes and write-ups.
4. **The dashboard.**
5. **The investment loop:** strategies, windows, the ledger, simulated fills, scores, masked
   replay windows and their restricted credential, the two leaderboards, and the agent's
   improvement loop.

Project 1 already fixes what the loop needs from the foundation: `asOf` and `mask` on reads, and
dated authored data.

## Testing

- Service: pytest for signing, the run pipeline with a fixture snapshot, the query guard
  (refuses writes, external access, configuration changes; caps and timeout), and the algorithms
  on small fixture graphs with pinned seeds.
- Worker: Workers-pool tests for the authored ops (write, undo, membership changes, hierarchy
  without cycles), the snapshot (contents and sequence), and run scheduling against a stub
  service.

## Left to the builder

- Names and folders; exact contract shapes; the DuckDB schema.
- Which graph library (prefer permissive licences unless a GPL one is clearly better).
- Run schedule, caps, timeouts.
- How the desk's bounded graph reads are shaped.

## Calls made during design (not asked of the user)

- One desk object holds all authored data; the Worker calls the service, never the reverse.
- Exposure endpoints validated against the service in `prepare`.
- Labels: explicit membership, a hierarchy of labels, optional `since`/`until` dates (end vs
  remove), evidence that names the runs it used; baskets equal-weight over the flattened assets,
  other weightings reserved.
- Citations: quote anchors or SEC filing references (accession number, section, quote) until the
  desk hosts documents in project 3; `sec.gov` as a primary allowlist entry then, so filing
  proposals are approved at once.
- Permanent service-owned entity ids with an alias table; unresolvable references reported as
  orphans.
- Taxonomy: SEC SIC codes (free), tables shaped for any scheme so licensed GICS can be added;
  ETFs classified through their holdings; taxonomy nodes measured as baskets.
- Investment loop: strategy as a versioned authored document; overlapping live windows; replay
  windows disguised and limited to `asOf` data and dated authored data, run with a restricted
  credential; ledger append-only once in effect; fills at the next open with costs; two
  leaderboards.
- Ingest separate from runs; `full` and `authored` run scopes; results kept per run, with
  referenced runs retained; raw bars backed up as source data.
- Replays report their hindsight items instead of refusing undated ones.
- Ad-hoc agent queries are SQL over the computed store, not a graph query language.

## Open risks

- Agent accuracy writing SQL (mitigated by named reads first and a documented schema).
- Leiden variability across runs (pinned seeds; community tracking across windows).
- DuckDB's single writer: runs and ingest are serialized; reads only see completed runs.
- Disk growth from per-run results (bounded by retention).
- Disguising replay windows only partly hides a company from an LLM that can recognise it from its
  numbers; the live leaderboard is the guard.
- Restricting an agent's credential to one window's ops may need a token-scope feature the host
  doesn't have yet (project 5 designs it).
- Market data licensing for personal use (choose the source in project 2).
