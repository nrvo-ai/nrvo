# Market graph — design

Status: draft, 2026-12-15, revised after an expert review (quant method, data, agent loops).
Replaces the Neo4j design drafted the same day (deleted before commit) and the Neo4j parts of
`2026-12-14-nrvo-on-open-compute-design.md` as far as this app goes. No Neo4j server: the graph
lives in the analysis service's DuckDB store and the desk object's SQLite.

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

Finally, an **investment strategy improves itself in a Karpathy-style loop**: a simulated
portfolio runs over windows of 30–180 days, deciding from the graph; every decision goes in a
ledger; each window is scored; between windows an agent edits the strategy and keeps the changes
that score better.

The structure is a graph (exposure chains, reaction and co-movement networks, communities that
shift per window, label hierarchies), but at this scale (a few thousand assets, one user, batch
analytics) it does not need a graph database: edge tables, SQL and Python graph libraries do it.

## Decided (by the user)

- **Self-managed, free software only.** No paid services.
- **Approach A — split by who made the data.** _Authored_ data (anything an agent or person
  writes: exposure links with 10-K citations, labels, notes, write-ups, strategy code) lives in the
  market Worker's desk object, recorded in the change log so it can be undone. _Computed_ data
  (bars, patterns, seasonality, reactions, co-movement, communities, basket series, flags, fills,
  scores) is produced by a Python analysis service and only ever recomputed.
- **No Neo4j and no GraphRAG framework.** GraphRAG's useful step — an LLM summarising groups —
  is done by the user's agents through ops (labels, write-ups), which keeps the "apps never call
  an LLM" rule and makes every label undoable. 10-K text goes through `@nrvo/documents`.
- **Labels feed both the analysis and the dashboard.**
- **Each stock carries a standard taxonomy** ("such as GICS"; see Taxonomy for which).
- **The investment loop uses both kinds of window (option C):** fast iterations on past windows
  to learn, and live forward windows (paper trading) as the score that counts.
- **The strategy is code an agent edits, with an optional judgement layer:** the service runs the
  code deterministically (signals → target weights); an agent improves the code between
  iterations. An optional layer where an agent makes discretionary calls on top is scored
  separately, on live windows and post-cutoff data only.
- Simulated portfolios only: no real orders.
- Daily bars are the finest scale (rolled up to weekly and monthly); "sessional" means patterns
  across the year.
- Personal use, one user.

## Goals

- One computed store the analysis owns, and one authored store with undo, with an exact link
  between them: every computed output says which authored state and which runs produced it.
- **Point-in-time correctness:** any read can ask for the world as it was known on a date, for
  computed and authored data alike.
- Labels exact enough to measure (explicit membership, a hierarchy) and readable enough to show.
- A loop whose scores can be trusted: deterministic strategies, honest statistics, a clean
  holdout, and no hindsight in anything scored.
- Agents can walk the graph and read results through bounded ops.
- A foundation the later projects build on without changing its contract.

## Non-goals

- Intraday data; trading or broker integration; anything shared with other users.
- A graph database or ad-hoc graph query language (Neo4j's embedded Relate is the door left
  open).
- Running agents inside Nrvo: agents are the user's own Claude Code (replay agents in a sandbox,
  see the loop), as elsewhere in Nrvo.

## Anti-goals (a failure even if it works)

- An agent's or person's write that can't be undone (except ledger entries in effect, by design),
  or a computed result that can't say what produced it.
- I/O to the service inside an op's transaction (`run` awaits only `ctx.db`).
- **A scored result that used anything not known at the time:** future prices or adjustments,
  revised data, computed fits over later periods, authored data written later, or a model's
  memory of the period.
- A strategy promoted on noise: selected on the same windows it is scored on, or without
  accounting for how many versions were tried.
- Unbounded agent reads that can hang the service or return huge results.
- Service credentials reaching a browser or an agent's prompt.

## Constraints and facts

- New behaviour is an op; authorize inside it; MCP descriptions are agent documentation. The only
  non-op routes are the listed ones, so the Worker calls the service, never the reverse.
