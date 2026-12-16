"""Named reads: the only way the Worker reads a run.

Each read opens a fresh in-memory DuckDB connection with the run's two sealed files attached READ_ONLY
(``run`` is the run file, ``cat`` the catalog frozen when the run executed) and the market store cut at the run's
``market_seq`` (schema ``mkt``), calls the read, and closes the connection. The live catalog is never attached here
(DuckDB cannot attach a file twice in-process); a read that describes the service itself is registered ``live`` and
gets a function to query it.

The market reads are in ``reads_market.py``.

``mask`` (a replay window id) replaces every value of a read's ``entity_columns`` by ``mask_id`` and drops
every attribute but those in ``MASKED_ATTRS``, so a replaying agent cannot recognise what it reads. Request
``params`` still carry real ids: they are matched before masking.

A masked read fails closed on hindsight: it needs ``asOf``, and the run's ``snapshotAt`` (when its authored
data was taken) must not be after that day, or the read is refused with ``hindsight``.

Every read is on behalf of an ``owner`` (a desk) and sees only that owner's runs.
"""

import contextlib
import hashlib
import hmac
import json
import logging
import math
import re
from collections.abc import Callable, Iterator
from dataclasses import dataclass
from datetime import UTC, date, datetime
from decimal import Decimal
from typing import Any

import duckdb
from pydantic import BaseModel, ConfigDict, ValidationError

from .config import Settings
from .contract import Id, ReadRequest, ReadResult, Run
from .runs import RunManager
from .store.catalog import Catalog, live_ids_sql, visible_attrs_sql
from .store.market import ATTACHED, MarketStore, attach_empty, create_views
from .store.migrations import dated_aliases_sql, known_time_sql
from .store.tables import REGISTRY, as_of_clause, cat_file, market_seq_of, run_file

log = logging.getLogger("analysis.reads")
MAX_BYTES = 256 * 1024
# The writer removes a generation only after two newer ones, so one more look nearly always finds a file that stays.
ATTACH_TRIES = 3
# The only attributes a masked read returns; everything else can identify the entity, and a new one is
# hidden until it is added here.
MASKED_ATTRS = frozenset({"sic"})
_REAL_ID = re.compile(r"e_[a-z2-7]{16}")


class ReadError(Exception):
    """A refused read; becomes ``{code, message, permanent}`` with ``status`` (422 unless set)."""

    def __init__(self, code: str, message: str, permanent: bool = True, status: int = 422):
        super().__init__(message)
        self.code = code
        self.permanent = permanent
        self.status = status


@dataclass
class ReadCtx:
    """What a read sees: a connection with ``run``, ``cat`` and ``mkt``, the ``asOf`` day, the run and the mask."""

    con: duckdb.DuckDBPyConnection
    as_of: date | None
    run: Run | None
    mask: str | None
    # The last archive item the run sees; None: it has no market data.
    market_seq: int | None = None
    # How many rows the caller takes. A read may stop at one more, which tells that there are more.
    limit: int = 2000
    # An entity id as the caller gets it. Order ids by this: in the order of the real ones, the masked ids of two
    # windows could be matched up.
    shown: Callable[[str], str] = str
    # Rows of a query on the live catalog; None unless the read is registered as ``live``.
    live: Callable[[str, list], list[tuple]] | None = None

    @property
    def day(self) -> date:
        """``asOf``, or today when absent: a read without it sees everything known."""
        return self.as_of or datetime.now(UTC).date()

    def scan(self, table: str) -> tuple[str, str, list]:
        """``(source, where, params)`` for a registered table: ``SELECT ... FROM {source} WHERE {where}``."""
        source = f"run.{table}"
        clause, params = as_of_clause(REGISTRY[table], self.as_of, table_ref=source)
        return source, clause, params


