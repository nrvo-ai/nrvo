"""The named reads of market data: prices, splits and dividends, economic drivers, and what the service holds.

What was known by ``asOf`` is decided in one place, the SQL at the end of ``store/market.py``; the reads here only pick
ids, adjust (``series.py``) and shape the rows. They look at nothing after the run's ``market_seq``, so a run gives the
same answer however much is ingested later. Importing this module registers them.

When the files showed a listing begin, the source can have bars from before that day under the same symbol: the
company's own, from another market, or those of an earlier company. Nothing tells them apart, so such rows say so
(``beforeListing``), and a masked read leaves them out, as it does with everything that is not certain.

An id that was merged into another is read as the live one, as the run's frozen catalog has it, and its rows carry the
id that was asked for: a caller finds its answer without knowing about the merge.
"""

from datetime import date, timedelta
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator
from pydantic.alias_generators import to_camel

from .contract import Day, Id
from .reads import ReadCtx, named_read, utc_iso
from .series import daily_sql, rollup_sql
from .store.catalog import handovers_sql, visible_attrs_sql
from .store.market import doubted_actions_sql, first_bars_sql, known_actions_sql, known_bars_sql, known_drivers_sql

Ids = Annotated[list[Id], Field(min_length=1, max_length=20)]


class _Params(BaseModel):
    model_config = ConfigDict(extra="forbid")


class _Range(_Params):
    """Days, both included."""

    ids: Ids
    from_: Day | None = Field(default=None, alias="from")
    to: Day | None = None

    def where(self, column: str) -> tuple[str, list[str]]:
        bounds = [(f"{column} >= CAST(? AS DATE)", self.from_), (f"{column} <= CAST(? AS DATE)", self.to)]
        given = [(sql, day) for sql, day in bounds if day is not None]
        return " AND ".join(["TRUE", *(sql for sql, _ in given)]), [day for _, day in given]


# The first file day of the listings that began after our first file.
_LISTED = """(SELECT entity_id, min(valid_from) AS day FROM cat.entity_attrs
    WHERE attr = 'listed' AND value IS NOT NULL AND src_seq IS NOT NULL AND known_basis = 'published'
    GROUP BY entity_id)"""


def _known(ctx: ReadCtx, sql: str, mine: str, column: str) -> str:
    """The rows of ``sql`` for the wanted ids, in parentheses; in a masked read without those from before a listing."""
    if ctx.mask is None:
        return f"(SELECT * FROM ({sql}) WHERE {mine})"
    return (
        f"(SELECT k.* FROM ({sql}) k ANTI JOIN {_LISTED} l ON l.entity_id = k.entity_id AND k.{column} < l.day "
        f"WHERE k.{mine})"
    )


def _want(ctx: ReadCtx, ids: list[str]) -> str:
    """Make the table ``wanted(asked, entity_id, n)`` of the ids and their live ones, ``n`` their place in the answer;
    returns a condition on ``entity_id``.

    The condition lists the ids, so that DuckDB skips the parts of the bars that hold none of them.
    """
    aliases = dict(ctx.con.execute("SELECT old_id, new_id FROM cat.aliases").fetchall())
    live: dict[str, str] = {}
    for asked in ids:
        id, seen = asked, set()
        while id in aliases and id not in seen:
            seen.add(id)
            id = aliases[id]
        if id not in aliases:  # else the aliases go in a circle, and the id is nobody's
            live[asked] = id
    asked = sorted(live, key=ctx.shown)
    ctx.con.execute(
        "CREATE TEMP TABLE wanted AS SELECT unnest($1::VARCHAR[]) AS asked, unnest($2::VARCHAR[]) AS entity_id, "
        "unnest(range(len($1))) AS n",
        [asked, [live[id] for id in asked]],
    )
    quoted = ["'" + id.replace("'", "''") + "'" for id in live.values()]
    return f"entity_id IN ({', '.join(quoted) or 'NULL'})"