- An op's `run` is one storage transaction; external I/O goes in `prepare` or after commit.
- Workers reach Docker services on the open-compute host over HMAC-signed HTTP
  (`services/fetch`, contract in `packages/documents/src/service/`): follow that pattern.
- Python services exist (`apps/stt`: own pyproject, Dockerfile, CI job, contract doc).
- DuckDB: one writer process per database file, many readers; read-only connections;
  `enable_external_access = false` and `lock_configuration = true` to sandbox SQL; no statement
  timeout of its own (interrupt a running query from another thread). A run can write its own
  files, which readers attach read-only.
- Graph libraries: igraph + leidenalg (GPL; fine to import from MIT code) or NetworkX /
  graspologic (permissive). Leiden results vary unless the seed is pinned.
- Data realities (free, personal use; checked in the review):
  - Free daily-bar sources (yfinance, Stooq) mostly lack delisted stocks; Tiingo's free tier has
    some delisted history with symbol and request limits.
  - EDGAR: 10 requests/s and a declared User-Agent; the submissions API gives only a company's
    current SIC, but each filing's header records the SIC at filing time; XBRL `companyfacts`
    gives reported numbers.
  - ETF holdings: issuers publish current holdings only; SEC Form N-PORT data sets give quarterly
    holdings per fund, dated by filing.
  - Driver series: FRED (revised) and ALFRED (vintages as first released). Shipping indexes (Baltic
    Dry, Drewry WCI) are licensed; Freightos FBX is free only in part; FRED has freight PPI
    proxies.
  - The model running the agents has a training cutoff (June 2026 for the current model): data
    after it is the only period the model can't remember.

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
  the best future "Cypher without a server" view but is a month old. Later option: a rebuild-only
  Cypher view of the DuckDB tables.
- GraphRAG frameworks (Microsoft GraphRAG, LightRAG, nano-graphrag): text retrieval that calls an
  LLM while indexing; covers only the 10-K side, which agents and `@nrvo/documents` already cover.

How authored data reaches the analysis:

- **Pull at run time — chosen.** The Worker sends a snapshot of the authored state, stamped with
  its change sequence, when it starts a run. An undo just makes the next run differ.
- Push every change into a projection: needs the consistency machinery above.

What the loop improves (chosen with the user after the review):

- **Strategy code the service runs, an agent as editor, optional judgement layer — chosen.**
  Deterministic, cheap enough for hundreds of replay windows, comparable across versions.
- A discretionary agent deciding each simulated day: closer to an analyst, but the same version
  scores differently on the same window and every simulated day costs an LLM call.

## Design

### The pieces

```
workers/markets (name: builder)     Hono Worker on open-compute: account object + one desk object
  desk object (SQLite)              authored data with undo: exposures, labels, notes, write-ups,
                                    strategy code; windows and ledger; runs and schedules; ops
services/analysis (name: builder)   Python service, Docker: raw archive, DuckDB/Parquet store,
                                    ingest, analysis, graph algorithms, backtests, fills, scores;
                                    signed HTTP contract; only the Worker calls it
@nrvo/documents                     10-K snapshots, sections, search, quote anchors (in the desk)
web app                             the dashboard
```

### Time: two clocks on everything

Every fact has **valid time** (when it was true in the world) and **known time** (when the system
knew it). Scored work only ever uses what was known at the time.

- **Authored data is bitemporal.** Valid time is the dates an agent gives (`since`, `until`,
  citation dates); known time is the change log's write time. A snapshot can be taken **as of a
  sequence number or a date**: the authored state that existed then. **Scored replays use only
  the authored snapshot as of the window's start**; early on that means scored replays run on
  computed data alone, which is accepted. A replay that uses today's authored data with valid-time
  dates is an **exploration replay**, labelled as using hindsight, never scored.