@dataclass(frozen=True)
class NamedRead:
    name: str
    tables: tuple[str, ...]
    entity_columns: tuple[str, ...]
    fn: Callable[[ReadCtx, dict], list[dict]]
    # Refused with ``no_market_data`` on a run without market data.
    market: bool = False
    # It describes the service as it is now, so it may query the live catalog and is never masked.
    live: bool = False


READS: dict[str, NamedRead] = {}


def named_read(
    name: str, tables: tuple[str, ...], entity_columns: tuple[str, ...], *, market: bool = False, live: bool = False
):
    """Register ``fn(ctx, params) -> list[dict]``; ``tables`` must be registered computed tables."""

    def register(fn: Callable[[ReadCtx, dict], list[dict]]):
        if name in READS:
            raise ValueError(f"read {name!r} already registered")
        for t in tables:
            if t not in REGISTRY:
                raise ValueError(f"read {name}: table {t!r} is not registered")
        READS[name] = NamedRead(name, tables, entity_columns, fn, market, live)
        return fn

    return register


@contextlib.contextmanager
def read_registry_scope() -> Iterator[None]:
    """Restore ``READS`` on exit, so tests can register reads without leaking them."""
    saved = dict(READS)
    try:
        yield
    finally:
        READS.clear()
        READS.update(saved)


def mask_id(mask_key: str, window_id: str, entity_id: str) -> str:
    digest = hmac.new(mask_key.encode(), f"{window_id}|{entity_id}".encode(), hashlib.sha256).hexdigest()
    return "x_" + digest[:12]


# -- the reads of project 1 --------------------------------------------------------------------


@named_read("run.orphans", (), ("id", "entityId"))
def run_orphans(ctx: ReadCtx, params: dict) -> list[dict]:
    """Entity ids in the run's snapshot that the catalog could not resolve."""
    return [o.model_dump(by_alias=True) for o in ctx.run.orphans]


class _AttrsParams(BaseModel):
    model_config = ConfigDict(extra="forbid")
    ids: list[Id]


@named_read("entity.attrs", (), ("entityId",))
def entity_attrs(ctx: ReadCtx, params: dict) -> list[dict]:
    """Attributes of ``params.ids`` visible as of ``asOf`` (today when absent), from the run's frozen catalog.

    A masked read never returns a backfilled fact: nothing says it was public by ``asOf``. Nor does it say when a fact
    was known: the exact time of a publication can identify the entity.

    An id that another one continues, as known by the day, has the attributes of the live one, under the id asked for.
    """
    ids = _AttrsParams.model_validate(params).ids
    visible = visible_attrs_sql(ctx.day, masked=ctx.mask is not None, table="cat.entity_attrs")
    rows = ctx.con.execute(
        f"SELECT asked, attr, value, known_at, known_basis FROM ({visible}) JOIN ("
        "SELECT asked, CASE WHEN old_id IS NULL THEN asked ELSE live_id END AS live_id "
        f"FROM (SELECT DISTINCT unnest(?::VARCHAR[]) AS asked) LEFT JOIN ({live_ids_sql(ctx.day, 'cat.aliases')}) "
        "ON old_id = asked) ON live_id = entity_id ORDER BY asked, attr",
        [ids],
    ).fetchall()
    if ctx.mask:
        rows = [r for r in rows if r[1] in MASKED_ATTRS]
    return [
        {
            "entityId": e,
            "attr": a,
            "value": v,
            "knownAt": utc_iso(known_at) if known_at and not ctx.mask else None,
            "knownBasis": basis,
        }
        for e, a, v, known_at, basis in rows
    ]


# -- execution ---------------------------------------------------------------------------------


def utc_iso(t: datetime) -> str:
    """A catalog TIMESTAMP (UTC, naive) as a time on the wire."""
    return t.isoformat(timespec="milliseconds") + "Z"


