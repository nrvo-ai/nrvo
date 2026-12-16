"""Load: archive items into the catalog and the market store, in archive order and never from the network.

Both stores keep a ledger of the items they hold, so loading again does nothing, and dropping a store and loading
again gives the same rows and ids: whatever a load decides depends only on the items up to it (and on entities that
were not ingested, which a rebuild keeps). Anything decided with other knowledge is decided at fetch time and kept in
the item (``adoptions``, ``handovers``).

An item goes into each store whole, in one transaction with its ledger row: ``loaded``, ``partial`` (some symbols of a
pack rejected), ``failed`` (nothing loaded, ``error`` says why) or ``skipped`` (nothing in it for that store). Only a
bad item is ``failed``. A full disk, bytes that cannot be read or a bug raises instead and leaves the item for the next
load.
"""

import hashlib
import logging
import math
import re
import shutil
import threading
import zipfile
import zlib
from base64 import b32encode
from bisect import bisect_right
from collections import Counter
from collections.abc import Callable, Iterator, Sequence
from contextlib import contextmanager, nullcontext
from dataclasses import astuple, dataclass, fields, replace
from datetime import UTC, date, datetime, timedelta
from pathlib import Path
from typing import Any

import duckdb

from ..store.archive import Archive, Item
from ..store.catalog import AttrFact, Catalog, handovers_sql, insert_attrs, visible_attrs_sql
from ..store.market import MarketStore
from . import BadAnswer, gscpi, nasdaq, storable, yahoo

log = logging.getLogger("analysis.ingest")

RENAME_DAYS = 10  # a new name on the same symbol is a rename only between files at most this far apart
COMMON = 20  # a word in more names of a file than this says nothing about which company it is
SETTLED = 7  # days after which the source is taken to mean what it says: a symbol's new holder, a missing action
ABSENT_DAYS = 5  # file days running without a symbol before it counts as delisted

# What applying a bad item can raise. Any other database error is about us or the machine, not about the item.
_BAD = (BadAnswer, duckdb.DataError, duckdb.IntegrityError)


class _Truncated(OSError):
    """An archived file is shorter than recorded: it is being put back, or the disk lost some of it."""


class ArchiveBehind(Exception):
    """The catalog holds items that the archive does not have."""


@dataclass(frozen=True)
class Rejected:
    """One answer of a pack that was not loaded."""

    symbol: str | None
    entity_id: str | None
    reason: str


@dataclass(frozen=True)
class Loaded:
    """What became of one item, over the stores that lacked it. ``rows`` counts facts, bars, revisions, actions and
    driver values written."""

    seq: int
    source: str
    kind: str
    status: str
    error: str | None
    rows: int
    rejected: tuple[Rejected, ...] = ()


@dataclass(frozen=True)
class _Outcome:
    """One item in one store."""

    status: str
    error: str | None = None
    rows: int = 0
    rejected: tuple[Rejected, ...] = ()


_SKIPPED = _Outcome("skipped")
_SEVERITY = ("skipped", "loaded", "partial", "failed")


def stable_id(*parts: str) -> str:
    """An entity id made from what the entity is, so that a rebuild gives the same one."""
    digest = hashlib.sha256("|".join(parts).encode()).digest()
    return "e_" + b32encode(digest).decode().lower()[:16]


GSCPI_ID = stable_id("driver", gscpi.SOURCE, gscpi.KIND)


def adoptions(catalog: Catalog, listings: nasdaq.Listings) -> dict[str, str]:
    """``{symbol: entity id}`` of the assets that were in the catalog before their listing (seeds): same ticker on the
    file day, a name that begins the listed name, not delisted, and the only such asset.

    Call it when the files are fetched and archive the answer with them; the loader only looks at the archived one.
    """
    rows = (
        catalog.cursor()
        .execute(
            f"""
        WITH v AS ({visible_attrs_sql(listings.file_day)})
        SELECT e.id, t.value, n.value FROM entities e
        JOIN v t ON t.entity_id = e.id AND t.attr = 'ticker'
        JOIN v n ON n.entity_id = e.id AND n.attr = 'name'
        WHERE e.kind = 'asset'
            AND e.id NOT IN (SELECT entity_id FROM listing_state)
            AND e.id NOT IN (SELECT old_id FROM aliases)
            AND e.id NOT IN (SELECT entity_id FROM v WHERE attr = 'delisted')
        """
        )
        .fetchall()
    )
    names = {r.symbol: r.name for r in listings.rows}
    found: dict[str, list[str]] = {}
    for id, ticker, name in rows:
        if ticker in names and _begins(name, names[ticker]):
            found.setdefault(ticker, []).append(id)
    return {symbol: ids[0] for symbol, ids in sorted(found.items()) if len(ids) == 1}


def _begins(short: str, long: str) -> bool:
    """``short`` is the first whole words of ``long``: "Apple Inc." of "Apple Inc. - Common Stock"."""
    short, long = short.strip().casefold(), long.casefold()
    return bool(short) and long.startswith(short) and not (short[-1].isalnum() and long[len(short) :][:1].isalnum())


def handovers(catalog: Catalog, ids: Sequence[str], day: date) -> dict[str, dict]:
    """``{entity id: {"since", "from"}}`` of the assets that the files showed taking a symbol another one had: the
    first file day of the last such symbol, and the ids that had any of them before.

    Call it when the bars are fetched and archive the answer with them; the loader only looks at the archived one.
    """
    rows = (
        catalog.cursor()
        .execute(
            f"SELECT entity_id, since, taken FROM ({handovers_sql(day)}) "
            "WHERE seen AND entity_id IN (SELECT unnest(?::VARCHAR[])) ORDER BY entity_id",
            [list(ids)],
        )
        .fetchall()
    )
    return {id: {"since": since.isoformat(), "from": [t["id"] for t in taken]} for id, since, taken in rows}