- **Computed data carries its data horizon.** Every computed row has `data_through` (the last
  date of input it used), and every computed table declares its type:
  - `causal`: each row uses only trailing data (rolling betas and correlations, pattern events
    confirmed at the bar's close);
  - `windowed`: a fit over a period (communities, seasonal profiles, basket statistics).
    `asOf` returns only rows with `data_through ≤ asOf`. Full runs also write **point-in-time
  snapshots** of windowed tables on a fixed schedule (each month-end); a replay reads the latest
    snapshot on or before the simulated day. Community tracking matches each window only to earlier
    ones.
- **Raw data is stored as it was known.**
  - Bars unadjusted, with a corporate-actions table (splits, dividends, ticker changes,
    delistings); adjustment is applied as of the date asked.
  - Driver series by release date, using ALFRED vintages where they exist.
  - The **raw ingest archive**: every day's raw download kept unchanged from the first ingest
    (bars, universe lists, ETF holdings, SIC codes, driver releases), because free sources don't
    keep history. It is source data and is backed up; everything else can be rebuilt from it.
  - The **universe is defined as of a date** (listed, with a minimum dollar volume, on that date),
    never as today's tickers. Where delisted history is missing, replays report the survivorship
    gap for their period.

### Authored data (desk object)

- **Exposure:** from a reference entity (asset, company, sector, driver) to another, with a kind
  (supplier, customer, input cost, competitor, holding, route…), direction, a strength the agent
  judged, a citation date, and citations. Endpoints are reference-entity ids owned by the
  service; the op checks them in `prepare` and refuses unknown ids with the closest matches.
  - A citation is a `@nrvo/documents` quote anchor or, until the desk hosts documents (project
    3), a filing reference: SEC accession number, section and quoted text. Project 3 re-anchors
    filing references to quote anchors.
  - 10-Ks come from SEC EDGAR. When the desk hosts documents, `sec.gov` is a primary allowlist
    entry, so agents' filing proposals there are approved at once (the documents module's existing
    rule). Filings match the service's records by accession number.
- **Label:** stable id, name, description, level (0: about single assets; 1+: built from labels
  below), the specialist that wrote it, and evidence (exposure ids, quote anchors, computed results
  with their runs).
  - **Membership is explicit:** level 0 lists assets; higher levels list child labels (and may add
    assets). Each entry has optional `since`/`until` (valid time). **Ending** a membership sets
    `until` (it belonged, and no longer does); **removing** one deletes it (it was a mistake).
  - Labels form a hierarchy with no cycles.
  - **Weighting:** `equal` across all assets under the label, the hierarchy flattened, on each
    date. Other weightings are added when needed (no reserved values).