def _rows(ctx: ReadCtx, sql: str, params: list | None = None) -> list[dict]:
    cur = ctx.con.execute(f"{sql} LIMIT {ctx.limit + 1}", params or [])
    names = [to_camel(c[0]) for c in cur.description]
    return [dict(zip(names, row, strict=True)) for row in cur.fetchall()]


# -- prices, actions, drivers ----------------------------------------------------------------


class _BarsParams(_Range):
    interval: Literal["1d", "1w", "1mo"] = "1d"
    adjust: Literal["none", "split", "full"] = "split"
    last: int | None = Field(default=None, ge=1, le=2000)


@named_read("bars.series", (), ("entityId",), market=True)
def bars_series(ctx: ReadCtx, params: dict) -> list[dict]:
    """Daily, weekly or monthly bars. ``from``, ``to`` and ``last`` choose among finished rows: a dividend needs the
    close before it, and a week cut in two would pass for a whole one."""
    p = _BarsParams.model_validate(params)
    mine = _want(ctx, p.ids)
    bars = _known(ctx, known_bars_sql(ctx.market_seq, ctx.day), mine, "date")
    actions = _known(ctx, known_actions_sql(ctx.market_seq, ctx.day), mine, "ex_date")
    sql, first, inner = daily_sql(bars, actions, p.adjust, ctx.day), "date", "entity_id"
    if p.interval != "1d":
        # The sessions known by the day, not of the whole store: that there were later ones is hindsight.
        sessions = f"(SELECT date FROM ({first_bars_sql(ctx.market_seq, ctx.day)}))"
        sql, first, inner = rollup_sql(f"({sql})", p.interval, ctx.day, sessions), "first", "entity_id, first"
    where, days = p.where("s.date")
    newest = f"QUALIFY row_number() OVER (PARTITION BY w.asked ORDER BY s.date DESC) <= {p.last}" if p.last else ""
    return _rows(
        ctx,
        f"SELECT w.asked AS entity_id, s.* EXCLUDE ({inner}), coalesce(s.{first} < l.day, false) AS before_listing "
        f"FROM ({sql}) s JOIN wanted w ON w.entity_id = s.entity_id LEFT JOIN {_LISTED} l ON l.entity_id = s.entity_id "
        f"WHERE {where} {newest} ORDER BY w.n, s.date",
        days,
    )


class _ActionsParams(_Range):
    kinds: list[Literal["split", "dividend"]] = Field(default=["split", "dividend"], min_length=1)


@named_read("actions.list", (), ("entityId",), market=True)
def actions_list(ctx: ReadCtx, params: dict) -> list[dict]:
    """Splits and dividends by ex-date. Amounts are as paid, per share of that day."""
    p = _ActionsParams.model_validate(params)
    mine = _want(ctx, p.ids)
    where, days = p.where("a.ex_date")
    return _rows(
        ctx,
        "SELECT w.asked AS entity_id, a.ex_date, a.kind, a.ratio, a.amount, a.known_on, "
        "coalesce(a.ex_date < l.day, false) AS before_listing "
        f"FROM {_known(ctx, known_actions_sql(ctx.market_seq, ctx.day), mine, 'ex_date')} a "
        f"JOIN wanted w ON w.entity_id = a.entity_id LEFT JOIN {_LISTED} l ON l.entity_id = a.entity_id "
        f"WHERE {where} AND a.kind IN (SELECT unnest(?::VARCHAR[])) ORDER BY w.n, a.ex_date, a.kind",
        [*days, p.kinds],
    )


@named_read("drivers.series", (), ("entityId",), market=True)
def drivers_series(ctx: ReadCtx, params: dict) -> list[dict]:
    """The values of a driver in its latest release known by the day; ``vintage`` is the day we downloaded it."""
    p = _Range.model_validate(params)
    mine = _want(ctx, p.ids)
    where, days = p.where("d.date")
    known = known_drivers_sql(ctx.market_seq, ctx.day, masked=ctx.mask is not None)
    return _rows(
        ctx,
        "SELECT w.asked AS entity_id, d.date, d.value, d.known_on AS vintage, d.known_basis "
        f"FROM (SELECT * FROM ({known}) WHERE {mine}) d JOIN wanted w ON w.entity_id = d.entity_id "
        f"WHERE {where} ORDER BY w.n, d.date",
        days,
    )