class Loader:
    def __init__(self, archive: Archive, catalog: Catalog, market: MarketStore):
        self._archive = archive
        self._catalog = catalog
        self._market = market
        self._lock = threading.Lock()

    def load_pending(self, seq_limit: int | None = None) -> list[Loaded]:
        """Apply the items that the catalog or the market store lacks (up to ``seq_limit``), and publish one market
        generation when it lacked any. One result per item, in order."""
        with self._lock:
            return self._load(seq_limit)

    def rebuild(self) -> list[Loaded]:
        """Load the whole archive again, with this code, in place of everything that was loaded: same rows, same ids.

        Entities stay, with what was not ingested about them. All of it is built aside and takes the old data's place
        at the end, so a rebuild that fails changes nothing. Stopped between the two stores, it can be run again. An
        item whose bytes are gone for good is recorded as failed here, and only here.
        """
        with self._lock:
            items = self._archive.items()
            aside = self._archive.root / ".rebuild"
            shutil.rmtree(aside, ignore_errors=True)
            aside.mkdir()
            try:
                self._copy_kept(aside / "catalog.duckdb")
                with self._market.writer(items[-1].seq if items else 0, fresh=True) as market:
                    catalog = Catalog(aside / "catalog.duckdb")
                    try:
                        loader = Loader(self._archive, catalog, self._market)
                        results = [loader._load_item(i, catalog.cursor(), market, given_up=True) for i in items]
                    finally:
                        catalog.close()
                    self._take_over(aside / "catalog.duckdb")
            finally:
                shutil.rmtree(aside, ignore_errors=True)
            return results

    def _copy_kept(self, path: Path) -> None:
        """A new catalog at ``path`` with what a rebuild keeps."""
        Catalog(path).close()
        with self._attached(path) as con:
            con.execute("INSERT INTO rebuilt.entities BY NAME SELECT * FROM main.entities")
            con.execute(
                "INSERT INTO rebuilt.entity_attrs BY NAME SELECT * FROM main.entity_attrs WHERE src_seq IS NULL"
            )

    def _take_over(self, path: Path) -> None:
        """What was loaded into the catalog at ``path``, in place of what ours holds."""
        with self._attached(path) as con:
            con.begin()
            try:
                con.execute("DELETE FROM main.entity_attrs WHERE src_seq IS NOT NULL")
                con.execute("DELETE FROM main.listing_state")
                con.execute("DELETE FROM main.catalog_loads")
                con.execute("INSERT INTO main.entities BY NAME SELECT * FROM rebuilt.entities ON CONFLICT DO NOTHING")
                con.execute(
                    "INSERT INTO main.entity_attrs BY NAME SELECT * FROM rebuilt.entity_attrs WHERE src_seq IS NOT NULL"
                )
                for table in ("listing_state", "catalog_loads"):
                    con.execute(f"INSERT INTO main.{table} BY NAME SELECT * FROM rebuilt.{table}")
                con.commit()
            except BaseException:
                con.rollback()
                raise

    @contextmanager
    def _attached(self, path: Path) -> Iterator[duckdb.DuckDBPyConnection]:
        """Our catalog with the one at ``path`` beside it, as ``rebuilt``."""
        with self._catalog.lock:
            con = self._catalog.cursor()
            quoted = str(path).replace("'", "''")
            con.execute(f"ATTACH '{quoted}' AS rebuilt")
            try:
                yield con
            finally:
                con.execute("DETACH rebuilt")

    def _load(self, seq_limit: int | None) -> list[Loaded]:
        # Items are loaded in order and none is left out, so the last one in a ledger says which are missing.
        catalog = self._catalog.cursor()
        in_catalog = catalog.execute("SELECT coalesce(max(seq), 0) FROM catalog_loads").fetchone()[0]
        current = self._market.current()
        in_market = current.seq if current else 0
        archived = self._archive.last_seq()
        if in_catalog > archived:
            raise ArchiveBehind(
                f"the catalog holds archive items up to {in_catalog} and raw/ ends at {archived}: put back the raw/ "
                "that belongs to the catalog, or stop the service and run `python -m analysis.ingest rebuild`"
            )
        # A store from after a backup of the archive that has been put back: new items would get the numbers it has.
        stale = in_market > archived
        if stale:
            log.warning("market/ holds items up to %d and raw/ ends at %d: building it again", in_market, archived)
            in_market = 0
        pending = [
            i for i in self._archive.items(min(in_catalog, in_market)) if seq_limit is None or i.seq <= seq_limit
        ]
        if not pending:
            return []
        last = pending[-1].seq
        results = []
        with self._market.writer(last, fresh=stale) if last > in_market else nullcontext() as market:
            for item in pending:
                results.append(
                    self._load_item(
                        item, catalog if item.seq > in_catalog else None, market if item.seq > in_market else None
                    )
                )
        return results

    def _load_item(
        self,
        item: Item,
        catalog: duckdb.DuckDBPyConnection | None,
        market: duckdb.DuckDBPyConnection | None,
        given_up: bool = False,
    ) -> Loaded:
        """Apply ``item`` to the stores given, the ones that lack it. ``given_up``: bytes that are gone stay gone."""
        read, to_catalog, to_market = _SOURCES.get((item.source, item.kind), (None, None, None))
        parsed, problem = None, None
        if read:
            try:
                bodies = self._bodies(item)
            except BadAnswer as e:
                problem = e.reason
            except (FileNotFoundError, _Truncated):
                if not given_up:
                    raise
                problem = "the archived bytes are gone"
            else:
                # Whatever goes wrong in reading them is the item's: only running out of memory is ours.
                try:
                    parsed = read(bodies, item)
                except MemoryError:
                    raise
                except Exception as e:
                    problem = _reason(e)
        outcomes = []
        if catalog:
            with self._catalog.lock:
                outcomes.append(_apply(catalog, "catalog_loads", item, to_catalog, parsed, problem))
        if market:
            outcomes.append(_apply(market, "loads", item, to_market, parsed, problem))
        # The worse of the two; the market's when equal, because it alone compares answers with the stored bars.
        final = max(reversed(outcomes), key=lambda o: (_SEVERITY.index(o.status), o.error is not None))
        if final.error:
            log.warning("archive item %d (%s) %s: %s", item.seq, item.source, final.status, final.error)
        return Loaded(
            item.seq, item.source, item.kind, final.status, final.error, sum(o.rows for o in outcomes), final.rejected
        )

    def _bodies(self, item: Item) -> list[tuple[bytes, dict]]:
        """The item's bodies with their member entries; one with an empty entry when it is not a pack."""
        if not self._archive.verify(item):
            path = self._archive.path(item)
            if (size := path.stat().st_size) < item.size:
                raise _Truncated(f"{path} has {size} of {item.size} bytes")
            raise BadAnswer("the archived bytes are not the ones recorded")
        if "members" not in item.meta:
            return [(self._archive.read(item), {})]
        try:
            return [(body, member) for _, body, member in self._archive.members(item)]
        except (zipfile.BadZipFile, zlib.error, KeyError) as e:
            raise BadAnswer(f"not a readable pack: {type(e).__name__}: {e}") from e


def _reason(e: Exception) -> str:
    return storable(e if isinstance(e, BadAnswer | yahoo.NoData) else f"unreadable: {type(e).__name__}: {e}")


def _apply(
    con: duckdb.DuckDBPyConnection,
    ledger: str,
    item: Item,
    apply: Callable[[duckdb.DuckDBPyConnection, Item, Any], _Outcome] | None,
    parsed: Any,
    problem: str | None,
) -> _Outcome:
    """Apply a parsed item to one store together with its ledger row, or record why it could not be."""
    if apply is None:
        outcome = _SKIPPED
    elif problem is not None:
        outcome = _Outcome("failed", problem)
    else:
        con.begin()
        try:
            outcome = apply(con, item, parsed)
            _record(con, ledger, item.seq, outcome)
            con.commit()
            return outcome
        except _BAD as e:
            con.rollback()
            outcome = _Outcome("failed", storable(e))
        except BaseException:
            con.rollback()
            raise
    _record(con, ledger, item.seq, outcome)
    return outcome


def _record(con: duckdb.DuckDBPyConnection, ledger: str, seq: int, o: _Outcome) -> None:
    con.execute(
        f"INSERT INTO {ledger} (seq, status, error, rows) VALUES (?, ?, ?, ?)", [seq, o.status, o.error, o.rows]
    )


def _naive(t: datetime) -> datetime:
    """``t`` as the catalog's TIMESTAMPs hold it (UTC)."""
    return t.astimezone(UTC).replace(tzinfo=None)


def _utc_day(t: datetime) -> date:
    return t.astimezone(UTC).date()