- **Note** and **write-up:** text referencing any of the above and computed results.
- Agents walk authored data with bounded read ops in the desk (neighbours, paths up to a depth, a
  label's tree), run as recursive SQL in the object.

### The analysis service

Python; its own pyproject, Dockerfile, CI job and `CLAUDE.md`; contract document in
`docs/developers/`. Owns:

- **Reference entities** (assets, companies, sectors, drivers, filings' metadata) with
  **permanent ids of its own** (never a ticker; tickers, names and listings are dated
  attributes); when a re-ingest or merger forces a remap, old ids map to new ones and are never
  reused. Authored rows pointing at an id that no longer resolves are listed in run results as
  orphans.
- **Daily bars** (unadjusted, plus corporate actions), rolled up to weekly and monthly.
- **Taxonomy:** each company's **SIC code** as a dated attribute (history rebuilt from filing
  headers), with SIC's hierarchy, plus the **Fama–French 49-industry** grouping mapped from SIC
  (free, a better grouping for returns). GICS is proprietary (MSCI, S&P) and not free to store; a
  licensed source could be added later as another scheme. ETFs are classified through their
  holdings (N-PORT, dated). Every taxonomy node is a basket the analysis measures, like a label.
- **Ingest** (scheduled after the close) is separate from analysis runs, and writes the raw
  archive first.
- **Computed results** (methods detailed in project 2): co-movement and communities on returns
  with market and sector factors removed and shrunk correlations; reactions and propagation traces
  as event studies on abnormal returns; pattern events per scale; seasonal profiles; basket series;
  flags with their evidence.
- **Runs.** `full` (nightly, after ingest) recomputes everything; `authored` recomputes what
  depends on authored data on top of a **base full run**. Outputs record the run id, the base run
  id (for `authored`) and the authored snapshot sequence. Each run writes its own immutable file
  set, attached read-only for reads, so readers never wait on a run and retention is deleting
  files. The service keeps recent runs and every run the snapshot says authored data references.
- **Backtests, fills and scores** for the loop (below).

**Contract** (HMAC-signed HTTP, `GET /healthz` unsigned; the Worker is the only caller):

- `POST /runs` — start a run (`scope`: `full` or `authored`) with an authored snapshot
  (exposures, labels with membership and dates, the run ids authored data references, its
  sequence and its time); answers a run id. Runs are serialized.
- `GET /runs/:id` — status, base run, snapshot sequence, what it produced.
- `GET /entities` — search reference entities, optionally `asOf`.
- `POST /read` — a named, parameterized read (series, reactions, communities, traces, flags,
  basket stats), with row and size caps. **Every read takes optional `asOf` and `mask` (a window
  id)**: `asOf` applies the time rules above; `mask` disguises ids and names for a replay window.
- `POST /query` — guarded read-only SQL for agents: read-only connection, external access and
  configuration locked, row and size caps, a timeout enforced by interrupting the query. Not
  available to replay windows (it can't be masked or limited in time).
- `POST /backtests` — run a strategy version on a set of windows (project 5a).
- Errors `{ code, message, permanent }`.

### How labels flow

1. Specialist agents, in several passes, read the graph and computed results through ops, then
   write labels, membership and evidence in the desk.
2. A run sends the current authored snapshot to the service; it builds basket series for every
   label and measures them like assets, and may raise flags on them.
3. The next pass reads those results and refines labels. A pass's bookkeeping (what it read,
   which run) is a note, so a pass is traceable and undoable.

### The investment loop

**Strategy.** Code in the desk (authored, versioned: every edit is a recorded change and creates a
version). The service runs it deterministically: inputs are point-in-time reads for the simulated
day, output is target weights. An agent edits the code between iterations. Every version tried is
kept in a **registry** with its parent, the agent's stated hypothesis, and the windows it learned
from.

**Judgement layer (optional).** An agent may adjust the code's target weights with discretionary
calls, recorded in the ledger as its own decisions. It is scored separately from the code, only on
live windows and post-cutoff data, with several runs per window where it runs on past data.

**The decision clock** (fixed for every strategy): a decision on day t sees data up to t's close;
it fills at t+1's open with a spread and commission; fills are capped at a share of average daily
volume; delistings and halts are handled (positions closed at the last price); returns include
dividends for positions and the benchmark; no shorting until a borrow cost is modelled.

**Windows.** A window has a kind (`live` or `replay`), a start, a length (30–180 days), a
benchmark (an index ETF, or a taxonomy or label basket), starting cash, the strategy version, the
authored snapshot (as of the start, for scored windows), and the model id of any agent involved.

- **Live windows** run forward in real time, several overlapping (a new one can start every
  week).
- **Replay windows** come from many random start dates across market regimes, split once into
  fixed **train** and **validation** sets and a **sealed holdout** that is used rarely and logged
  each time it is used.
- **The clean pool:** windows that start after the model's training cutoff are free of the
  model's memory and are the main validation and holdout data; it grows every day. Windows
  before the cutoff are for training and smoke tests. A model upgrade moves the cutoff; every
  window records the model id.
- **Disguise** (`mask`): entity ids, tickers and names replaced by per-window aliases. It is a
  cheap extra, not the defence: driver levels and market events date a period no matter what.

**Comparable windows (survivorship).** Free price data mostly omits companies that were delisted
or went bankrupt, which flatters past windows unevenly. Every window, replay or live, is built the
same way so windows can be compared:

- **One universe rule, applied as of the window's start:** the top N assets by trailing 60-day
  median dollar volume among those listed on that date (N = 1,000 by default; the rule is part of
  the window and recorded with it). Never "the assets that exist today", and never "assets with
  complete data through the window" — that filter is itself survivorship bias.
- **Delistings are returns, not gaps.** An asset whose data ends inside a window is closed at its
  last price plus a **delisting return**: the actual one when the source gives it, else a fixed
  convention by reason (0% for mergers and acquisitions, −30% for performance delistings, after
  Shumway 1997), recorded in the corporate-actions table with its source. A missing reason counts
  as a performance delisting.
- **Coverage is measured per window:** the share of the window's universe (by count and by
  dollar volume) with complete data, and how many delistings were known vs assumed. A window
  below a coverage floor (95% by dollar volume by default) is **not scored**; it stays available
  for exploration, marked.