def json_safe(v: Any) -> Any:
    if isinstance(v, datetime):
        return v.isoformat()
    if isinstance(v, date):
        return v.isoformat()
    if isinstance(v, Decimal):
        v = float(v)
    if isinstance(v, float) and not math.isfinite(v):
        return None  # NaN and infinities are not JSON
    if isinstance(v, dict):
        return {k: json_safe(x) for k, x in v.items()}
    if isinstance(v, (list, tuple)):
        return [json_safe(x) for x in v]
    if v is None or isinstance(v, (str, int, float, bool)):
        return v
    return str(v)


def cap(rows: list, limit: int) -> tuple[list, bool]:
    """Keep at most ``limit`` rows and 256 KiB of compact JSON, cutting from the end."""
    truncated = len(rows) > limit
    kept: list = []
    size = 2  # the brackets
    for row in rows[:limit]:
        row_size = len(json.dumps(row, separators=(",", ":"), ensure_ascii=False).encode()) + (1 if kept else 0)
        if size + row_size > MAX_BYTES:
            return kept, True
        kept.append(row)
        size += row_size
    return kept, truncated


def choose_run(runs: RunManager, owner: str, run_id: str | None) -> Run:
    """``owner``'s run ``run_id``, else its latest done run; another owner's run is unknown, as if never issued."""
    if run_id is not None:
        run = runs.get(run_id, owner)
        if run is None or run.status != "done":
            raise ReadError("unknown_run", "No finished run with that id.")
        return run
    run = runs.latest_done(owner)
    if run is None:
        raise ReadError("no_run", "No run has finished yet.", permanent=False)
    return run


def attach(con: duckdb.DuckDBPyConnection, alias: str, path) -> None:
    if not path.exists():
        raise ReadError("unknown_run", "The files of that run are gone.")
    quoted = str(path).replace("'", "''")
    try:
        con.execute(f"ATTACH '{quoted}' AS {alias} (READ_ONLY)")
    except duckdb.IOException:
        log.exception("attaching %s of a run failed", alias)
        raise ReadError("read_failed", "The run could not be read.", permanent=False, status=503) from None


def attach_catalog(con: duckdb.DuckDBPyConnection, path) -> None:
    """Attach a run's frozen catalog as ``cat``, always with today's columns.

    One frozen before known time, or before aliases had days, stays as it is on disk: it is attached as ``cat_file``
    and ``cat`` is views over it, so reads and ad-hoc SQL see every run the same way.
    """
    attach(con, "cat", path)
    columns = con.execute("SELECT table_name, column_name FROM duckdb_columns() WHERE database_name = 'cat'").fetchall()
    if ("aliases", "known_at") in columns:
        return
    dated = ("entity_attrs", "known_basis") in columns
    con.execute("DETACH cat")
    attach(con, "cat_file", path)
    con.execute("ATTACH ':memory:' AS cat")
    con.execute("CREATE VIEW cat.entities AS SELECT * FROM cat_file.entities")
    con.execute(f"CREATE VIEW cat.aliases AS {dated_aliases_sql('cat_file.aliases')}")
    attrs = "SELECT * FROM cat_file.entity_attrs" if dated else known_time_sql("cat_file.entity_attrs")
    con.execute(f"CREATE VIEW cat.entity_attrs AS {attrs}")


def attach_market(con: duckdb.DuckDBPyConnection, market: MarketStore, seq: int | None, exact: bool) -> None:
    """The views ``mkt.*`` over the current generation, cut at ``seq``; empty ones when the run has no market data.

    Any generation from ``seq`` on gives the same rows. An older one, or none, means the store is being rebuilt.
    ``exact``: over a file without anything later, for SQL that is not ours.
    """
    if seq is None:
        attach_empty(con)
        create_views(con, None)
        return
    for _ in range(ATTACH_TRIES):
        current = market.current()
        if current is None or current.seq < seq:
            raise ReadError(
                "read_failed", "The market data is being rebuilt; retry later.", permanent=False, status=503
            )
        path = current.path
        try:
            if exact and (path := market.exact(seq)) is None:
                continue
            quoted = str(path).replace("'", "''")
            con.execute(f"ATTACH '{quoted}' AS {ATTACHED} (READ_ONLY)")
        except duckdb.IOException:
            if not path.exists():
                continue  # newer generations have replaced it since we looked
            log.exception("attaching %s failed", path)
            break
        create_views(con, seq)
        return
    raise ReadError("read_failed", "The market data could not be read.", permanent=False, status=503)