def _add_entities(con: duckdb.DuckDBPyConnection, kind: str, ids: Sequence[str], item: Item) -> None:
    """Make sure the entities exist. After a rebuild they do; from ``raw/`` alone even the adopted ones do not."""
    con.execute(
        "INSERT INTO entities (id, kind, created_at) SELECT unnest(?::VARCHAR[]), ?, ? ON CONFLICT DO NOTHING",
        [list(ids), kind, _naive(item.fetched_at)],
    )


# -- listings --------------------------------------------------------------------------------


@dataclass
class _State:
    """A row of ``listing_state``, in its column order: one listed asset as the files have shown it so far.

    ``symbol`` is empty once another asset has taken it over, so at most one asset answers to a symbol.
    """

    entity_id: str
    symbol: str
    name: str
    exchange: str | None
    etf: bool
    first_day: date
    last_day: date
    absent_days: int = 0
    first_absent_day: date | None = None
    gone: bool = False


_STATE = tuple(f.name for f in fields(_State))


def _read_listings(bodies: list[tuple[bytes, dict]], item: Item) -> nasdaq.Listings:
    return nasdaq.read_listings({member.get("name"): body for body, member in bodies})


def _listings_to_catalog(con: duckdb.DuckDBPyConnection, item: Item, file: nasdaq.Listings) -> _Outcome:
    stored = con.execute(f"SELECT {', '.join(_STATE)} FROM listing_state ORDER BY entity_id").fetchall()
    last = max((s.last_day for s in (_State(*r) for r in stored)), default=None)
    if last and file.file_day < last:
        return _Outcome("skipped", f"the files are of {file.file_day}, and those of {last} are loaded")
    step = _ListingStep([_State(*r) for r in stored], last, file, item)
    step.run()

    before = {r[0]: r for r in stored}
    changed = [row for s in step.states if before.get(s.entity_id) != (row := astuple(s))]
    _add_entities(con, "asset", step.created, item)
    if step.facts:
        insert_attrs(con, step.facts, _naive(item.fetched_at))
    if changed:
        types = ("VARCHAR", "VARCHAR", "VARCHAR", "VARCHAR", "BOOLEAN", "DATE", "DATE", "INTEGER", "DATE", "BOOLEAN")
        values = ", ".join(f"unnest(?::{t}[])" for t in types)
        con.execute(
            f"INSERT OR REPLACE INTO listing_state ({', '.join(_STATE)}) SELECT {values}",
            [list(column) for column in zip(*changed, strict=True)],
        )
    return _Outcome("loaded", rows=len(step.facts))


# Legal forms and kinds of security: in so many names that they never tell two companies apart.
_FORMS = frozenset(
    """inc incorporated corp corporation co company companies ltd limited plc llc lp holding holdings group trust fund
    etf the and of common stock class ordinary share shares unit units warrant warrants right rights preferred series
    american depositary each representing""".split()  # noqa: SIM905
)


def _words(name: str) -> set[str]:
    return set(re.findall(r"[a-z0-9]+", name.casefold())) - _FORMS


class _ListingStep:
    """What one day's files change. The rules lean to a new entity: a wrong split can be aliased later, a wrong
    merge cannot be taken apart."""

    def __init__(self, states: list[_State], last: date | None, file: nasdaq.Listings, item: Item):
        self.states = states
        self.created: list[str] = []
        self.facts: list[AttrFact] = []
        self._last = last
        self._file = file
        self._day = file.file_day
        self._seq = item.seq
        self._adopt: dict[str, str] = item.meta.get("adopt") or {}
        self._ids = {s.entity_id for s in states}
        self._holder = {s.symbol: s for s in states if s.symbol}
        self._words: Counter[str] | None = None  # in how many names of the file each word is
        self._arrived: list[tuple[str, set[str]]] = []  # each name that is new at its symbol, and its new words
        # As the last file had it.
        self._before = [s for s in states if s.last_day == last and s.symbol]

    def run(self) -> None:
        self._refuse_short()
        rows = {r.symbol: r for r in self._file.rows}
        names_now = Counter(r.name for r in self._file.rows)
        names_before = Counter(s.name for s in self._before)
        # A name left when its symbol is gone from the file or carries another name now.
        left = {s.name: s for s in self._before if s.symbol not in rows or rows[s.symbol].name != s.name}
        symbols_before = {s.symbol for s in self._before}
        close = self._last is not None and (self._day - self._last).days <= RENAME_DAYS

        # Decide everything against the last file before changing any state: assets can trade symbols in one step.
        same: list[tuple[_State, nasdaq.Listing]] = []
        moved: list[tuple[_State, nasdaq.Listing]] = []
        rest: list[nasdaq.Listing] = []
        for row in self._file.rows:
            holder, source = self._holder.get(row.symbol), left.get(row.name)
            if holder and holder.name == row.name:
                same.append((holder, row))
            elif (
                source
                and row.symbol not in symbols_before
                and names_now[row.name] == names_before[row.name] == 1
                and source.etf == row.etf
            ):
                moved.append((source, row))
            else:
                rest.append(row)
        gone_elsewhere = {s.entity_id for s, _ in moved}
        new: list[nasdaq.Listing] = []
        for row in rest:
            holder = self._holder.get(row.symbol)
            if (
                holder
                and close
                and holder.last_day == self._last
                and holder.entity_id not in gone_elsewhere
                and holder.etf == row.etf
                and row.name not in left  # else it may be the other asset that has come to this symbol
                and self._same_company(holder.name, row)
            ):
                same.append((holder, row))
            else:
                new.append(row)

        for state, row in moved:
            self._release(row.symbol)
            state.symbol = row.symbol
            self._fact(state, "ticker", row.symbol)
        for state, row in same + moved:
            self._seen(state, row)
        for row in new:
            holder = self._holder.get(row.symbol)
            if holder and holder.symbol == row.symbol:  # not when it has just moved to another symbol
                self._release(row.symbol)
            self._create(row)
        if self._last and self._day > self._last:
            for state in self.states:
                if state.last_day < self._day and not state.gone:
                    self._absent(state)

    def _same_company(self, before: str, row: nasdaq.Listing) -> bool:
        """Whether a new name on the same symbol can be taken for a rename: only legal forms differ, or it keeps more
        than half of the old one's words, one of them in few names of the file. Either way no other symbol may have
        come to as many of those words in this file. Anything less may be a takeover of the symbol, which the files
        do not show in any other way."""
        if self._words is None:
            known = {s.symbol: s.name for s in self._before}
            self._words = Counter(w for r in self._file.rows for w in _words(r.name))
            changed = [r for r in self._file.rows if known.get(r.symbol) != r.name]
            self._arrived = [(r.name, _words(r.name) - _words(known.get(r.symbol, ""))) for r in changed]
        old, new = _words(before), _words(row.name)
        if any(name == before for name, _ in self._arrived):
            return False
        if old != new:
            old = {w for w in old if len(w) > 1}
        kept = old & new
        telling = 2 * len(kept) > len(old) and any(self._words[w] <= COMMON for w in kept)
        return (telling or (bool(kept) and old == new)) and all(
            len(old & words) < len(kept) for _, words in self._arrived
        )

    def _refuse_short(self) -> None:
        """Each file by itself: the smaller one could be all but empty and leave more than half of the sum."""
        ours = nasdaq.EXCHANGES["Q"]
        for file, ours_only in (("nasdaqlisted", True), ("otherlisted", False)):
            before = sum((s.exchange == ours) == ours_only for s in self._before)
            now = sum((r.exchange == ours) == ours_only for r in self._file.rows)
            if now * 2 < before:
                raise BadAnswer(f"{file} has {now} symbols after {before} in the last one: implausibly short")
        if not self._file.rows:
            raise BadAnswer("the files list no symbol")

    def _fact(self, state: _State, attr: str, value: str | None, valid_from: date | None = None) -> None:
        at = self._file.published_at
        day = valid_from or self._day
        self.facts.append(AttrFact(state.entity_id, attr, value, day, None, at, "published", self._seq))

    def _release(self, symbol: str) -> None:
        """Another asset has ``symbol`` from today on. Its former one goes on being counted absent."""
        former = self._holder.pop(symbol, None)
        if former:
            former.symbol = ""
            if not former.gone:
                self._fact(former, "ticker", None)

    def _seen(self, state: _State, row: nasdaq.Listing) -> None:
        if state.gone:  # the delisting is taken back
            self._fact(state, "delisted", None)
            self._fact(state, "delist_reason", None)
            self._fact(state, "ticker", row.symbol)
        if state.name != row.name:
            self._fact(state, "name", row.name)
        if state.exchange != row.exchange:
            self._fact(state, "exchange", row.exchange)
        state.name, state.exchange, state.etf, state.last_day = row.name, row.exchange, row.etf, self._day
        state.absent_days, state.first_absent_day, state.gone = 0, None, False

    def _create(self, row: nasdaq.Listing) -> None:
        id = self._adopt.get(row.symbol)
        adopted = id is not None and id not in self._ids
        if not adopted:
            parts = ["asset", nasdaq.SOURCE, row.symbol, self._day.isoformat()]
            # Taken only when two files of one day each bring another asset to the symbol.
            while (id := stable_id(*parts)) in self._ids:
                parts.append("again")
        self._ids.add(id)
        self.created.append(id)
        state = _State(id, row.symbol, row.name, row.exchange, row.etf, self._day, self._day)
        self.states.append(state)
        for attr, value in (("ticker", row.symbol), ("name", row.name), ("exchange", row.exchange)):
            self._fact(state, attr, value)
        # In the first file everything is new to us, and an adopted asset was known before its listing was.
        if self._last and not adopted:
            self._fact(state, "listed", self._day.isoformat())

    def _absent(self, state: _State) -> None:
        state.absent_days += 1
        state.first_absent_day = state.first_absent_day or self._day
        if state.absent_days >= ABSENT_DAYS:
            state.gone = True
            since = state.first_absent_day
            self._fact(state, "delisted", since.isoformat(), since)
            self._fact(state, "delist_reason", "unknown", since)
            self._fact(state, "ticker", None, since)