- **Benchmarks come from the same universe:** besides the index ETF, each window's score is also
  reported against the equal-weight return of its own universe, built with the same data and the
  same delisting returns, so whatever bias remains affects strategy and benchmark alike.
- Coverage, the universe rule and the delisting convention are shown with every score, and two
  windows are compared only when their rules match.

**Replay agents run sandboxed:** no web, no file system, no memory, no repository, and only the
window's masked MCP tools (no `/query`). A strategy version is never scored on windows that
overlap, in calendar time, the windows it learned from (purged and embargoed).

**Ledger.** Each decision: instrument, side, size, reasoning, evidence (graph paths, labels, flags,
the run it read), and whether the code or the judgement layer made it. **Entries are append-only
once in effect:** undo works until the next open, never after — a deliberate exception so a score
can't be improved by rewriting history.

**Scores.**

- **Decision-level:** each ledger entry's forward abnormal return at 5, 20 and 60 days against its
  sector or label basket. Hundreds of observations instead of a few windows, and closest to the
  goal of finding moments to buy or sell.
- **Portfolio-level:** daily active returns over the benchmark, pooled across calendar time (not
  per window, since overlapping windows share most of their information), with confidence
  intervals; plus drawdown and turnover.
- **Baselines** every strategy must beat: buy-and-hold of the benchmark, random entries with the
  same turnover, simple momentum.
- **Selection:** parent and child compared on the same windows (paired), with a margin above
  noise; the registry's count of versions tried feeds a Deflated Sharpe Ratio. The **promotion
  rule is written down before the first run** and changed only by a recorded decision.
- **Two leaderboards:** replay (learning signal) and live (the score that counts). The dashboard
  shows both and how far they disagree.

### Agent and dashboard reads (ops in the Worker)

- Specific read ops, each forwarding to a named `/read` or running in the desk, with documented
  units and id sources.