@contextlib.contextmanager
def open_run_view(
    settings: Settings, runs: RunManager, owner: str, run_id: str | None, *, exact: bool = False
) -> Iterator[tuple[Run, duckdb.DuckDBPyConnection, int | None]]:
    """The chosen run, a fresh connection with ``run`` and ``cat`` attached READ_ONLY and the views ``mkt.*``, and the
    run's ``market_seq``; closed on exit. ``exact`` as in ``attach_market``."""
    run = choose_run(runs, owner, run_id)
    con = duckdb.connect(":memory:")
    try:
        attach(con, "run", run_file(settings.data_dir, run.run_id))
        attach_catalog(con, cat_file(settings.data_dir, run.run_id))
        market_seq = market_seq_of(con, "run.run_info")
        attach_market(con, MarketStore(settings.data_dir), market_seq, exact)
        yield run, con, market_seq
    finally:
        con.close()


def execute_read(settings: Settings, runs: RunManager, catalog: Catalog, req: ReadRequest) -> ReadResult:
    """``catalog`` is the live one; only a ``live`` read gets to query it."""
    read = READS.get(req.name)
    if read is None:
        raise ReadError("unknown_read", f"No read named {req.name!r}; known: {', '.join(sorted(READS))}.")
    as_of = date.fromisoformat(req.as_of) if req.as_of else None
    if req.mask and read.live:
        raise ReadError("hindsight", f"{req.name} describes the service as it is today; a masked read refuses it.")
    if req.mask and as_of is None:
        raise ReadError("hindsight", "A masked read needs asOf.")
    with open_run_view(settings, runs, req.owner, req.run_id) as (run, con, market_seq):
        if req.mask and date.fromisoformat(run.snapshot_at[:10]) > as_of:
            raise ReadError("hindsight", "The run's authored snapshot was taken after asOf; a masked read refuses it.")
        if read.market and market_seq is None:
            raise ReadError(
                "no_market_data",
                "This run was made without market data. Start a new full run and read that one once it is done.",
                permanent=False,
            )
        ctx = ReadCtx(con=con, as_of=as_of, run=run, mask=req.mask, market_seq=market_seq, limit=req.limit)
        if req.mask:
            ctx.shown = lambda id: mask_id(settings.mask_key, req.mask, id)
        if read.live:
            ctx.live = lambda sql, params: catalog.cursor().execute(sql, params).fetchall()
        try:
            rows = read.fn(ctx, req.params)
        except ValidationError as e:
            first = e.errors()[0]
            where = ".".join(["params", *(str(p) for p in first["loc"])])
            raise ReadError("invalid_request", f"{where}: {first['msg']}") from None
    if req.mask:
        masked = read.entity_columns
        rows = [{k: ctx.shown(v) if k in masked and v is not None else v for k, v in r.items()} for r in rows]
        rows.sort(key=lambda r: [r[c] or "" for c in masked if c in r])
    kept, truncated = cap([json_safe(r) for r in rows], req.limit)
    if req.mask and _REAL_ID.search(json.dumps(kept)):
        log.error("read %s: a real entity id reached a masked result; refused", req.name)
        raise ReadError("mask_leak", "A masked read would have returned a real entity id.", status=500)
    return ReadResult(
        run_id=run.run_id,
        base_run_id=run.base_run_id,
        snapshot_seq=run.snapshot_seq,
        snapshot_at=run.snapshot_at,
        rows=kept,
        truncated=truncated,
    )