# -- bars ------------------------------------------------------------------------------------


@dataclass(frozen=True)
class _Series:
    symbol: str
    entity_id: str
    known_on: date  # the day of the download
    chart: yahoo.Chart
    until: date = date.max  # no bar or action after this day is taken
    handover: dict | None = None  # when the symbol passed to this asset, and from which ones (``handovers``)


@dataclass(frozen=True)
class _Pack:
    size: int
    series: list[_Series]
    rejected: list[Rejected]


def _read_bars(bodies: list[tuple[bytes, dict]], item: Item) -> _Pack:
    series: dict[str, _Series] = {}
    rejected = []
    # Whose the symbols are is known up to the day of the newest listings at the download.
    until = date.fromisoformat(item.meta["listedOn"]) if "listedOn" in item.meta else date.max
    for body, member in bodies:
        symbol, id = member.get("symbol"), member.get("entityId")
        try:
            if not symbol or not id:
                raise BadAnswer("the pack does not say whose bars these are")
            if id in series:
                raise BadAnswer("a second answer for the same asset")
            fetched_at = datetime.fromisoformat(member["fetchedAt"])
            chart = yahoo.parse_chart(body, fetched_at)
            if chart.symbol != yahoo.yahoo_symbol(symbol):
                raise BadAnswer(f"the answer is about {chart.symbol}")
            if chart.bars.date and chart.currency != "USD":
                raise BadAnswer(f"prices in {chart.currency or 'a currency it does not name'}, not USD")
        except MemoryError:
            raise
        except Exception as e:
            rejected.append(Rejected(symbol, id, _reason(e)))
            continue
        handover = (item.meta.get("handovers") or {}).get(id)
        series[id] = _Series(symbol, id, _utc_day(fetched_at), _cut(chart, until), until, handover)
    return _Pack(len(bodies), list(series.values()), rejected)


def _cut(chart: yahoo.Chart, until: date) -> yahoo.Chart:
    """The chart without the bars after a day. Its splits stay: how exact the earlier bars are depends on them."""
    n = bisect_right(chart.bars.date, until)
    return replace(chart, bars=yahoo.Bars(*(getattr(chart.bars, f.name)[:n] for f in fields(yahoo.Bars))))


def _pack_outcome(pack: _Pack, rejected: Sequence[Rejected], rows: int) -> _Outcome:
    if not rejected:
        return _Outcome("loaded", rows=rows)
    error = "; ".join(f"{r.symbol}: {r.reason}" for r in rejected)
    return _Outcome("failed" if len(rejected) == pack.size else "partial", error, rows, tuple(rejected))


def _bars_to_catalog(con: duckdb.DuckDBPyConnection, item: Item, pack: _Pack) -> _Outcome:
    """The first trade date, for assets that nothing says were listed. When that became public is not known."""
    ids = [s.entity_id for s in pack.series]
    _add_entities(con, "asset", ids, item)
    known = con.execute(
        "SELECT DISTINCT entity_id FROM entity_attrs WHERE attr = 'listed' AND value IS NOT NULL "
        "AND entity_id IN (SELECT unnest(?::VARCHAR[]))",
        [ids],
    ).fetchall()
    listed = {r[0] for r in known}
    facts = [
        AttrFact(s.entity_id, "listed", first.isoformat(), first, src_seq=item.seq)
        for s in pack.series
        if s.entity_id not in listed
        and (first := s.chart.first_trade_date)
        # One from before the symbol came to this asset may be the former holder's.
        and not (s.handover and first.isoformat() <= s.handover["since"])
    ]
    if facts:
        insert_attrs(con, facts, _naive(item.fetched_at))
    return _pack_outcome(pack, pack.rejected, len(facts))


def _bars_to_market(con: duckdb.DuckDBPyConnection, item: Item, pack: _Pack) -> _Outcome:
    refused = _stage(con, pack.series)
    reasons = _disagreements(con) | refused
    if reasons:
        for table in ("new_series", "new_bars", "new_actions"):
            con.execute(f"DELETE FROM {table} WHERE entity_id IN (SELECT unnest(?::VARCHAR[]))", [list(reasons)])
    rows = _write_bars(con, item.seq) + _write_actions(con, item.seq)
    _write_doubts(con, item.seq)
    con.execute(
        """
        INSERT INTO series (entity_id, symbol, source_symbol, currency, first_trade_date, known_on, src_seq)
        SELECT n.entity_id, n.symbol, n.source_symbol, n.currency, n.first_trade_date, n.known_on, ?
        FROM new_series n LEFT JOIN (
            SELECT * FROM series QUALIFY row_number() OVER (PARTITION BY entity_id ORDER BY src_seq DESC) = 1
        ) o ON o.entity_id = n.entity_id
        WHERE (n.symbol, n.source_symbol, n.currency, n.first_trade_date)
            IS DISTINCT FROM (o.symbol, o.source_symbol, o.currency, o.first_trade_date)
        ORDER BY n.entity_id
        """,
        [item.seq],
    )
    for table in ("new_series", "new_bars", "new_actions", "next_splits", "old_bars"):  # a failed load rolls them back
        con.execute(f"DROP TABLE temp.{table}")
    disagreed = [Rejected(s.symbol, s.entity_id, reasons[s.entity_id]) for s in pack.series if s.entity_id in reasons]
    return _pack_outcome(pack, [*pack.rejected, *disagreed], rows)