- `market.query` forwards to `/query`; its description documents the tables (generated from the
  service's schema).
- Every computed result returned names its run, base run and snapshot sequence.

## Build order (each project planned separately)

1. **Foundation:** the service skeleton (raw archive layout, store, per-run file sets, contract,
   signing, `/runs` with an empty analysis, `/entities`, `/read` and `/query` with their guards,
   `asOf` and `mask` plumbing, `data_through` and table types); the market Worker with the desk
   object, the bitemporal authored tables (exposures, labels, membership, notes, write-ups) and
   their write ops with undo; snapshots as of a sequence or date; run scheduling; `market.query`.
2. **Ingest and analysis:** sources chosen (shipping-rate data checked first, since the headline
   example depends on it); the raw archive running daily from the first day; reference entities,
   bars, corporate actions, SIC history, Fama–French mapping, N-PORT holdings, driver vintages;
   rollups; the point-in-time analysis (factor-adjusted co-movement and communities, event-study
   reactions and propagation, patterns, seasonality, baskets, flags) and month-end snapshots.
   Built as four features, one after the other: (1) ingest core: the archive in use, known time, listings,
   bars with corporate actions, rollups, GSCPI, coverage; (2) reference data: SEC, FRED/ALFRED, SIC,
   Fama–French, N-PORT; (3) returns analysis; (4) event analysis. Shipping rates come as free proxies (GSCPI
   and the BDRY ETF), not container spot rates. The nightly starts from each desk's alarm, not a cron trigger.
3. **5a — the backtest harness:** strategy versions as code, the decision clock, fills and costs,
   windows and their train/validation/holdout split, the clean pool, scores and baselines, the
   registry and promotion rule, and **live baseline windows started as soon as this ships**, so
   live history accumulates while the rest is built.
4. **Agent tools and the specialist team:** the read ops, skills and agent definitions for
   labelling passes and write-ups.
5. **The dashboard.**
6. **5b — the agent loop:** the agent that edits strategy code, the sandbox for replay agents,
   the optional judgement layer, the two leaderboards.

## Testing

- Service: pytest for signing; the run pipeline with a fixture snapshot; the query guard (refuses
  writes, external access, configuration changes; caps and timeout); **point-in-time tests** (no
  read with `asOf` returns a row with `data_through` after it; adjustments as of the date; vintages
  by release date); algorithms on small fixture graphs with pinned seeds; the decision clock and
  fills on fixture bars.
- Worker: Workers-pool tests for the authored ops (write, undo, membership end vs remove,
  hierarchy without cycles), snapshots as of a sequence and a date, and run scheduling against a
  stub service.

## Left to the builder

- Names and folders; exact contract shapes; the DuckDB schema and file layout.
- Which graph library (prefer permissive licences unless a GPL one is clearly better).
- Schedules, caps, timeouts, retention.
- How the desk's bounded graph reads are shaped.
- Project 2's exact estimators (within the methods named above).
- Decided in project 2's ingest work: catalog attributes filter by `known_at`. A fact says when it
  was public and how we know (`published`, `observed`), or that nobody knows (`backfilled`): plain
  reads return those labelled, masked (scored) reads never. The rules are under "Known time" in
  `docs/developers/market-analysis-v1.md`.

## Calls made during design (not asked of the user)

- One desk object holds all authored data; the Worker calls the service, never the reverse.
- Exposure endpoints validated against the service in `prepare`.
- Labels: explicit membership, a hierarchy, `since`/`until` (end vs remove), evidence naming its
  runs, equal-weight baskets over the flattened assets.
- Citations: quote anchors or SEC filing references until project 3; `sec.gov` as a primary
  allowlist entry then.
- Permanent service-owned entity ids; orphans reported.
- Taxonomy: SIC with dated history from filing headers, plus Fama–French 49; ETFs via N-PORT
  holdings; taxonomy nodes measured as baskets.
- Point-in-time everything: bitemporal authored data, scored replays only on authored state as of
  the window's start; `data_through` and table types for computed data; month-end snapshots;
  unadjusted bars with corporate actions; ALFRED vintages; a daily raw archive; universe as of a
  date; survivorship gaps reported.
- Runs: `full` and `authored` on a base run; per-run immutable file sets; referenced runs kept.
- Comparable windows: one universe rule as of the start (top 1,000 by dollar volume), delisting
  returns (actual, else 0% mergers / −30% performance), per-window coverage with a 95% floor
  for scoring, a same-universe equal-weight benchmark, scores shown with their rules.
- Loop: deterministic decision clock; train/validation/sealed holdout; the post-cutoff clean pool
  as the main validation; disguise as a cheap extra; sandboxed replay agents without `/query`;
  purged and embargoed scoring; decision-level and pooled portfolio scores with confidence
  intervals; baselines; a version registry with Deflated Sharpe; a promotion rule fixed in
  advance; append-only ledger once in effect; the backtest harness and live baselines built before
  the agent tools and dashboard.
- Ad-hoc agent queries are SQL over the computed store, not a graph query language.

## Open risks

- **Statistical power:** even done right, months of live data say little about a strategy's
  edge; confidence intervals will be wide for a long time. The decision-level score helps most.
- The clean pool is small until it grows (about five months at the current model's cutoff).
- Delisted history from free sources is partial; some periods will carry a survivorship gap.
- Shipping-rate data may only be available as proxies for free.
- Agent accuracy writing SQL (named reads first, a documented schema).
- Leiden variability (pinned seeds; tracking only against earlier windows).
- A sandbox for replay agents (no web, files or memory) and a credential limited to one window's
  tools may need features the host and the agent runner don't have yet (project 5b designs them).