# -- what the service holds ------------------------------------------------------------------


class _CoverageParams(_Params):
    by: Literal["summary", "year", "asset"] = "summary"
    ids: Ids | None = None

    @model_validator(mode="after")
    def _ids_go_with_asset(self):
        if (self.by == "asset") != (self.ids is not None):
            raise ValueError("ids (1 to 20) go with by asset, and only with it")
        return self


# A fact that came from a listings file: of what is ingested, only those have a publication time.
_FROM_FILES = "src_seq IS NOT NULL AND known_basis = 'published' AND attr = 'ticker'"


@named_read("ingest.coverage", (), ("entityId",), market=True, live=True)
def ingest_coverage(ctx: ReadCtx, params: dict) -> list[dict]:
    """How much price history there is, and from when on it includes the companies that were delisted."""
    p = _CoverageParams.model_validate(params)
    _make_statuses(ctx)
    ctx.con.execute(
        f"CREATE TEMP TABLE spans AS SELECT entity_id, count(*) AS bars, min(date) AS first_bar, max(date) AS last_bar "
        f"FROM ({first_bars_sql(ctx.market_seq, ctx.day)}) GROUP BY entity_id"
    )
    since = ctx.con.execute(
        f"SELECT min(valid_from) FROM cat.entity_attrs WHERE {_FROM_FILES} AND CAST(known_at AS DATE) <= ?", [ctx.day]
    ).fetchone()[0]
    # Whoever was delisted before we had both is not here, except the few whose bars came first.
    bars_since = ctx.con.execute("SELECT min(known_on) FROM mkt.series WHERE known_on <= ?", [ctx.day]).fetchone()[0]
    if p.by == "summary":
        return [_coverage_summary(ctx, since, bars_since)]
    if p.by == "year":
        return _coverage_by_year(ctx, since and bars_since and max(since, bars_since))
    return _coverage_by_asset(ctx, p.ids)


def _make_statuses(ctx: ReadCtx) -> None:
    """The table ``statuses(entity_id, status, delisted_on)``: ``delisted`` or ``listed``, as known by the day.
    Any other entity is of unknown status: no listings file has shown it, or another asset has taken its symbol."""
    ctx.con.execute(
        f"""
        CREATE TEMP TABLE statuses AS
        SELECT entity_id, CASE WHEN bool_or(attr = 'delisted') THEN 'delisted' ELSE 'listed' END AS status,
            max(TRY_CAST(value AS DATE)) FILTER (attr = 'delisted') AS delisted_on
        FROM ({visible_attrs_sql(ctx.day, table="cat.entity_attrs")})
        WHERE (attr = 'delisted' AND TRY_CAST(value AS DATE) <= $day)
            OR (attr = 'ticker' AND entity_id IN (
                SELECT entity_id FROM cat.entity_attrs
                WHERE {_FROM_FILES} AND value IS NOT NULL AND CAST(known_at AS DATE) <= $day))
        GROUP BY entity_id
        """,
        {"day": ctx.day},
    )


_DELISTED_WITHOUT_BARS = "(SELECT * FROM statuses ANTI JOIN spans USING (entity_id) WHERE status = 'delisted')"