def _stage(con: duckdb.DuckDBPyConnection, series: list[_Series]) -> dict[str, str]:
    """The pack as temporary tables, and ``old_bars``: the latest version of the stored bars in each answer's span.
    Returns the answers that cannot be loaded, ``{entity id: reason}``.

    The ``slack`` of a volume or an amount is what the source's own rounding of adjusted values can be worth in raw
    ones: after a 1:100 reverse split an old volume comes in hundreds. Twice that, as both may be drawn (``yahoo``).
    """
    con.execute("""
        CREATE TEMP TABLE new_series (entity_id VARCHAR, symbol VARCHAR, source_symbol VARCHAR, currency VARCHAR,
            first_trade_date DATE, first DATE, last DATE, known_on DATE);
        CREATE TEMP TABLE new_bars (entity_id VARCHAR, date DATE, open DOUBLE, high DOUBLE, low DOUBLE, close DOUBLE,
            volume BIGINT, slack DOUBLE);
        CREATE TEMP TABLE new_actions (entity_id VARCHAR, ex_date DATE, kind VARCHAR, ratio DOUBLE, amount DOUBLE,
            slack DOUBLE);
        -- Splits the answer has applied but that are not taken yet: they are after the day of the listings.
        CREATE TEMP TABLE next_splits (entity_id VARCHAR, ex_date DATE, ratio DOUBLE);
    """)
    for s in series:
        chart, bars = s.chart, s.chart.bars

        def factor(day: date, splits: list[yahoo.Split] = chart.splits) -> float:
            return math.prod(x.ratio for x in splits if x.ex_date > day)

        def amount_slack(day: date) -> float:
            # With a split since, what the source has rounded can also tip our own last decimal.
            f = factor(day)
            return 1e-6 * f + (1.01e-4 if f != 1 else 0)

        first, last = (bars.date[0], bars.date[-1]) if bars.date else (None, None)
        con.execute(
            "INSERT INTO new_series VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            [s.entity_id, s.symbol, chart.symbol, chart.currency, chart.first_trade_date, first, last, s.known_on],
        )
        if bars.date:
            con.execute(
                """
                INSERT INTO new_bars SELECT ?, unnest(?::DATE[]), unnest(?::DOUBLE[]), unnest(?::DOUBLE[]),
                    unnest(?::DOUBLE[]), unnest(?::DOUBLE[]), unnest(?::BIGINT[]), unnest(?::DOUBLE[])
                """,
                [
                    s.entity_id,
                    bars.date,
                    bars.open,
                    bars.high,
                    bars.low,
                    bars.close,
                    bars.volume,
                    [1 + 2 / factor(d) for d in bars.date] if chart.splits else [3.0] * len(bars.date),
                ],
            )
        actions = [(x.ex_date, "split", x.ratio, None, 0.0) for x in chart.splits]
        actions += [(x.ex_date, "dividend", None, x.amount, amount_slack(x.ex_date)) for x in chart.dividends]
        for x in chart.splits:
            if x.ex_date > s.until:
                con.execute("INSERT INTO next_splits VALUES (?, ?, ?)", [s.entity_id, x.ex_date, x.ratio])
        actions = [a for a in actions if a[0] <= s.until]
        if actions:
            days, kinds, ratios, amounts, slacks = map(list, zip(*actions, strict=True))
            con.execute(
                "INSERT INTO new_actions SELECT ?, unnest(?::DATE[]), unnest(?::VARCHAR[]), unnest(?::DOUBLE[]), "
                "unnest(?::DOUBLE[]), unnest(?::DOUBLE[])",
                [s.entity_id, days, kinds, ratios, amounts, slacks],
            )
    refused = _cut_former_holders(con, series)
    latest = ", ".join(
        f"CASE WHEN r.entity_id IS NULL THEN b.{c} ELSE r.{c} END AS {c}"
        for c in ("open", "high", "low", "close", "volume")
    )
    con.execute(f"""
        CREATE TEMP TABLE old_bars AS
        SELECT b.entity_id, b.date, {latest}
        FROM bars b
        JOIN new_series n ON n.entity_id = b.entity_id AND b.date BETWEEN n.first AND n.last
        LEFT JOIN (
            SELECT * FROM bar_revisions WHERE entity_id IN (SELECT entity_id FROM new_series)
            QUALIFY row_number() OVER (PARTITION BY entity_id, date ORDER BY known_on DESC, src_seq DESC) = 1
        ) r ON r.entity_id = b.entity_id AND r.date = b.date
    """)
    return refused


def _allowed(column: str) -> str:
    """How far a value of the answer (``n``) may be from the stored one (``o``) and still be the same: relative, and
    one step of our rounding."""
    if column == "volume":
        return "greatest(0.005 * o.volume, n.slack)"
    return f"greatest(1e-4 * o.{column}, CASE WHEN o.{column} >= 1 THEN 1.5e-4 ELSE 1.5e-6 END)"


