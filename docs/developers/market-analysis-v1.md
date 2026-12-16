# Market analysis contract v1

The contract between the markets Worker (`workers/markets/src/analysis/`) and the analysis service
(`services/analysis`). There are two callers: the Worker, and the operator's command line on the service's
own host, which starts and follows ingests and signs its requests with the same secret. The service never
calls the Worker. A change updates the service, the Worker's mirror, this document and the fixtures in one
commit. This version covers signing, `/healthz`, the error shape, `/ingests`, `/runs`, `/read`, `/entities`,
`/query` and `/schema`.

**Owners.** Every run belongs to an `owner`: the desk that asked for it (its team id, `team_<14>`, an
`Id`). Runs, reads and queries carry it, and an owner only ever sees its own runs: another owner's run
id answers exactly as an id never issued. Runs from before owners existed belong to `unowned`, which is no
desk's id, so no desk reads them.

**Upgrades.** The service upgrades its catalog in place at start, after copying the closed file to `backups/` in
its data directory. A catalog newer than the service's code is refused at start. The raw archive is never
touched, and a run's frozen files are never rewritten: those from before known time (below) are read with the
rule the upgrade uses.

## Signing

Every route but `/healthz` is signed with a shared secret (`ANALYSIS_SECRET`). The headers are
`x-nrvo-ts` (milliseconds since the epoch, decimal) and `x-nrvo-sig`: the hex HMAC-SHA256 of

```
${method}\n${path}\n${ts}\n${sha256hex(body)}
```

`path` is the URL path without the query string, exactly as sent: the service signs what it
receives, with no normalization. Ids that go in a path (run and ingest ids) are `[a-z0-9_]`, so a path never
needs percent-encoding. An empty body hashes the empty string. A
timestamp more than 300 s from the service's clock is refused. The TypeScript side is
`packages/kernel/src/sign.ts`, the Python side `services/analysis/src/analysis/sign.py`. Test
vector: secret `test-secret`, `POST`, `/runs`, ts `1700000000000`, body `{"a":1}` gives
`d145f6f58e676b7fafdd4e69fe44aac3302caf4a886a6b90fad9d412a62f63e3`.

## GET /healthz

Unsigned. `200 {"ok": true}`.

## Wire format

Wire JSON is camelCase. Dates are `YYYY-MM-DD` (a real date); times are ISO 8601 UTC with
milliseconds and a literal `Z` (`2026-12-15T22:30:00.000Z`; no offsets, no naive times). Entity ids, run
ids, ingest ids, a `key` and the `owner` match `[a-z0-9_]+`. **Authored ids** — the ids of a desk's exposures,
labels and memberships, made by the Worker — match `^[a-z0-9_.]{1,128}$` (the Worker's are
`<prefix>_desk.team_<14>.<14>`; the service does not depend on that layout); they never appear in a path. Anything else answers `422 invalid_request`.

## Ingest

An ingest is one download of market data by the service, from its public sources into its own stores. It
belongs to no desk: the data is the same for every owner. **Each download is archived before it is loaded:**
the bytes as received go to the raw archive first, and the stores are only ever filled from the archive, so
they can be rebuilt without the network.

The sources:

- `listings`: the exchanges' listings files (which symbols exist, their names, what was delisted);
- `drivers`: driver series (today the NY Fed's GSCPI index);
- `bars`: daily prices and volumes with splits and dividends, per symbol;
- `companies`: what the SEC says about the companies of the listed assets: their numbers (CIK), names and tickers, and
  the industry code (SIC) in the header of each annual report.

Fixtures: `services/analysis/contract-fixtures/ingest-request.json` and `ingest.json`.

### POST /ingests

Body `IngestRequest`:

```
IngestRequest { key: string, sources: ["listings"|"drivers"|"bars"|"companies"] | null (default null: all of them;
                never an empty list), symbols: [string] | null (default null; 1..2000),
                allSymbols: bool (default false) }
```

`symbols` and `allSymbols` say which symbols `bars` and `companies` cover; they change nothing for the other sources.

- `symbols`: tickers as the listings files spell them (`BRK.B`, `ABR$D`). The full history of each is fetched
  the first time, and once an answer was loaded, it is tracked: every later ingest keeps it up to date.
  So is an asset that takes the symbol of a tracked one, and the new id of a pair (see Joined assets) whose old id is
  tracked, as long as the pair is `proposed` or `unsure`: a verdict needs its closes. Once it has an answer it stays
  tracked, also when the pair is rejected or the join undone; a pair rejected before that adds nothing.
- `allSymbols: true`: the same for every listed symbol. Sent together with `symbols` it is
  `422 invalid_request`.
- With neither, they cover the assets already tracked.

Answers `200` with an `Ingest` at once; the ingest executes later, on the service:

```
Ingest { ingestId, key, status: queued|running|done|partial|failed, requestedAt: string (ISO time),
         startedAt, finishedAt: string|null, sources: [IngestSource] }
IngestSource { source: listings|drivers|bars|companies, status: pending|running|done|failed|unconfigured,
               startedAt, finishedAt: string|null, message: string|null,
               requested: int, fetched: int, failed: int, rows: int }
```

- **Idempotent by `key`:** a second `POST` with a key the service already knows returns that ingest as it is
  now and starts nothing, whatever else the body says. Keys are global. The Worker's nightly key is
  `nightly_<yyyymmdd>` (the night's UTC date), the same from every desk, so the desks share one ingest.
- **`status`:** `queued` (accepted, waiting), `running`, then one of `done` (every source is done), `partial`
  (some sources failed) and `failed` (all of them failed). A source is `unconfigured` when the operator has not set
  what it needs (`companies`: `SEC_CONTACT`); it was not asked and does not count, unless no other source was asked for:
  then the ingest is `failed`. An ingest has **finished** when it is `done`,
  `partial` or `failed`.
- **`sources`** has one entry for each source asked for. One source failing never stops the others. `requested`,
  `fetched` and `failed` count symbols for `bars`, answers of the SEC for `companies` and files for the others; `rows` is the number of rows
  loaded. `message` says why a source failed. A `done` source can still have `failed` symbols: `message` then
  names the first ones.
- **`bars` needs the listings of the last session:** a symbol can pass to another company, and only the listings show
  it. When the newest listings file is older than the last closed session (its download failed, or `bars` was asked for
  alone), `bars` fails without a request and the next ingest catches up. Bars from after the day of the listings an
  answer was fetched with wait for the next ingest.
- **An unusable source fails:** `bars` stops at once when the source says that it does not want the requests (401, 403, 451,
  999, repeated 429, or an error in its own form that says so). After 3 symbols in a row that cannot be reached, or 5
  answers in a row that are neither a chart nor about the symbol, it asks for one that it gave before: when that does
  not come either, `bars` stops, else the failures were those symbols' own. It is also `failed` when almost none of the
  symbols gave a usable answer. One bad answer fails its symbol only. Symbols that failed last time are asked for last.
- **How much is asked for:** one request per asset and night, for the last month, or from the last bar or an action in doubt
  (see Market reads) when that is longer. Every 28 days, spread over the assets, it covers a year.
- **`companies`** asks for the SEC's list of tickers, then, for each company of the symbols, its submissions, their older
  pages and the headers of its annual reports. It asks again for the submissions after 28 days, or when the company's
  name or tickers changed, and for what failed after 28 days; a report is read once. A nightly ingest stops after 900 requests
  (repeated ones count) or 30 minutes, whichever comes first, and the next one goes on from there. What got no answer is asked for after the
  rest in the next ingests, and after three of them only every 28 days; but of the submissions that got none once, three go before
  the reports. Then comes what had a useless answer before, and last what the SEC refused. `message` says how many addresses wait
  after no answer or a refusal. After 3 in a row without an answer it asks for something that
  came before: when that does not come either (or the same happened three times in a row), the source fails, else the failures were
  those addresses' own. It also fails, at once, when the SEC refuses (403, or 429 again and again), when the list of tickers cannot be used, and
  after useless answers about 5 companies in a row, unless the last had one before and something that came still comes.
- **Order:** one ingest executes at a time. A backfill (an ingest with `symbols` or `allSymbols`) lets the other
  waiting ingests go first between its batches, so it never holds up a nightly one.
- **Restarts:** an ingest survives a restart of the service: it resumes, and does not fetch again what it
  already has.

### GET /ingests/{ingestId}

`200` with the `Ingest` as it is now; `404 unknown_ingest` (`permanent: true`) when the id was never issued.
The Worker does not call it.

## Runs

Fixtures: `services/analysis/contract-fixtures/snapshot.json` and `run-request.json`.

### POST /runs

Body `RunRequest`:

```
{ key: string, owner: string (the desk id), scope: "full" | "authored", baseRunId: string | null,
  afterIngest: string | null (default null), snapshot: AuthoredSnapshot }
AuthoredSnapshot { seq: int, at: string (ISO time), exposures: [Exposure], labels: [Label],
                   memberships: [Membership], referencedRunIds: [string] }
Exposure   { id (authored), fromId, toId, kind: supplier|customer|input_cost|competitor|holding|route|other,
             effect: positive|negative|unknown, strength: number 0..1, citationDate: string|null, knownAt }
Label      { id (authored), name, level: int >= 0, specialist: string, weighting: "equal", knownAt }
Membership { id (authored), labelId (authored), memberKind: asset|label,
             memberId (an entity id for asset, a label's authored id for label),
             since: string|null, until: string|null, knownAt }
```

Answers `200` with a `Run` at once; the run executes later, one at a time, on the service:

```
Run { runId, key, owner, scope, baseRunId: string|null, snapshotSeq: int, snapshotAt: string (ISO time),
      status: queued|running|done|failed, startedAt, finishedAt: string|null, error: string|null,
      orphans: [ { source: "exposure"|"membership", id (authored), entityId } ] }
```

- **Idempotent by `key`:** a second `POST` with a key the service already knows returns that run
  unchanged and starts nothing, whatever else the body says. Keys are global (the Worker makes them
  from unique row ids): a known key sent with another `owner` is `422 invalid_request`.
- **`afterIngest`:** the `key` (not the id) of an ingest. The run stays `queued` until that ingest has finished,
  whatever its result; other runs do not wait for it. A key the service does not know is
  `422 unknown_ingest` (`permanent: true`), so a caller starts the ingest first. Null: the run waits for no
  ingest.
- **`snapshotAt`** is the snapshot's `at`: when the authored data the run is built from was taken
  (the time of change `seq` on the desk).
- **Statuses:** `queued` (accepted, waiting), `running`, `done`, `failed` (`error` says why). A
  run left `queued` or `running` by a restart becomes `failed` with `error: "interrupted"`, except one with
  `afterIngest` that had not begun: it stays `queued` and executes as it would have.
  `startedAt` is when the run was accepted, replaced by when execution began.
  No run begins while the service builds its market store again at start: until then they stay `queued`, also over
  another restart, and then they have its data. If it cannot be built, they run without market data.
- **Scope:** `full` recomputes everything. `authored` builds on a base run of the same owner:
  `baseRunId` if given, else the owner's latest `done` full run. The base used is returned as
  `baseRunId`. Failures: `no_base_run` (the owner has none), `unknown_base_run` (`baseRunId` is not a
  `done` run of the owner).
- **Orphans:** entity ids in the snapshot that the catalog cannot resolve (aliases are followed, as known when the run
  executes).
  `exposure` orphans carry the exposure `id` and the missing `fromId` or `toId` as `entityId`;
  `membership` orphans (asset members only) carry the membership's own `id` and the `memberId` as
  `entityId`. Orphans do not fail a run.
- **Retention:** after each `done` full run the service keeps, for every owner, its latest
  `RUN_RETENTION` full runs (at least 1; the service refuses to start otherwise), the authored runs built on them and every run named in `referencedRunIds` of a kept
  snapshot; older runs are deleted and answer `unknown_run`.
- A run leaves two read-only files, `runs/<runId>.duckdb` and `runs/<runId>.cat.duckdb` (the
  catalog as it was when the run executed), so a read reproduces from its run.

### GET /runs/{runId}

`200` with the `Run`; `404 unknown_run` when the id was never issued or has been pruned. The Worker
asks only for run ids it got from its own `POST /runs`.

## Reads

### POST /read

Body `ReadRequest`; answers `200 ReadResult`. Fixture: `services/analysis/contract-fixtures/read-request.json`.

```
ReadRequest { name: string, owner: string (the desk id), params: object (default {}),
              asOf: string|null (YYYY-MM-DD), mask: string|null ([a-z0-9_]+, the replay window id),
              runId: string|null, limit: int (default 200, 1..2000) }
ReadResult  { runId, baseRunId: string|null, snapshotSeq: int, snapshotAt: string (ISO time),
              rows: [object], truncated: boolean }
```

- **Which run:** with `runId`, that run, which must be a `done` run of `owner` (else `422 unknown_run`,
  the same answer as for an id never issued, also when its files have been pruned). Without it, the
  owner's `done` run of any scope that finished last. With no `done` run of the owner: `422 no_run`,
  `permanent: false` (retry after a run finishes). `runId`, `baseRunId`, `snapshotSeq` and `snapshotAt`
  in the result name the run that produced the rows.
- **`asOf`:** a day D, meaning the **end of UTC day D**. Rows of computed tables are those whose
  `data_through` is on or before it (`causal`), or the latest `pit_date` snapshot at or before it with
  `data_through` on or before it (`windowed`); entity attributes are those valid on D and known by the end
  of D (see Known time). An `asOf` before any data gives no rows, not an error; without `asOf` computed
  tables are unfiltered, and attributes are as of today. Entity attributes come from the catalog frozen when
  the run executed, never the live one. `asOf` does not filter the authored snapshot by when it was
  written: a result whose `snapshotAt` is later than `asOf` may contain hindsight and must not be used to
  score a past window.
- **Known time.** Every entity attribute has a valid time (`valid_from`, and `valid_to`, exclusive) and says
  when it was public and how we know, its **basis**:
  - `published`: the source or the market gives the time the fact was public; that is `known_at`;
  - `observed`: no such time is given, but the service saw the fact at `known_at`;
  - `backfilled`: history filled in later, with nothing to say when it was public; `known_at` is null.

  For `asOf` D:
  - a `published` or `observed` fact counts only when the UTC day of its `known_at` is D or earlier, so no
    read returns a fact dated as known later;
  - an **unmasked** read counts a `backfilled` fact by valid time alone and labels it (`knownAt: null`,
    `knownBasis: "backfilled"`; `backfilled: true` on an entity hit). It is right for the day, but may not
    have been public by then;
  - a **masked** (scored) read leaves `backfilled` facts out before choosing, always, so an older dated fact
    is returned in place of a newer backfilled one, or nothing.

  Of the facts of one entity and attribute that count, one is chosen: the latest `valid_from`, then the latest
  `known_at` (a backfilled fact last), then the last recorded. Facts are only ever added: a correction is a new
  fact with a later `known_at`, and a fact without a value says the attribute ended on its `valid_from` (a
  delisted asset's ticker, a delisting that was taken back), which gives no row. Facts from before known time
  existed are `backfilled` when they were recorded on a day after their `valid_from`, else `observed` at the time
  they were recorded. Seeded facts (`analysis.seed`) are `published` when the seed has `known_at`, else
  `backfilled`.
- **Reads (project 1):**
  - `run.orphans`: rows `{source, id, entityId}`, the run's orphans.
  - `entity.attrs`: `params.ids` (`[string]`, required); rows `{entityId, attr, value,
    knownAt, knownBasis}`, the attributes valid on `asOf` and known by then, as under Known time (`ticker`, `name`, `sic`, `exchange`, `listed`, `delisted`, `delist_reason`; `cik` of a company; `company`, the company id of an asset).
    `knownAt` is an ISO time, null when `knownBasis` is `backfilled`, and in every row of a masked read: the exact
    time of a publication can identify the entity. Unknown ids give no rows. An old id of a joined asset gives the
    attributes of its live id, under the id asked for (see Ids under Market reads); before the day the join was known it
    gives its own.
- **Market reads:** see Market reads below.
- **Company reads:** see Company reads below.
- **Caps:** at most `limit` rows and 256 KiB of compact JSON; rows are cut from the end and
  `truncated` is `true`. A `limit` above 2000 or below 1 is `422 invalid_request`. Rows are JSON-safe
  (dates are `YYYY-MM-DD` strings).
- **`mask`** (replay windows): every value in a read's entity columns (`entityId` above) is replaced by
  `"x_" + hex(hmac_sha256(MASK_KEY, windowId + "|" + entityId))[:12]`, the same entity giving the same
  value in one window and a different one in another; `entity.attrs` returns only an allowlist of attributes (today `sic`); `ticker`, `name`, `exchange`,
  `listed`, `delisted`, `delist_reason`, `cik` and `company` are dropped, and a new attribute is hidden until it is added. Backfilled facts are never returned.
  `run.orphans` masks the orphan `id` as well as `entityId`. As a last guard, a masked result containing
  anything shaped like a real entity id is refused with `500 mask_leak` (`permanent: true`).
  Request `params` still carry **real** ids (they are matched before masking), so a replaying caller
  sends real ids and receives masked ones. `/query` is never available with `mask`. Rows are ordered by the masked id.
  **Masking hides ids and names, not identity:** prices, dates, splits and dividends are exact, so whoever knows the
  market can recognise an asset from them.
  **Masked reads fail closed on hindsight:** a request with `mask` and no `asOf`, or whose run's
  `snapshotAt` falls on a day after `asOf`, is refused with `422 hindsight` (`permanent: true`). So is any masked
  `ingest.coverage`, `ingest.status` or `company.coverage`: they describe the service as it is today.
- **Errors:** `422 unknown_read` (permanent; the message lists the known names), `422 unknown_run`,
  `422 no_run` (not permanent), `422 no_market_data` (not permanent; a market read of a run made without market
  data: start a new full run), `422 hindsight` (permanent), `422 invalid_request` (bad body, or `params` that do not fit the read),
  `503 read_failed` (`permanent: false`; the run's files exist but could not be opened, or the market store is being
  rebuilt and does not yet hold what the run read).

### Market reads

Reads of prices, splits and dividends, economic drivers, and of what the service has collected.

**Which data.** A run records how far the market data went when it executed (`run.run_info.market_seq`; an authored
run takes its base's). Its reads never look past that, so a run gives the same answers however much is ingested
later, and after a rebuild of the store. To see newer data, start a new full run. A run from before there was market
data answers `422 no_market_data` (`permanent: false`).

**What was known by `asOf` D** (the end of UTC day D; today when absent), the same for every read:

- a bar is public on its own date, a split or dividend on its ex-date, whenever the service downloaded it;
  such rows carry no `backfilled` label, unlike the catalog's: that the date itself says when they were public is the
  rule, and masked reads return them;
- a correction (another price or amount, an action that was taken back, moved or added late) is known on the day the
  service downloaded it: before that the earlier version is returned;
- a split or dividend that is missing from an answer covering its day is **in doubt**: it stays valid, and the next
  downloads reach back to it, until a second answer at least 7 days after the first still lacks it, or at once when the
  answer has it on another day: the same split on a day without one, or a dividend of the same amount on a new day that is
  nearer than half the distance from the missing dividend to the asset's dividend next to it, the nearer of the two, and
  nearer than 45 days (3 days at most for an asset with only one). Any other dividend in the answer says nothing about
  the missing one. A dividend that was postponed by more can so be counted on both days for up to about 5 weeks. Then it is taken back, known on that download's day. `ingest.coverage` by asset counts them
  (`actionsInDoubt`);
- an answer of the source that does not continue the stored history is not loaded: its closes differ by one
  ratio over all the common days or over the first of them, it has no day in common, or it lists a split that its
  volumes or dividends do not carry yet. The asset gets no new bars until the source agrees again; `ingest.coverage` by asset and the
  ingest's `message` give the reason;
- an asset that took a symbol another one had before, as the listings files show, has nothing from up to the day
  of the first file with the new holder (its `symbolSince`): the source may go on giving the old company's bars
  and actions under that symbol, or carry them over to the next one. An asset without bars gets its first ones
  more than 7 days after that day, when the source has settled, from its first day with trading on. Bars from
  before are there only when they continue the ones already stored for the asset: the same closes, the same
  volumes on three days with trading, and no split among them that does not fit the stored bars. A dividend of
  those days that is not stored is left out. If its stored bars end before that day and the answer does not
  continue them, the answer is not loaded. Both are reported as above;
- a driver is returned as one whole release (a **vintage**), the latest downloaded by D. Before the first
  download there are no rows: the index is revised, and what was published then is not known;
- prices are adjusted only for splits and dividends with an ex-date on or before D.

**Precision.** The source adjusts old values for later splits and rounds them, which could show on day D that a split was
still to come. One rule for all assets hides that as far as the source's precision goes. `volume` is given to three significant digits and in hundreds of shares for every asset (a traded volume
is at least 100; 0 stays 0), in all reads and in `mkt.*`: sums of it are as exact as that. For an asset that trades under about 1,000 shares a day it
is too coarse for a liquidity screen. A price is the simplest number that the source's value stands for: in cents, then in
64ths of a dollar, then in more decimals, 4 at most from 1 USD up and 6 below. A dividend has 4 decimals at most,
rounded when it was paid in more; one below 0.0001 is given as 0.0001.

What the source has rounded away is lost. It gives 6 decimals after adjusting, so with F new shares since for one old, an
old price or dividend is known to F millionths of a dollar. From about F = 100 on any price or dividend can lose its 4th
decimal, from a few hundred on a price also its 3rd, and from about 1,500 on a 64th; whole cents stay right until several
thousand. A dividend paid in more than 4 decimals can differ by 0.0001 after smaller splits too, but nothing in the
amount shows that. After a very large reverse split (about 1:1000) small old volumes are 0 at the source and stay so. So
what can still tell of later splits, in prices, volumes and dividends, takes about 100:1 or more, all of them together.
One exception: a price below 1 USD with a real 5th or 6th decimal, finer than the ticks shares are quoted in, loses the
6th from 2:1 on and the 5th from about 10:1 on.

**Before the listing.** When the listings files showed an asset's listing begin (a symbol that was not in the files
before), the source can still have bars from before that day: the company's own from another market, or those of an earlier company with that
symbol. Nothing tells them apart, so they are kept and marked: `beforeListing` is true on such rows of `bars.series` and
`actions.list`, whatever `asOf` (a period is marked when any of its days is). Masked reads leave them out.

**Ids.** `ids` are entity ids, 1 to 20. Unknown ids give no rows.

**Joined assets.** When a company changes its name and its ticker, the listings files show one asset leave and another
one come. When the operator has confirmed that the new id continues the old one (see Joins under Company reads; the service joins
nothing by itself), an **alias** says so: `since` is the first day that is the new id's, normally the day of its first listing, and
`known_at` when it was confirmed. An alias counts for `asOf` D only when the UTC day of its `known_at` is D or earlier. For an
earlier D every read gives exactly what it would give without the alias: two assets, each with its own rows. It can be **undone**:
for D from the UTC day of that on, the two are apart again, and for the days in between they stay joined. A run knows the decisions
that its frozen catalog has.

When the listings files list the old id on `since` or later, the alias is **set aside** from the day that was known: both ids stand
for themselves, each with its own rows. Without a decision it stays so also when the old id is delisted once more; the operator can undo the
alias and join the two again with a later `since`. `company.coverage` reports it.

From that day on the two are one asset with one history, and either id, or any in a chain of several, answers with all of it, in
rows that carry the id **asked for**. The last id of a chain is the **live** one. Each day of the history is of one id only:

- before `since`, the days from the old id's first bar to its last one are the old id's;
- all other days, and everything from `since` on, are the new id's. Its bars from before its own listing are still marked
  `beforeListing`, and masked reads leave them out;
- splits and dividends follow the same days, by ex-date;
- an old id without bars has no days: all are the new id's;
- in a chain the oldest join comes first, and the next one adds to the history that it gives.

Adjustment runs over the whole history, so a split on `since` changes the old id's bars too. Aliases that go in a circle lead to
nobody: those ids give no rows. A driver's values are never joined: an old id gives those of the live one.

Rows are ordered by `entityId` and then by date, ascending. Days are `YYYY-MM-DD`; `from` and `to` are optional and
both included. `limit` and the 256 KiB cap cut from the end (`truncated: true`): ask for fewer ids, or go on with
`from` set to the day after the last one returned for an id. Unknown params are `422 invalid_request`.

- **`bars.series`**: `params { ids, interval: "1d"|"1w"|"1mo" (default "1d"), adjust: "none"|"split"|"full" (default
  "split"), from, to, last: 1..2000 }`; rows `{entityId, date, open, high, low, close, volume, beforeListing}`, for `1w` and `1mo`
  also `{through, sessions, complete}`. Prices are USD per share, `volume` is in shares; a `volume` of 0 means
  that the source reports no trading that day, and its bar then usually repeats the last price; `open`, `high`, `low` and
  `volume` can be null: the source has none, or one that cannot be (0, or a high below the close).
  - `last` keeps the newest n rows of each id, after `from` and `to`.
  - `adjust`: `none` is as traded; `split` divides prices and multiplies volumes by the later splits, up to D;
    `full` also takes the later dividends out of the prices, so a change between two days is the total return.
    Adjusted prices therefore depend on D: never mix rows of two `asOf` days.
  - `1w` and `1mo` are made from the adjusted daily bars: `date` is the period's first day (a Monday, or the 1st),
    `through` its last session so far, `sessions` their number. `from` and `to` compare with that `date`, so a
    period is never cut in two. `complete` is true once no more sessions can come: the period's last weekday is
    neither after D nor after the last session known by D of any asset, and the asset has a bar on the period's last
    session or a later one. A period that ends on a holiday is therefore complete only once a later session is there,
    and the one in which an asset's bars stop early never is. `open` is null when the first session's is, and `high`,
    `low` and `volume` when any session's is.
- **`actions.list`**: `params { ids, kinds: ["split"|"dividend"] (default both), from, to }` (by ex-date); rows
  `{entityId, exDate, kind, ratio, amount, knownOn, beforeListing}`. `ratio` (splits) is new shares per old one; `amount`
  (dividends) is USD per share as paid, not adjusted for later splits; the other one is null. `knownOn` is the
  ex-date, or the download day of a corrected version.
- **`drivers.series`**: `params { ids, from, to }`; rows `{entityId, date, value, vintage, knownBasis}`. `vintage` is the
  day the release was downloaded. The one driver today is the NY Fed Global Supply Chain Pressure Index (GSCPI):
  monthly, dated on the month's last day, in standard deviations from its average.
- **`ingest.coverage`**: `params { by: "summary"|"year"|"asset" (default "summary"), ids (with "asset", and only then) }`.
  It says counts, never a share alone. Never masked (`hindsight`). A joined asset counts once, under its live id, with its
  whole history: its old ids are no assets of their own, and neither `delisted` nor in `delistedWithoutBars`.
  - `summary`: one row `{assets, listed, delisted, unknown, delistedWithoutBars, listedInFiles, symbolsReused,
    barsBeforeListing, bars, firstBar, lastBar, listingsSince, barsSince, note}`. `assets` have bars, and `listed`, `delisted` and `unknown` divide them; `listedInFiles` counts the assets
    the listings files show as listed, with or without bars here; `symbolsReused` counts the
    assets with bars whose symbol another one had before (see `asset`), `barsBeforeListing` those with bars from before
    their listing. `listingsSince` is the day of the first listings file (null: none by D) and `barsSince` the download
    day of the first bars. `delistedWithoutBars` counts the companies that the files showed, and that were delisted
    before their bars were ever downloaded; `assets` does not include them. `note` says in words what that means.
  - `year`: one row per calendar year with bars `{year, assets, delisted, delistedWithoutBars, survivorsOnly}`: assets
    with bars in that year, how many of those are known by D to be delisted, and how many without any bars were delisted in that year or
    later. `survivorsOnly` is true for every year before the one in which both listings and bars were first collected, for
    that year too when that was after its first trading week, and for any in which only `delistedWithoutBars` is above 0.
  - `asset`: one row per id `{entityId, firstBar, lastBar, sessions, missingSessions, firstTradeDate, status,
    listedSince, barsBeforeListing, actionsInDoubt, symbolSince, formerHolder, nextHolder, lastFetchStatus, lastFetchAt, lastFetchError}`. `missingSessions` counts
    the days between the first and the last bar on which some asset in the store traded and this one has no bar:
    with few assets in the store it can miss gaps. `firstTradeDate` is the source's, as the run has it (null when
    after D; of a joined asset the earliest of its ids'). `status` is `listed`, `delisted`, or `unknown` (no listings file has shown it, or its symbol has
    passed to another asset). `listedSince` is the first file day of a listing that the files showed begin (null: it was
    in the first file); of a joined asset it is the first listing of its ids, null when one of them was in the first file.
    `barsBeforeListing` is how many bars are marked `beforeListing`. `symbolSince` is the first file day of the last symbol the asset took that another
    one had before, and `formerHolder` the id that had it; `nextHolder` is the first id that took a symbol over
    from this one. Both are live ids, never one that this asset is joined with, and null when there is none. A new name on the same symbol is taken for a rename only
    within 10 days of the last file, and when just legal forms differ or it keeps more than half of the old name's
    words, one of them in few names, and no other symbol came to as many of them in the same file. Any other is a
    new asset. So the two can be one company under a new name, whose history, as long as no alias joins them, ends with the
    one id and begins with the other; and when the change was before the first listings file, earlier bars may be the former
    holder's. Look at both before you use a long history. An asset without bars has `sessions` 0; one of which
    nothing was known by D has no row. The last fetch (`ok` or `failed`) is **live**, not the run's: only the last
    attempt is kept, so it is null when that was after D.
- **`ingest.status`**: `params { last: 1..100 (default 5) }`, the newest ingests first, one row per ingest and source:
  `{ingestId, key, status, requestedAt, startedAt, finishedAt, source, sourceStatus, sourceStartedAt,
  sourceFinishedAt, message, requested, fetched, failed, rows}`, as under Ingests. It is the service's **live** state,
  whatever the run and `asOf`, and needs no market data. Never masked (`hindsight`).

### Company reads

A company is an entity of its own (kind `company`), made from its SEC number (CIK). An asset has one through its attribute
`company`. These reads need no market data. `ids` (1 to 20) are ids of assets or of companies.

**What is known when.**

- The **industry code** (SIC) comes from the header of each annual report (10-K, 20-F, 40-F and their variants), which keeps the code of its
  day. It is `published`, known from the report's acceptance by the SEC, but not before 06:00 in New York on its filing date: what is sent
  after 17:30 gets the next business day as its filing date, and EDGAR gives it out from then on. A header without an acceptance time
  counts from the end of its filing day in New York. The code in the SEC's current submissions is `observed` on the download.
- The **link** from an asset to its company is `observed` when the SEC's list of tickers was first seen to have it. What it was before
  (from the company's first filing on) is `backfilled`. So a masked read has no industry for an asset before the first list was
  loaded; asked by the company's own id it has the codes of the reports.
- **Names** come from the headers (`published`), from the SEC's record of former names (`backfilled`) and from the list of tickers (`observed`).

**Joins.** The service never joins two assets. It **proposes** pairs, and the operator confirms, rejects or undoes them with a command of
the service (`python -m analysis.ingest joins`); no route does. A proposal, a doubt and a rejection change no read but `company.coverage`, which reports them. A confirmation makes
the alias that Joined assets (Market reads) describes. It counts from the UTC day it was made on, that whole day included, and an undo from the
UTC day of the undo: a pair joined and undone on one day was never joined for any read.

A pair is `proposed` when all of this holds:

- the SEC's list gave both assets the same company while they were listed;
- the new one was first listed on the day the old one was first absent, and the old one stayed absent for 5 file days;
- each exchange name begins with one of the SEC's names of the company, and what follows (without legal forms and the par value) says nothing
  but common stock, ordinary shares or American depositary shares, with the same class letter, or none, on both sides, and for ADSs the
  same shares represented; both sides must say the same of the three;
- no other asset of the company came or left within 7 days, unless its name says that it is something else (a warrant, right, unit, preferred, note);
- the last close of the old one and the first close of the new one, both within 10 days of the change, differ by at most a factor of 1.5 after the
  splits in between.

A pair is `unsure`, with every reason, when one of these fails and something still connects the two: they are of one company by the SEC's
list, with at most 30 days between leaving and coming; or the old one's exchange name agrees with a name of the new one's company (with no
company, or another company number, of its own), or the new one's with a name of the old one's company; or the SEC's list gives
the new symbol to the old one's company under a name that the exchange's does not agree with. A later list can change a verdict: prices, for
example, come later.

**What an operator cannot confirm,** because the joined history would hide real prices: a second old id for a new id that already continues
another one (a chain is fine), a day `since` on or before the old id's last day in the files, and a fund on either side. A new id that was listed, or
has bars of its own, before `since`, and an old id with bars on `since` or later, need a flag of their own (`--hide-bars`); the refusal names the bars.

**Not reported,** because nothing in the sources connects the two, or too little:

- a reorganisation in which the new asset has a new company number, when the old one's exchange name agrees with no SEC name of the new company;
- an old asset that never got a company, when its exchange name agrees with no SEC name of the new one's;
- a new asset whose symbol is missing from the SEC's list, or is not in it yet because the list still has the old ticker, when its exchange
  name agrees with no SEC name of the old one's company;
- two assets of which neither ever got a company;
- a pair that the SEC's list does not give to one company, when either name says warrant, right, unit, preferred, note or the like;
- an old asset that has not been absent for 5 file days yet, changes that are more than 30 days apart, and those before the first listings file;
- funds (ETFs).

So the absence of a pair proves nothing.

- **`company.profile`**: `params { ids }`; one row per known id `{entityId, companyId, linkBasis, cik, name, sic, sicKnownAt, sicBasis,
  division, divisionName, majorGroup, majorGroupName, industryGroup}`, as of `asOf`. `companyId` is null for an asset without a company (most funds),
  `linkBasis` is null for a company itself. `division` (A to K) and `majorGroup` (2 digits) are the SIC manual's; `industryGroup` (3 digits) is null for codes
  that have none, such as the SEC's own.
- **`company.history`**: `params { ids, attrs: ["ticker"|"name"|"sic"|"company"] (default all) }`; rows `{entityId, sourceId, attr, value,
  validFrom, validTo, knownAt, knownBasis}`: every version known by `asOf` of the facts of the asset, of the ids it continues and of its company
  (`sourceId`: whose fact it is), by attribute and then `validFrom`. `validTo` is exclusive, and null when open or after `asOf`: that it would end was not known then; a later row for the same attribute and
  `sourceId` replaces an earlier one, and a null `value` ends it. The same value can come from several sources.
  Masked, it has `sic` only, in order and each code once as long as it stays the same, with `validFrom`, `validTo` and `knownAt` null: the filing
  days of a company's annual reports, or how many there are, can say which company it is.
- **`company.coverage`**: `params { by: "summary"|"joins" (default "summary") }`. The service's **live** state, whatever the run, and as it is now whatever
  `asOf`, but for the joins: their rows and counts are the verdicts and decisions made by `asOf`. Never masked (`hindsight`).
  - `summary`: one row `{listed, listedEtfs, withCompany, etfsWithCompany, companies, companiesRead, companiesFailed, oldestRead,
    companiesWithReportedSic, firstReportedSic, reportsRead, reportsWaiting, reportsFailed, pagesWaiting, pagesFailed, joined, joinsProposed, joinsUnsure,
    joinsSetAside, linkedSince, note}`. `listed` counts the assets in the last listings file and `withCompany` those with a company; `companies` are all those linked,
    `companiesRead` those whose submissions were read. `note` says in words what is missing.
    The four counts of joins are those of the rows of `joins` with that `status`.
  - `joins`: one row per pair `{oldId, newId, companyId, status, reason, since, decidedAt, foundAt, oldSymbol, oldName, newSymbol, newName,
    leftOn, cameOn, oldClose, newClose, split}`, what waits for a decision first. `status` is `proposed` or `unsure` (with `reason`) while the operator
    has not decided; then `joined`, `rejected` or `undone`; `set_aside` for an alias that does not count because the old id is listed again;
    `replaced` when the old id was joined to another one afterwards. `oldClose` and `newClose` are the closes next to the change as traded, and
    `split` the new shares for one old that splits in between gave. A pair that the operator joined without a proposal has null in the
    fields of the evidence.

In a masked read `cik`, `name` and `sicKnownAt` (`knownAt`) are null, and `companyId` and `sourceId` are masked like `entityId`.

### GET /entities

Two forms, exactly one of `q` and `ids` (both, or neither, is `422 invalid_request`). The body is empty
and the signature covers the path `/entities` without the query string. Both answer `200` with a list of
hits from the live catalog, with the ticker and name valid on `asOf` and known by then (today when absent;
see Known time):

```
[ { id, kind: asset|company|sector|driver|filing, ticker: string|null, name: string|null, score: int,
    backfilled: boolean } ]
```

`backfilled` is true when the `ticker` or the `name` shown is a backfilled fact. A hit shows null for one that has
no value on that day.

- **Search:** `GET /entities?q=<text>&asOf=<YYYY-MM-DD>&limit=<n>`: `q` non-empty, `asOf` optional,
  `limit` default 10, max 50 (else `422 invalid_request`). Ordered by score, then name. `score` is 3 for
  an exact ticker match (case-insensitive), 2 for a name prefix, 1 for a name that contains the text.
  Nothing matching gives `[]`. Search finds tickers and names, never ids. The ticker or name that an old id of a joined
  asset has on `asOf` finds the asset too: its hit is the live id, once, with the live id's ticker and name and the best
  score. (A ticker that has ended, as a delisted one has, is found only with an `asOf` from before that.)
- **Lookup by id:** `GET /entities?ids=<id>,<id>,…&asOf=<YYYY-MM-DD>`: 1 to 50 comma-separated ids, each
  `[a-z0-9_]+` (else `422 invalid_request`); `limit` does not apply. One hit per known id, in the order
  given, with `score` 0. Aliases known by `asOf` are followed: the hit's `id` is the live id, which differs from the id
  asked for when another one continues that one. Unknown ids are left out, so a caller that must tell which id
  became which asks for one id per call.

## Ad-hoc SQL

### POST /query

Body `QueryRequest`; answers `200 QueryResult`. For an agent exploring a run beyond the named reads.

```
QueryRequest { sql: string, owner: string (the desk id), runId: string|null, mask: string|null,
               limit: int (default 500, 1..2000), timeoutMs: int (default 15000, 1..30000) }
QueryResult  { runId, baseRunId: string|null, snapshotSeq: int, snapshotAt: string (ISO time),
               columns: [string], rows: [[value]], truncated: boolean }
```

- **Which run:** as for `/read` (`runId` of `owner`, else the owner's latest `done` run; `unknown_run`,
  `no_run`). `runId`, `baseRunId`, `snapshotSeq` and `snapshotAt` name the run the SQL saw.
- **Tables:** the SQL runs on a fresh in-memory connection with the run's two sealed files attached read-only, and
  with views of the market data (`mkt.*`, below).
  `run.*` is the run file: its computed tables, `run.run_info` (`run_id`, `scope`, `base_run_id`,
  `snapshot_seq`, `snapshot_at`: the snapshot's `at` as a UTC `TIMESTAMP`, `market_seq`: the last raw archive item
  in the market data the run is built on, an authored run's being its base's; null when there was none) and `run.snapshot` (one JSON column holding the authored snapshot the run
  was built from). `cat.*` is the catalog frozen when the run executed: `cat.entities`,
  `cat.entity_attrs` and `cat.aliases`. The live catalog is not visible. Unlike `/read`, `asOf` is not
  applied: the SQL filters `data_through` and dates itself. `cat.entity_attrs` holds every fact, with `known_at`
  (a UTC `TIMESTAMP`), `known_basis`, `recorded_at` (when the row was written) and `src_seq` (the raw archive item
  it came from, null for a seed): SQL that wants a day's answer applies the rules of Known time. `cat.aliases` has one row
  for each decision of the operator about two ids, in the order of `n`: `decision` `joined` (`new_id` continues `old_id` from `since` on),
  `undone` or `rejected` (both with `since` null), known at `known_at` (UTC), with the operator's `note`. `new_id` can be an `old_id` itself.
  For day D the aliases in force are `SELECT * FROM (SELECT * FROM cat.aliases WHERE decision <> 'rejected' AND known_at::date <= D QUALIFY
  row_number() OVER (PARTITION BY old_id ORDER BY n DESC) = 1) WHERE decision = 'joined'`, without those that are set aside (Joined assets):
  an old id with a `ticker` fact from a file (`src_seq` not null) that is its latest, or begins on `since` or later.
  A run frozen before those columns existed shows them too: its aliases count from the day they were written.
- **Market tables:** `mkt.*` are views of the market data up to the run's `market_seq`, all empty for a run without
  market data. Prices and amounts are as traded, not adjusted, and **not joined**: each id has its own rows, as the source
  gave them.
  - `mkt.bars`: one row per entity and date, the latest version, with the day it became known (`known_on`: the
    bar's date, or the download day of a correction).
  - `mkt.bar_revisions`: for each bar that was ever corrected, every version, the first included, with `known_on`.
  - `mkt.corporate_actions`: every version of each split and dividend; a `voided` one says there was no such action.
  - `mkt.driver_values`: every vintage, whole; the rows of one `src_seq` are one release.
  - `mkt.series`: what the source says about an asset's series, with `known_on`, the day of the download; the row with
    the greatest `src_seq` holds.

  `asOf` is not applied here either. For what was known by day D (what the market reads do):
  - bars: `SELECT * FROM (SELECT * FROM mkt.bars UNION ALL SELECT * FROM mkt.bar_revisions) WHERE known_on <= D
    QUALIFY row_number() OVER (PARTITION BY entity_id, date ORDER BY known_on DESC, src_seq DESC) = 1` (name the
    entities, or it sorts every bar);
  - actions: the same over `mkt.corporate_actions` by `entity_id, ex_date, kind`, then drop the `voided` ones;
  - drivers: of the rows with `known_on <= D`, those of the entity's `src_seq` with the latest `known_on`, then
    `src_seq`;
  - bars and actions from before a listing (see Market reads) are not marked here: compare `date` with the least `valid_from`
    of the entity's `listed` facts in `cat.entity_attrs` with a `src_seq` and `known_basis = 'published'`;
  - joined assets: give the old id's rows from before `since` to the new one, and leave out the new one's from before it:
    with the aliases in force for D (above) as a CTE `a`: `SELECT coalesce(a.new_id, b.entity_id) AS entity_id, b.* EXCLUDE (entity_id) FROM mkt.bars b LEFT JOIN a
    ON a.old_id = b.entity_id WHERE (a.since IS NULL OR b.date < a.since) AND NOT EXISTS (SELECT 1 FROM a n
    WHERE n.new_id = b.entity_id AND b.date < n.since)`. A
    chain needs the step once more for each further id. `bars.series` also gives the new id's marked bars on days that the old
    one does not cover.
- **Guards:**
  - exactly one statement, and it must be a `SELECT` (so no `INSERT`, `CREATE`, `SET`, `ATTACH`,
    `INSTALL`, `LOAD`, `PRAGMA`, `COPY` or `EXPORT`);
  - it can read `run.*`, `cat.*`, `mkt.*`, its own CTEs and the table functions `range`, `generate_series`, `unnest`,
    `json_each` and `json_tree`; anything else in a `FROM` is `query_refused`, DuckDB's own views and functions too.
    The file behind `mkt.*` holds nothing later than the run. For a run that newer ingests have overtaken, that file is
    made first, which takes some seconds once;
  - defence in depth: the files are attached `READ_ONLY`; `threads = 2`, `memory_limit = '1GB'`, at most 1 GB of
    temporary files,
    external access (files, URLs, `read_csv` and friends) and extension auto-install/auto-load are off,
    and the configuration is locked before the SQL runs;
  - a timer interrupts the query at `timeoutMs` (DuckDB checks between vectors, so one value built in a
    single step, such as `range(20000000)`, can overrun it by seconds);
  - the rows are sized inside DuckDB, under the memory limit, before they reach the service; a query that
    needs more than the memory limit fails with `query_invalid` (an out-of-memory message);
  - at most two queries run at once in the service: a third waits up to 1 s, then `503 query_busy`;
  - at most `limit` rows and 256 KiB of compact JSON in `rows`, cut from the end with `truncated: true`;
    values are JSON-safe as for `/read`.
- **`mask`:** `/query` is never available in a replay window: any `mask` is `422 query_not_in_replay`
  (permanent), before any run is touched.
- **Errors:** `422 query_refused` (permanent; not one statement, not a `SELECT`, external access, or a table that is not the run's),
  `422 query_invalid` (permanent; a parse, binder or runtime error, with DuckDB's message),
  `422 query_timeout` (`permanent: false`; retry with a cheaper query or a longer `timeoutMs`),
  `422 query_not_in_replay`, `422 unknown_run`, `422 no_run` (not permanent), `422 invalid_request`
  (bad body or bounds), `503 query_busy` and `503 read_failed` (not permanent).

## Schema

### GET /schema

Empty body, signed (path `/schema`). Answers `200`:

```
{ tables: [ { name: string, schema: 'run'|'cat'|'mkt', kind: 'causal'|'windowed'|'metadata'|'catalog'|'market',
              columns: [ { name: string, type: string } ] } ] }
```

The tables `POST /query` can see, `name` qualified as a query writes it. Columns are read from the
DDL itself (DuckDB `information_schema`), types as DuckDB names them (`VARCHAR`, `DATE`, ...), in
column order:

- `run.<table>` for each registered computed table, `kind` `causal` or `windowed`, with its declared
  columns followed by `run_id`, `data_through` (and `pit_date` when windowed);
- `run.run_info` and `run.snapshot`, `kind` `metadata`;
- `cat.entities`, `cat.entity_attrs` and `cat.aliases`, `kind` `catalog` (the frozen catalog; the live
  catalog's bookkeeping, such as `runs`, is not visible);
- `mkt.bars`, `mkt.bar_revisions`, `mkt.corporate_actions`, `mkt.driver_values` and `mkt.series`, `kind` `market`.

The Worker commits this answer as `workers/markets/src/analysis/schema.json` for `market.query`'s
description (ops are static; the service is not called at build time). A service test fails when the
file differs; regenerate it from `services/analysis` with
`uv run python -m analysis.schema > ../../workers/markets/src/analysis/schema.json`.

## Errors

`{"code": string, "message": string, "permanent": boolean}`.

`permanent` in the body is the rule: it says whether the same request can ever succeed, whatever
the status. A caller retries an error with `permanent: false`, and a 5xx without an error body; it
never retries one with `permanent: true`.

| Status | Meaning                                                                                                                                                                                                                                   |
| ------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 401    | `bad_signature`: headers missing, malformed, outside the window, or not matching                                                                                                                                                          |
| 404    | `unknown_run` on `GET /runs/{runId}`, `unknown_ingest` on `GET /ingests/{ingestId}` (`permanent: true`)                                                                                                                                   |
| 422    | a refusal: `invalid_request`, `unknown_read`, `unknown_run`, `unknown_ingest`, `hindsight`, `query_refused`, `query_invalid`, `query_not_in_replay` (`permanent: true`); `no_run`, `no_market_data`, `query_timeout` (`permanent: false`) |
| 500    | `mask_leak` (`permanent: true`: a masked read that would return a real entity id)                                                                                                                                                         |
| 503    | `read_failed`, `query_busy`: a transient failure (`permanent: false`), retry later                                                                                                                                                        |