def _coverage_summary(ctx: ReadCtx, since: date | None, bars_since: date | None) -> dict:
    (row,) = _rows(
        ctx,
        f"""
        SELECT count(*) AS assets, count(*) FILTER (s.status = 'listed') AS listed,
            count(*) FILTER (s.status = 'delisted') AS delisted, count(*) FILTER (s.status IS NULL) AS unknown,
            (SELECT count(*) FROM {_DELISTED_WITHOUT_BARS}) AS delisted_without_bars,
            (SELECT count(*) FROM statuses WHERE status = 'listed') AS listed_in_files,
            count(h.entity_id) AS symbols_reused,
            count(*) FILTER (a.first_bar < l.day AND l.day <= ?) AS bars_before_listing,
            CAST(coalesce(sum(a.bars), 0) AS BIGINT) AS bars, min(a.first_bar) AS first_bar,
            max(a.last_bar) AS last_bar
        FROM spans a LEFT JOIN statuses s ON s.entity_id = a.entity_id
        LEFT JOIN ({handovers_sql(ctx.day, "cat.entity_attrs")}) h ON h.entity_id = a.entity_id
        LEFT JOIN {_LISTED} l ON l.entity_id = a.entity_id
        """,
        [ctx.day],
    )
    if since is None:
        note = (
            "No listings file has been loaded, so nothing here says which companies were delisted: "
            "take all price history as that of survivors only."
        )
    else:
        note = f"Listings have been collected since {since}"
        note += f" and prices since {bars_since}. " if bars_since else "; no prices have been downloaded yet. "
        if n := row["delistedWithoutBars"]:
            note += f"{n} of the companies delisted since {'has' if n == 1 else 'have'} no price history here, "
            note += "nor has any delisted before. "
        else:
            note += "Companies delisted before then have no price history here. "
        note += "So earlier years hold only the survivors, and results over them look better than they were."
    return {**row, "listingsSince": since, "barsSince": bars_since, "note": note}


def _coverage_by_year(ctx: ReadCtx, since: date | None) -> list[dict]:
    """``since``: when both the listings and the bars were there. An asset without bars that was delisted in a year or
    later is missing from that year, as far as we know: the files do not say when it was first listed."""
    rows = _rows(
        ctx,
        f"""
        SELECT y.year, count(*) AS assets, count(*) FILTER (s.status = 'delisted') AS delisted,
            (SELECT count(*) FROM {_DELISTED_WITHOUT_BARS} w WHERE year(w.delisted_on) >= y.year)
                AS delisted_without_bars
        FROM (SELECT DISTINCT entity_id, year(date) AS year FROM ({first_bars_sql(ctx.market_seq, ctx.day)})) y
        LEFT JOIN statuses s ON s.entity_id = y.entity_id
        GROUP BY y.year ORDER BY y.year
        """,
    )

    def survivors(r: dict) -> bool:
        return since is None or since > _first_week_end(r["year"]) or r["delistedWithoutBars"] > r["delisted"] == 0

    return [{**r, "survivorsOnly": survivors(r)} for r in rows]


def _first_week_end(year: int) -> date:
    """The Sunday of the year's first trading week: the week of its first weekday after New Year's Day."""
    first = date(year, 1, 2)
    while first.weekday() >= 5:
        first += timedelta(days=1)
    return first + timedelta(days=6 - first.weekday())