def _cut_former_holders(con: duckdb.DuckDBPyConnection, series: list[_Series]) -> dict[str, str]:
    """Take out of an answer what may be another company's: the source may go on giving a symbol's old bars.

    The listings say since when the symbol is this asset's. Bars up to that day are its own only when they continue
    the ones stored for it: counted back from that day they have the same closes, and on three days (or all there are)
    the same volumes. Two days in a row with other closes end that, and nothing older than its first stored bar is
    taken in either. A split among them that is not stored may be the former holder's, unless the bars before it fit
    too: then they prove nothing. Such a dividend, which no bar shows, is left out. Without that proof everything up
    to that day is left out, which costs a real bar of the day itself and the history an asset may have from another
    market.

    The source may switch a symbol some days late and repeat the old one's last close until the new one trades. So the
    first bars of an asset without any are taken ``SETTLED`` days after the change, from its first day with trading
    on, and nothing older later.

    Returns ``{entity id: reason}`` of those that wait for that, or whose stored bars end before the change and are
    not continued.
    """
    passed = [(s.entity_id, s.handover["since"], s.known_on) for s in series if s.handover]
    if not passed:
        return {}
    ids, since, known_on = map(list, zip(*passed, strict=True))
    con.execute(
        f"""
        CREATE TEMP TABLE cuts AS
        WITH passed AS (
            SELECT unnest(?::VARCHAR[]) AS entity_id, unnest(?::DATE[]) AS since, unnest(?::DATE[]) AS known_on
        ), own AS (
            SELECT v.* FROM (
                SELECT entity_id, date, close, volume, date AS known_on, src_seq FROM bars
                UNION ALL
                SELECT entity_id, date, close, volume, known_on, src_seq FROM bar_revisions
            ) v WHERE entity_id IN (SELECT entity_id FROM passed)
            QUALIFY row_number() OVER (PARTITION BY entity_id, date ORDER BY known_on DESC, src_seq DESC) = 1
        ), compared AS (
            SELECT o.entity_id, o.date, abs(n.close - o.close) > {_allowed("close")} AS other,
                n.volume > 0 AND o.volume > 0 AND abs(n.volume - o.volume) <= {_allowed("volume")} AS same_volume
            FROM own o JOIN new_bars n ON n.entity_id = o.entity_id AND n.date = o.date
            JOIN passed p ON p.entity_id = o.entity_id AND o.date <= p.since
        ), others AS (
            SELECT entity_id, max(date) AS last FROM (
                SELECT * FROM compared
                QUALIFY other AND lag(other) OVER (PARTITION BY entity_id ORDER BY date)
            ) GROUP BY entity_id
        ), judged AS (
            SELECT p.entity_id, p.since, p.known_on, x.last AS other_until,
                min(o.date) AS earliest, max(o.date) AS last,
                min(o.date) FILTER (o.date <= p.since) AS first, max(o.date) FILTER (o.date <= p.since) AS last_before,
                count(*) FILTER (o.date <= p.since AND o.volume > 0) AS traded,
                count(*) FILTER (NOT c.other AND c.same_volume AND (x.last IS NULL OR c.date > x.last)) AS same,
                (SELECT min(n.date) FROM new_bars n
                    WHERE n.entity_id = p.entity_id AND n.date > p.since AND n.volume > 0) AS first_trade
            FROM passed p
            LEFT JOIN own o ON o.entity_id = p.entity_id
            LEFT JOIN compared c ON c.entity_id = o.entity_id AND c.date = o.date
            LEFT JOIN others x ON x.entity_id = p.entity_id
            GROUP BY ALL
        ), stored_actions AS ({_OLD_ACTIONS}), strange AS (
            SELECT DISTINCT j.entity_id FROM judged j
            JOIN new_actions a ON a.entity_id = j.entity_id AND a.ex_date > greatest(j.first, j.other_until)
                AND a.ex_date <= j.last_before AND a.kind = 'split'
            ANTI JOIN stored_actions s ON s.entity_id = a.entity_id AND s.ex_date = a.ex_date AND s.kind = a.kind
            ANTI JOIN compared c ON c.entity_id = a.entity_id AND NOT c.other AND c.date < a.ex_date
                AND (j.other_until IS NULL OR c.date > j.other_until)
        )
        SELECT j.entity_id, since, same > 0 AND same >= least(3, traded) AND x.entity_id IS NULL AS proven,
            CASE WHEN proven THEN greatest(first - 1, other_until)
                WHEN last IS NULL THEN coalesce(first_trade - 1, DATE 'infinity')
                WHEN first IS NULL THEN earliest - 1 ELSE since END AS until,
            last <= since AND NOT proven AS not_continued, last IS NULL AND known_on <= since + ? AS too_early,
            last_before
        FROM judged j LEFT JOIN strange x ON x.entity_id = j.entity_id
        """,
        [ids, since, known_on, SETTLED],
    )
    con.execute("DELETE FROM new_bars n USING cuts c WHERE c.entity_id = n.entity_id AND n.date <= c.until")
    con.execute("DELETE FROM new_actions a USING cuts c WHERE c.entity_id = a.entity_id AND a.ex_date <= c.until")
    con.execute(f"""
        DELETE FROM new_actions a USING cuts c WHERE c.entity_id = a.entity_id AND a.kind = 'dividend'
            AND a.ex_date <= c.last_before AND NOT EXISTS (
                SELECT 1 FROM ({_OLD_ACTIONS}) s
                WHERE s.entity_id = a.entity_id AND s.ex_date = a.ex_date AND s.kind = a.kind)
    """)
    # The first trade date may be the other company's too: one from before the change is not taken over.
    con.execute("""
        UPDATE new_series SET first = (SELECT min(date) FROM new_bars b WHERE b.entity_id = new_series.entity_id),
            last = (SELECT max(date) FROM new_bars b WHERE b.entity_id = new_series.entity_id),
            first_trade_date = CASE WHEN first_trade_date > c.since THEN first_trade_date ELSE (
                SELECT arg_max(s.first_trade_date, s.src_seq) FROM series s WHERE s.entity_id = c.entity_id) END
        FROM cuts c WHERE c.entity_id = new_series.entity_id
    """)
    refused = con.execute("SELECT entity_id, since, too_early FROM cuts WHERE too_early OR not_continued").fetchall()
    con.execute("DROP TABLE temp.cuts")
    return {
        id: f"the symbol was another asset's until {since}, "
        + (
            f"and the source may still give that one's bars: they are taken from {since + timedelta(SETTLED + 1)} on"
            if too_early
            else "and the bars from before do not continue the stored ones"
        )
        for id, since, too_early in refused
    }


# The latest version of each action of the pack's assets.
_OLD_ACTIONS = """
    SELECT * FROM corporate_actions WHERE entity_id IN (SELECT entity_id FROM new_series)
    QUALIFY row_number() OVER (PARTITION BY entity_id, ex_date, kind ORDER BY known_on DESC, src_seq DESC) = 1
"""


def _disagreements(con: duckdb.DuckDBPyConnection) -> dict[str, str]:
    """``{entity id: reason}`` of the answers that do not continue what is stored.

    A correction changes single days. A split that only one side knows changes every day before it by one ratio: the
    whole overlap, or its first days when the split falls inside it. Loading that as corrections would break the
    history, so it is refused. One or two common days tell a correction from a split only by its size.
    """
    up, down = 1.5, 0.67
    rows = con.execute(
        f"""
        WITH ratios AS (
            SELECT n.entity_id, n.date, n.close / o.close AS ratio
            FROM new_bars n JOIN old_bars o ON o.entity_id = n.entity_id AND o.date = n.date
            WHERE o.close > 0
        ), ordered AS (
            SELECT *, row_number() OVER days AS k, first_value(ratio) OVER days AS first_ratio
            FROM ratios WINDOW days AS (PARTITION BY entity_id ORDER BY date)
        ), judged AS (
            SELECT entity_id, count(*) AS days, median(ratio) AS middle, any_value(first_ratio) AS first_ratio,
                -- how many of the first days are off, all by the ratio of the first
                coalesce(min(k) FILTER (NOT (abs(ratio - 1) > 0.01 AND abs(ratio - first_ratio) <= 0.01 * first_ratio)),
                    count(*) + 1) - 1 AS run
            FROM ordered GROUP BY entity_id
        )
        SELECT entity_id, CASE WHEN days >= 3 AND abs(middle - 1) > 0.01 THEN middle ELSE first_ratio END, days
        FROM judged
        WHERE (days >= 3 AND abs(middle - 1) > 0.01)
            OR run >= 3 OR (run >= 1 AND (first_ratio >= {up} OR first_ratio <= {down}))
        """
    ).fetchall()
    reasons = {
        id: f"closes differ from the stored ones by a ratio of {ratio:.4g} ({days} common days)"
        for id, ratio, days in rows
    }
    apart = con.execute("""
        SELECT entity_id FROM new_series
        WHERE first IS NOT NULL AND entity_id IN (SELECT entity_id FROM bars)
            AND entity_id NOT IN (
                SELECT n.entity_id FROM new_bars n JOIN old_bars o ON o.entity_id = n.entity_id AND o.date = n.date)
    """).fetchall()
    reasons |= {id: "no day in common with the stored bars, so they cannot be compared" for (id,) in apart}
    # Without its split, adjusted closes cannot be told from raw ones, unless those from before it are still the stored
    # ones: then the source has taken the split back, or forgot to list it (``_write_doubts``).
    missing = con.execute(f"""
        WITH old AS ({_OLD_ACTIONS})
        SELECT o.entity_id, min(o.ex_date)
        FROM old o JOIN new_series s ON s.entity_id = o.entity_id AND o.ex_date > s.first AND o.ex_date <= s.last
        WHERE o.kind = 'split' AND NOT o.voided AND NOT EXISTS (
            SELECT 1 FROM new_actions n
            WHERE n.entity_id = o.entity_id AND n.kind = 'split' AND (n.ex_date = o.ex_date OR {_MOVED}))
            AND coalesce((
                SELECT median(abs(ln(n.close / b.close))) FROM new_bars n
                JOIN old_bars b ON b.entity_id = n.entity_id AND b.date = n.date
                WHERE n.entity_id = o.entity_id AND n.date < o.ex_date
            ), 1) >= least(0.01, abs(ln(o.ratio)) / 2)
        GROUP BY o.entity_id
    """).fetchall()
    reasons |= {id: f"the stored split of {day} is missing from the answer" for id, day in missing}
    # On its first day the source may have put a split into the closes and not yet into the rest.
    halfway = con.execute(f"""
        WITH old AS ({_OLD_ACTIONS}), split AS (
            SELECT n.entity_id, max(n.ex_date) AS ex_date, arg_max(n.ratio, n.ex_date) AS ratio FROM (
                SELECT entity_id, ex_date, ratio FROM new_actions WHERE kind = 'split' UNION ALL FROM next_splits
            ) n
            ANTI JOIN (SELECT * FROM old WHERE NOT voided AND kind = 'split') o
                ON o.entity_id = n.entity_id AND o.ex_date = n.ex_date
            GROUP BY n.entity_id
        ), off AS (
            SELECT s.entity_id, s.ex_date, 'volumes' AS what, -ln(s.ratio) AS late,
                median(ln(n.volume / o.volume)) AS moved
            FROM split s JOIN new_bars n ON n.entity_id = s.entity_id AND n.date < s.ex_date AND n.volume > 0
            JOIN old_bars o ON o.entity_id = n.entity_id AND o.date = n.date AND o.volume > 0
            GROUP BY ALL HAVING count(*) >= 3
            UNION ALL
            SELECT s.entity_id, s.ex_date, 'dividends', ln(s.ratio), median(ln(n.amount / o.amount))
            FROM split s JOIN new_actions n ON n.entity_id = s.entity_id AND n.ex_date < s.ex_date
            JOIN old o ON o.entity_id = n.entity_id AND o.ex_date = n.ex_date AND o.kind = n.kind AND NOT o.voided
            WHERE n.kind = 'dividend' GROUP BY ALL
        )
        SELECT entity_id, ex_date, what FROM off WHERE abs(late) > 0.05 AND abs(moved - late) < abs(moved)
    """).fetchall()
    return reasons | {id: f"its {what} do not carry the split of {day} yet" for id, day, what in halfway}


# Whether the split ``n`` of the answer can be the stored split ``o`` on another day: the same ratio, on a day that has
# none stored. Over ``old``, the latest versions.
_MOVED = """(n.kind = 'split' AND n.ex_date <> o.ex_date AND abs(n.ratio - o.ratio) <= 1e-6 * o.ratio AND NOT EXISTS (
    SELECT 1 FROM old p WHERE p.entity_id = n.entity_id AND p.ex_date = n.ex_date AND p.kind = 'split'
        AND NOT p.voided))"""

# Whether the dividend ``n`` of the answer is the stored ``o`` on another day: the same amount on a day that has none
# stored, much nearer to ``o`` than dividends of this asset (``gaps``) are to each other. Most pay the same amount again
# and again, so the next regular one must not pass for the one that an answer happened to leave out.
_POSTPONED = """(n.kind = 'dividend' AND abs(n.amount - o.amount) <= greatest(1e-4 * o.amount, n.slack)
    AND NOT EXISTS (SELECT 1 FROM gaps p WHERE p.entity_id = n.entity_id AND p.ex_date = n.ex_date)
    AND abs(n.ex_date - o.ex_date) < (
        SELECT p.days / 2 FROM gaps p WHERE p.entity_id = o.entity_id AND p.ex_date = o.ex_date))"""

# The days from each valid dividend to the nearest other one; one week, the shortest interval in use, for a lone one.
_GAPS = """
    SELECT entity_id, ex_date,
        least(90, coalesce(least(ex_date - lag(ex_date) OVER w, lead(ex_date) OVER w - ex_date), 7)) AS days
    FROM old WHERE kind = 'dividend' AND NOT voided WINDOW w AS (PARTITION BY entity_id ORDER BY ex_date)
"""

# The stored actions that an answer over their day does not list. The first day is left out: the span may begin during
# it. Over ``old`` too.
_ABSENT = """
    SELECT o.*, s.known_on AS answered_on FROM old o
    JOIN new_series s ON s.entity_id = o.entity_id AND o.ex_date > s.first AND o.ex_date <= s.last
    ANTI JOIN new_actions n ON n.entity_id = o.entity_id AND n.ex_date = o.ex_date AND n.kind = o.kind
    WHERE NOT o.voided
"""

# The latest word on each doubt about the pack's assets.
_OLD_DOUBTS = """
    SELECT * FROM action_doubts WHERE entity_id IN (SELECT entity_id FROM new_series)
    QUALIFY row_number() OVER (PARTITION BY entity_id, ex_date, kind ORDER BY src_seq DESC) = 1
"""


def _write_bars(con: duckdb.DuckDBPyConnection, seq: int) -> int:
    """Days not stored yet, then corrections. A correction changes only the values that differ; a value the source
    no longer gives is not one. Below ``_allowed`` it is noise."""

    def differs(column: str) -> str:
        changed = f"abs(n.{column} - o.{column}) > {_allowed(column)}"
        return f"(n.{column} IS NOT NULL AND (o.{column} IS NULL OR {changed}))"

    columns = ("open", "high", "low", "close", "volume")
    values = ", ".join(f"CASE WHEN {differs(c)} THEN n.{c} ELSE o.{c} END" for c in columns)
    revised = con.execute(
        f"""
        INSERT INTO bar_revisions (entity_id, date, {", ".join(columns)}, known_on, src_seq)
        SELECT n.entity_id, n.date, {values}, greatest(s.known_on, n.date), ?
        FROM new_bars n
        JOIN old_bars o ON o.entity_id = n.entity_id AND o.date = n.date
        JOIN new_series s ON s.entity_id = n.entity_id
        WHERE {" OR ".join(map(differs, columns))}
        ORDER BY n.entity_id, n.date
        """,
        [seq],
    ).fetchone()[0]
    added = con.execute(
        f"""
        INSERT INTO bars (entity_id, date, {", ".join(columns)}, src_seq)
        SELECT n.entity_id, n.date, {", ".join(f"n.{c}" for c in columns)}, ?
        FROM new_bars n ANTI JOIN old_bars o ON o.entity_id = n.entity_id AND o.date = n.date
        ORDER BY n.entity_id, n.date
        """,
        [seq],
    ).fetchone()[0]
    return revised + added