def _coverage_by_asset(ctx: ReadCtx, ids: list[str]) -> list[dict]:
    """One row per id with a bar or an attribute by the day: an asset without bars says so, and one that came later
    is as unknown as any other id. ``formerHolder`` had a symbol of this asset before ``symbolSince``, and
    ``nextHolder`` is the first that took one over from it: the two may be one company that the files did not show to
    be, and bars from before that day may be missing here. ``listedSince``, ``barsBeforeListing``: see the top."""
    visible = visible_attrs_sql(ctx.day, table="cat.entity_attrs")
    mine = _want(ctx, ids)
    rows = _rows(
        ctx,
        f"""
        WITH days AS (
            SELECT DISTINCT date FROM ({first_bars_sql(ctx.market_seq, ctx.day)})
        ), source AS (
            SELECT entity_id, first_trade_date FROM mkt.series WHERE {mine}
            QUALIFY row_number() OVER (PARTITION BY entity_id ORDER BY src_seq DESC) = 1
        ), handovers AS ({handovers_sql(ctx.day, "cat.entity_attrs")})
        SELECT w.asked AS entity_id, w.entity_id AS live_id, b.first_bar, b.last_bar,
            coalesce(b.bars, 0) AS sessions,
            (SELECT count(*) FROM days WHERE date BETWEEN b.first_bar AND b.last_bar) - b.bars AS missing_sessions,
            CASE WHEN source.first_trade_date <= ? THEN source.first_trade_date END AS first_trade_date,
            coalesce(s.status, 'unknown') AS status, CASE WHEN l.day <= ? THEN l.day END AS listed_since,
            (SELECT count(*) FROM ({first_bars_sql(ctx.market_seq, ctx.day)}) o
                WHERE o.{mine} AND o.entity_id = w.entity_id AND o.date < l.day AND l.day <= ?) AS bars_before_listing,
            (SELECT count(*) FROM ({doubted_actions_sql(ctx.market_seq, ctx.day)}) o WHERE o.entity_id = w.entity_id)
                AS actions_in_doubt, h.since AS symbol_since, h.former_id AS former_holder,
            (SELECT arg_min(n.entity_id, (n.former.since, n.entity_id))
                FROM (SELECT entity_id, unnest(taken) AS former FROM handovers) n
                WHERE n.former.id = w.entity_id) AS next_holder
        FROM wanted w
        LEFT JOIN spans b ON b.entity_id = w.entity_id
        LEFT JOIN source ON source.entity_id = w.entity_id
        LEFT JOIN statuses s ON s.entity_id = w.entity_id
        LEFT JOIN handovers h ON h.entity_id = w.entity_id
        LEFT JOIN {_LISTED} l ON l.entity_id = w.entity_id
        WHERE b.entity_id IS NOT NULL OR w.entity_id IN (SELECT entity_id FROM ({visible}))
        ORDER BY w.n
        """,
        [ctx.day, ctx.day, ctx.day],
    )
    # Only the last attempt is kept, and only in the live catalog: one after the day says nothing about the day.
    fetches = ctx.live(
        "SELECT entity_id, last_status, last_attempt_at, last_error FROM fetch_state "
        "WHERE entity_id IN (SELECT unnest(?::VARCHAR[])) AND CAST(last_attempt_at AS DATE) <= ?",
        [[r["liveId"] for r in rows], ctx.day],
    )
    last = {id: (status, utc_iso(at), error) for id, status, at, error in fetches}
    for r in rows:
        fetch = last.get(r.pop("liveId"), (None, None, None))
        r.update(zip(("lastFetchStatus", "lastFetchAt", "lastFetchError"), fetch, strict=True))
    return rows


class _StatusParams(_Params):
    last: int = Field(default=5, ge=1, le=100)


@named_read("ingest.status", (), (), live=True)
def ingest_status(ctx: ReadCtx, params: dict) -> list[dict]:
    """The newest ingests first, one row per source. It is the service's state now, whatever the run and ``asOf``."""
    p = _StatusParams.model_validate(params)
    names = (
        "ingestId", "key", "status", "requestedAt", "startedAt", "finishedAt", "source", "sourceStatus",
        "sourceStartedAt", "sourceFinishedAt", "message", "requested", "fetched", "failed", "rows",
    )  # fmt: skip
    rows = ctx.live(
        """
        SELECT i.ingest_id, i.key, i.status, i.requested_at, i.started_at, i.finished_at, s.source, s.status,
            s.started_at, s.finished_at, s.message, s.requested, s.fetched, s.failed, s.rows
        FROM (SELECT * FROM ingests ORDER BY n DESC LIMIT ?) i JOIN ingest_sources s ON s.ingest_id = i.ingest_id
        ORDER BY i.n DESC, list_position(['listings', 'drivers', 'bars'], s.source)
        """,
        [p.last],
    )
    return [dict(zip(names, r, strict=True)) for r in rows]