def _write_actions(con: duckdb.DuckDBPyConnection, seq: int) -> int:
    """A first version is public by its ex-date; a change, a return or a void is known on the day of the download.

    So is an action inside the days already stored: an earlier answer covered its ex-date and did not have it. And so
    is one equal to an action the same answer takes back: it has moved, and a day must not have both.

    An action is void when an answer over its day does not list it, and either lists it on another day (``_MOVED``,
    ``_POSTPONED``), or an answer ``SETTLED`` days before did not list it either: the source sometimes leaves events
    out for a night. Until then it is valid and in doubt (``_write_doubts``).
    """
    return con.execute(
        f"""
        INSERT INTO corporate_actions (entity_id, ex_date, kind, ratio, amount, voided, known_on, src_seq)
        WITH old AS ({_OLD_ACTIONS}), stored AS (
            SELECT entity_id, min(date) AS first, max(date) AS last FROM bars
            WHERE src_seq < $seq AND entity_id IN (SELECT entity_id FROM new_series) GROUP BY entity_id
        ), gaps AS ({_GAPS}), gone AS (
            SELECT o.* FROM ({_ABSENT}) o
            LEFT JOIN ({_OLD_DOUBTS}) d ON d.entity_id = o.entity_id AND d.ex_date = o.ex_date AND d.kind = o.kind
            WHERE (d.missing AND d.known_on + {SETTLED} <= o.answered_on) OR EXISTS (
                SELECT 1 FROM new_actions n WHERE n.entity_id = o.entity_id AND n.kind = o.kind
                    AND ({_MOVED} OR {_POSTPONED}))
        )
        SELECT entity_id, ex_date, kind, ratio, amount, voided, known_on, $seq FROM (
            SELECT n.entity_id, n.ex_date, n.kind, n.ratio, n.amount, false AS voided,
                CASE WHEN o.entity_id IS NULL AND (b.entity_id IS NULL OR n.ex_date <= b.first OR n.ex_date > b.last)
                        AND NOT EXISTS (SELECT 1 FROM gone g WHERE g.entity_id = n.entity_id AND g.kind = n.kind
                            AND abs(coalesce(g.ratio, g.amount) - coalesce(n.ratio, n.amount))
                                <= greatest(1e-4 * coalesce(g.ratio, g.amount), n.slack))
                    THEN n.ex_date ELSE greatest(s.known_on, n.ex_date) END AS known_on
            FROM new_actions n
            JOIN new_series s ON s.entity_id = n.entity_id
            LEFT JOIN old o ON o.entity_id = n.entity_id AND o.ex_date = n.ex_date AND o.kind = n.kind
            LEFT JOIN stored b ON b.entity_id = n.entity_id
            WHERE o.entity_id IS NULL OR o.voided
                OR abs(n.ratio - o.ratio) > 1e-6 * o.ratio
                OR abs(n.amount - o.amount) > greatest(1e-4 * o.amount, n.slack)
            UNION ALL
            SELECT entity_id, ex_date, kind, ratio, amount, true, greatest(answered_on, ex_date) FROM gone
        ) ORDER BY entity_id, ex_date, kind
        """,
        {"seq": seq},
    ).fetchone()[0]


def _write_doubts(con: duckdb.DuckDBPyConnection, seq: int) -> None:
    """Which valid actions the answer should have listed and did not, and which of those in doubt it did list. The next
    downloads reach back to the first ones (``manager``), so that an answer settles them."""
    con.execute(
        f"""
        INSERT INTO action_doubts (entity_id, ex_date, kind, missing, known_on, src_seq)
        WITH old AS ({_OLD_ACTIONS}), doubts AS ({_OLD_DOUBTS})
        SELECT entity_id, ex_date, kind, missing, known_on, $seq FROM (
            SELECT o.entity_id, o.ex_date, o.kind, true AS missing, o.answered_on AS known_on FROM ({_ABSENT}) o
            ANTI JOIN (SELECT * FROM doubts WHERE missing) d
                ON d.entity_id = o.entity_id AND d.ex_date = o.ex_date AND d.kind = o.kind
            UNION ALL
            SELECT d.entity_id, d.ex_date, d.kind, false, s.known_on
            FROM doubts d JOIN new_actions n ON n.entity_id = d.entity_id AND n.ex_date = d.ex_date AND n.kind = d.kind
            JOIN new_series s ON s.entity_id = d.entity_id
            WHERE d.missing
        ) ORDER BY entity_id, ex_date, kind
        """,
        {"seq": seq},
    )


# -- drivers ---------------------------------------------------------------------------------


def _read_gscpi(bodies: list[tuple[bytes, dict]], item: Item) -> list[tuple[date, float]]:
    return gscpi.parse_gscpi(bodies[0][0])


def _gscpi_to_catalog(con: duckdb.DuckDBPyConnection, item: Item, values: list[tuple[date, float]]) -> _Outcome:
    _add_entities(con, "driver", [GSCPI_ID], item)
    if con.execute("SELECT 1 FROM entity_attrs WHERE entity_id = ? AND attr = 'name'", [GSCPI_ID]).fetchone():
        return _Outcome("loaded")
    at = item.fetched_at
    name = AttrFact(GSCPI_ID, "name", gscpi.NAME, _utc_day(at), None, at, "observed", item.seq)
    insert_attrs(con, [name], _naive(at))
    return _Outcome("loaded", rows=1)


def _gscpi_to_market(con: duckdb.DuckDBPyConnection, item: Item, values: list[tuple[date, float]]) -> _Outcome:
    """The whole release as a vintage, unless it repeats the last one."""
    last = con.execute(
        """
        SELECT date, value FROM driver_values WHERE entity_id = $id AND src_seq = (
            SELECT src_seq FROM driver_values WHERE entity_id = $id ORDER BY known_on DESC, src_seq DESC LIMIT 1)
        ORDER BY date
        """,
        {"id": GSCPI_ID},
    ).fetchall()
    if last == values:
        return _Outcome("loaded")
    con.execute(
        """
        INSERT INTO driver_values (entity_id, date, value, known_on, known_basis, src_seq)
        SELECT ?, unnest(?::DATE[]), unnest(?::DOUBLE[]), ?, 'observed', ?
        """,
        [GSCPI_ID, [d for d, _ in values], [v for _, v in values], _utc_day(item.fetched_at), item.seq],
    )
    return _Outcome("loaded", rows=len(values))


# (source, kind): how to read an item, and what it gives the catalog and the market store. Items of any other source
# are in the archive for someone else; the ledgers count them as seen.
_SOURCES: dict[tuple[str, str], tuple[Callable, Callable | None, Callable | None]] = {
    (nasdaq.SOURCE, nasdaq.KIND): (_read_listings, _listings_to_catalog, None),
    (yahoo.SOURCE, yahoo.KIND): (_read_bars, _bars_to_catalog, _bars_to_market),
    (gscpi.SOURCE, gscpi.KIND): (_read_gscpi, _gscpi_to_catalog, _gscpi_to_market),
}
