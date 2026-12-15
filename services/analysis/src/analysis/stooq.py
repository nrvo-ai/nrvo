"""Stooq: the owner's downloaded price files as an archived cross-check of our bars, never a source of them.

``stooq-import`` puts the zips in the raw archive, where the loader passes over them. ``stooq-check`` compares our
closes with the ones in the archived US zip and prints what it finds. It changes nothing and writes no file: the
files are for personal use, so their figures go to the operator's terminal and nowhere else.

Both commands are safe beside the running service: the import touches only ``raw/``, the check only reads ``raw/``
and a sealed market generation, and neither opens the catalog, which the service holds.

Stooq's closes are adjusted for splits and dividends as of the file's last date, so ours are taken fully adjusted as
of that same day. A small difference that stays the same over a stretch of days is not a wrong price: every adjusted
close before a dividend carries that dividend, so one that the two sources treat differently (a special dividend, a
spin-off) shifts all earlier days by about its share of the price.
"""

import argparse
import bisect
import hashlib
import io
import itertools
import math
import re
import statistics
import sys
import textwrap
import zipfile
import zlib
from collections.abc import Iterable
from dataclasses import dataclass
from datetime import UTC, date, datetime
from pathlib import Path

import duckdb

from .config import Settings
from .series import daily_sql
from .store.archive import Archive, ArchiveExists, Item
from .store.market import MarketStore

SOURCE, KIND = "stooq", "cross-check"
US_ZIP = "d_us_txt.zip"

_HEADER = "<TICKER>,<PER>,<DATE>,<TIME>,<OPEN>,<HIGH>,<LOW>,<CLOSE>,<VOL>,<OPENINT>"
_CHUNK = 1024 * 1024
# What reading a damaged, encrypted or unknown kind of zip can raise.
_BAD_ZIP = (zipfile.BadZipFile, zlib.error, EOFError, RuntimeError, NotImplementedError)

CLOSE_ENOUGH = 0.005
# A symbol looks wrong beyond any of these. They leave room for dividends that the sources treat differently; a split
# that one side lacks, or another company's prices, is far outside them.
_MAX_MEDIAN, _MAX_P95, _MAX_WORST, _MAX_MISSING = 0.01, 0.05, 0.20, 0.01

# A plain symbol or a share class. W, U and R after the dot are warrants, units and rights.
_SYMBOL = re.compile(r"([A-Z]+)(?:\.([A-Z]))?")
_NOT_CLASSES = "WUR"

# What the report explains of a symbol that looks wrong.
_STEP = 0.002  # a smaller change of the ratio at an event is not shown
_AROUND = 5  # days on each side that give the ratio before and after an event
_SHOWN = 6  # events, the largest first

_NOTE = (
    "Small steady differences are expected: every close before a dividend is adjusted for it, so a special dividend "
    "that the two sources treat differently shifts all earlier days by about its share of the price. Look at the "
    "symbols that look wrong. This is a cross-check only: nothing was changed and no file was written."
)


def add_commands(subparsers: argparse._SubParsersAction) -> None:
    """Register ``stooq-import`` and ``stooq-check``; each sets ``run(args, settings) -> exit code``."""
    p = subparsers.add_parser("stooq-import", help="archive downloaded Stooq zips, unchanged, for stooq-check")
    p.add_argument("zips", nargs="+", type=Path, metavar="zip", help="a file as downloaded; it is copied")
    p.set_defaults(run=run_import)

    p = subparsers.add_parser(
        "stooq-check",
        help="compare our closes with the archived Stooq file",
        description=f"Compare our fully adjusted closes with the archived Stooq US file. {_NOTE}",
    )
    p.add_argument("--symbols", type=_symbols, metavar="A,B", help="as in the listings (BRK.B); default: all we have")
    p.add_argument("--name", default=US_ZIP, help="the archived file; the latest of that name is read (%(default)s)")
    p.add_argument("--limit", type=_positive, metavar="N", help="check only the first N symbols, by name")
    p.set_defaults(run=run_check)


def _symbols(text: str) -> list[str]:
    symbols = sorted({s.strip().upper() for s in text.split(",")} - {""})
    if not symbols:
        raise argparse.ArgumentTypeError("no symbol given")
    return symbols


def _positive(text: str) -> int:
    n = int(text)
    if n < 1:
        raise argparse.ArgumentTypeError("must be at least 1")
    return n


# -- import ----------------------------------------------------------------------------------


def run_import(args: argparse.Namespace, settings: Settings) -> int:
    """Archive each zip by itself; 1 when any was refused."""
    archive = Archive(settings.data_dir)
    refused = 0
    for path in args.zips:
        try:
            print(f"{path}: {_import(archive, path)}", flush=True)
        except (*_BAD_ZIP, ArchiveExists, ValueError, OSError) as e:
            refused += 1
            reason = f"not a whole zip: {e}" if isinstance(e, _BAD_ZIP) else _reason(e)
            print(f"{path}: refused, {reason}", file=sys.stderr, flush=True)
    return 1 if refused else 0


def _reason(e: Exception) -> str:
    if isinstance(e, ArchiveExists):
        return "a different file of that name was archived today; give this one another name"
    return str(e)


def _import(archive: Archive, path: Path) -> str:
    with path.open("rb") as f:
        sha = hashlib.file_digest(f, "sha256").hexdigest()
    for item in archive.items():
        if item.source == SOURCE and item.sha256 == sha:
            return f"already archived as item {item.seq} ({item.name}, {item.day}); nothing added"
    last = _read_whole(path)
    now = datetime.now(UTC)
    meta = {"lastDay": last and last.isoformat()}
    item = archive.put_file(SOURCE, now.date(), path.name, path, kind=KIND, fetched_at=now, meta=meta)
    return f"archived as item {item.seq} ({item.size:,} bytes, prices up to {last or 'an unknown day'})"


def _read_whole(path: Path) -> date | None:
    """Read every member to its end, which checks it against its CRC, and return the last day of any.

    That day is what the closes are adjusted to. It is kept with the item because finding it takes reading it all.
    """
    last = None
    with zipfile.ZipFile(path) as z:
        for info in z.infolist():
            tail = b""
            with z.open(info) as f:
                while chunk := f.read(_CHUNK):
                    tail = (tail + chunk)[-1000:]
            day = _last_day(tail)
            if day and (last is None or day > last):
                last = day
    return last


def _last_day(tail: bytes) -> date | None:
    """The date of the last row, None when it is not a row of daily prices (an empty member, a header alone)."""
    lines = tail.decode("ascii", "replace").split()
    fields = lines[-1].split(",") if lines else []
    if len(fields) != 10 or fields[1] != "D":
        return None
    try:
        return _day(fields[2])
    except ValueError:
        return None


def _day(text: str) -> date:
    return datetime.strptime(text, "%Y%m%d").date()


# -- check -----------------------------------------------------------------------------------


@dataclass(frozen=True)
class Comparison:
    """Two series of closes over the days both have. Differences are relative to ours; ``only_*`` count the days that
    one side lacks within the span both cover."""

    days: int
    median: float
    p95: float
    within: int  # days that differ by at most CLOSE_ENOUGH
    worst_day: date
    worst: float
    ours: float
    theirs: float
    only_ours: int
    only_theirs: int

    def problems(self) -> list[str]:
        """Why the symbol looks wrong; empty when it does not."""
        missing = self.only_ours + self.only_theirs
        found = []
        if self.median > _MAX_MEDIAN:
            found.append(f"median difference {self.median:.2%}")
        if self.p95 > _MAX_P95:
            found.append(f"95th percentile {self.p95:.2%}")
        if self.worst > _MAX_WORST:
            found.append(f"{self.worst:.2%} on {self.worst_day}")
        if missing > _MAX_MISSING * (self.days + missing):
            found.append(f"{missing} days that only one side has")
        return found


@dataclass(frozen=True)
class Step:
    """A dividend or split of ours at which the ratio of the two series changes. The cuts are what each side takes out
    of the earlier prices there, as a share of them (of a split: beyond the split itself, so ours is 0)."""

    day: date
    what: str
    ours: float
    theirs: float


def steps(ours: dict[date, float], theirs: dict[date, float], raw: dict[date, float], events: list) -> list[Step]:
    """The steps, the largest first. An event where the ratio is not steady on both sides gives none: in old prices
    of a fraction of a cent the rounding moves it every day."""
    common = sorted(ours.keys() & theirs.keys())
    ratio = [theirs[d] / ours[d] for d in common]
    found = []
    closes = sorted(raw)
    for day, of_day in itertools.groupby(events, key=lambda e: e[0]):
        at = bisect.bisect_left(common, day)
        before, after = ratio[max(0, at - _AROUND) : at], ratio[at : at + _AROUND]
        if len(before) < _AROUND or len(after) < _AROUND:
            continue
        change = statistics.median(before) / statistics.median(after)
        noise = max(max(x) / min(x) - 1 for x in (before, after))
        if abs(change - 1) <= max(_STEP, 2 * noise):
            continue
        actions = [(kind, value) for _, kind, value in of_day]
        # As in ``daily_sql``: the dividend is per share of its day, the close before it per share before the split.
        paid = sum(v for k, v in actions if k == "dividend") * math.prod(v for k, v in actions if k == "split")
        share = paid / raw[closes[bisect.bisect_left(closes, day) - 1]]
        cut = share if share < 1 else 0.0
        what = ", ".join(f"{k} {v:g}" for k, v in sorted(actions, reverse=True))
        found.append(Step(day, what, cut, 1 - (1 - cut) * change))
    return sorted(found, key=lambda s: (-abs(s.theirs - s.ours), s.day))


def explain(ours: dict[date, float], theirs: dict[date, float], own: "_Own") -> list[str]:
    """What the differences of a symbol go with. It excuses nothing: the symbol stays in the list."""
    lines = []
    first, last = max(min(ours), min(theirs)), min(max(ours), max(theirs))
    for what, days in (
        ("days only ours", [d for d in ours if d not in theirs and first <= d <= last]),
        (
            "days off by more than 0.5%",
            [d for d in ours if d in theirs and abs(theirs[d] / ours[d] - 1) > CLOSE_ENOUGH],
        ),
    ):
        if untraded := [d for d in days if d in own.untraded]:
            lines.append(
                f"{len(untraded)} of {len(days)} {what} have volume 0 in our source, "
                f"{sum(own.untraded[d] for d in untraded)} of them with the close of the day before"
            )
    found = steps(ours, theirs, own.raw, own.events)
    if found:
        lines.append(
            f"the ratio steps at {len(found)} of our {len({e[0] for e in own.events})} ex-dates. Taken out there:"
        )
        lines += [f"  {s.day} {s.what}: ours {s.ours:.2%}, Stooq {s.theirs:.2%}" for s in found[:_SHOWN]]
    return lines


def compare(ours: dict[date, float], theirs: dict[date, float]) -> Comparison | None:
    """None when the two have no day in common. Closes are above zero."""
    common = ours.keys() & theirs.keys()
    if not common:
        return None
    off = {d: abs(theirs[d] / ours[d] - 1) for d in common}
    ranked = sorted(off.values())
    worst_day = max(sorted(off), key=off.__getitem__)
    first, last = max(min(ours), min(theirs)), min(max(ours), max(theirs))
    return Comparison(
        days=len(common),
        median=statistics.median(ranked),
        p95=ranked[math.ceil(0.95 * len(ranked)) - 1],
        within=sum(x <= CLOSE_ENOUGH for x in ranked),
        worst_day=worst_day,
        worst=off[worst_day],
        ours=ours[worst_day],
        theirs=theirs[worst_day],
        only_ours=sum(first <= d <= last for d in ours.keys() - common),
        only_theirs=sum(first <= d <= last for d in theirs.keys() - common),
    )


def stooq_member(symbol: str) -> str | None:
    """The file name of a symbol from the listings: ``wmt.us.txt``, ``brk-b.us.txt``.

    None for the forms whose spelling there we do not know: preferred shares, warrants, units and rights.
    """
    match = _SYMBOL.fullmatch(symbol)
    if not match or (match[2] and match[2] in _NOT_CLASSES):
        return None
    return symbol.replace(".", "-").lower() + ".us.txt"


def run_check(args: argparse.Namespace, settings: Settings) -> int:
    """Print the comparison. 0 when it ran, whatever it found; 1 when there is nothing to compare."""
    archive = Archive(settings.data_dir)
    item = _archived(archive, args.name)
    if item is None:
        return _cannot(f"no {args.name} is archived; run stooq-import first")
    if not item.meta.get("lastDay"):
        return _cannot(f"{item.name} holds no daily prices")
    generation = MarketStore(settings.data_dir).current()
    if generation is None:
        return _cannot("the market store is empty")
    try:
        # No temporary directory: DuckDB would make it next to the generation.
        with (
            zipfile.ZipFile(archive.path(item)) as z,
            duckdb.connect(str(generation.path), read_only=True, config={"temp_directory": ""}) as con,
        ):
            members = _us_members(z)
            if not members:
                return _cannot(f"{item.name} has no US symbols")
            _check(z, members, con, item, args.symbols, args.limit)
    except (zipfile.BadZipFile, OSError) as e:
        return _cannot(f"the archived {item.name} cannot be read: {e}")
    return 0


def _cannot(reason: str) -> int:
    print(f"stooq-check: {reason}", file=sys.stderr)
    return 1


def _archived(archive: Archive, name: str) -> Item | None:
    """The latest item of that name. The archive adds ``~2`` when a put that died had left other bytes there."""
    pattern = re.compile(re.escape(name) + r"(~\d+)?")
    return next((i for i in reversed(archive.items()) if i.source == SOURCE and pattern.fullmatch(i.name)), None)


def _us_members(z: zipfile.ZipFile) -> dict[str, zipfile.ZipInfo]:
    """By file name, whatever exchange folder it is in; the longer history should a symbol be in two."""
    members: dict[str, zipfile.ZipInfo] = {}
    for info in z.infolist():
        name = info.filename.rpartition("/")[2].lower()
        if name.endswith(".us.txt") and (name not in members or info.file_size > members[name].file_size):
            members[name] = info
    return members


def _check(
    z: zipfile.ZipFile,
    members: dict[str, zipfile.ZipInfo],
    con: duckdb.DuckDBPyConnection,
    item: Item,
    wanted: list[str] | None,
    limit: int | None,
) -> None:
    as_of = date.fromisoformat(item.meta["lastDay"])
    assets = _assets(con, as_of)
    symbols = wanted or sorted(assets)
    chosen = symbols[:limit]
    print(f"{item.name} (archived {item.day}) against our closes, both fully adjusted as of {as_of}.")
    if len(chosen) < len(symbols):
        print(f"The first {len(chosen)} of {len(symbols)} symbols.")
    print(
        f"\n{'symbol':<8} {'days':>6} {'median':>8} {'p95':>8} {'in 0.5%':>8}  {'worst day':<10} {'ours':>12} "
        f"{'stooq':>12} {'off by':>8} {'only ours':>9} {'only stooq':>10}"
    )

    done: list[Comparison] = []
    wrong: list[str] = []
    why: dict[str, list[str]] = {}  # by line of ``wrong``
    unknown, unmapped, absent, empty = [], [], [], []
    for symbol in chosen:
        name = stooq_member(symbol)
        if symbol not in assets:
            unknown.append(symbol)
        elif name is None:
            unmapped.append(symbol)
        elif name not in members:
            absent.append(symbol)
        else:
            try:
                theirs = _their_closes(z, members[name])
            except (*_BAD_ZIP, ValueError) as e:
                wrong.append(f"{symbol}: Stooq's data cannot be read: {e}")
                continue
            if not theirs:
                empty.append(symbol)
                continue
            ours = _our_closes(con, assets[symbol], as_of)
            c = compare(ours, theirs)
            if c is None:
                spans = [f"{min(x)} to {max(x)}" for x in (ours, theirs)]
                wrong.append(f"{symbol}: no day in common (ours {spans[0]}, Stooq {spans[1]})")
                continue
            done.append(c)
            if problems := c.problems():
                wrong.append(f"{symbol}: {', '.join(problems)}")
                why[wrong[-1]] = explain(ours, theirs, _own(con, assets[symbol], as_of))
            print(
                f"{symbol:<8} {c.days:>6} {c.median:>8.3%} {c.p95:>8.3%} {c.within / c.days:>8.1%}  {c.worst_day} "
                f"{c.ours:>12.4f} {c.theirs:>12.4f} {c.worst:>8.2%} {c.only_ours:>9} {c.only_theirs:>10}",
                flush=True,
            )

    print(f"\nCompared {len(done)} of {len(chosen)} symbols.")
    if done:
        days = sum(c.days for c in done)
        print(
            f"{days:,} common days, {sum(c.within for c in done) / days:.1%} within 0.5%; "
            f"the middle symbol's median difference is {statistics.median(c.median for c in done):.3%}. "
            f"Days only ours: {sum(c.only_ours for c in done):,}, only Stooq's: {sum(c.only_theirs for c in done):,}."
        )
    _list("We have and Stooq does not", absent)
    _list("Empty at Stooq", empty)
    _list("Left out, spelling at Stooq unknown (preferred shares, warrants, units, rights)", unmapped)
    _list(f"Without bars of ours up to {as_of}", unknown)
    print(f"\nLook wrong: {len(wrong)}")
    for line in wrong:
        print(f"  {line}")
        for reason in why.get(line, []):
            print(f"      {reason}")
    print("\n" + textwrap.fill(_NOTE, 110))


def _list(what: str, symbols: Iterable[str]) -> None:
    symbols = list(symbols)
    if symbols:
        print(f"{what}: {len(symbols)}")
        print(textwrap.fill(", ".join(symbols), 110, initial_indent="  ", subsequent_indent="  "))


def _their_closes(z: zipfile.ZipFile, info: zipfile.ZipInfo) -> dict[date, float]:
    """One member, read as a stream; empty for an empty one."""
    closes: dict[date, float] = {}
    with z.open(info) as raw, io.TextIOWrapper(raw, "ascii") as lines:
        header = next(lines, "").strip()
        if header and header != _HEADER:
            raise ValueError(f"unexpected header {header[:100]!r}")
        for number, line in enumerate(lines, start=2):
            fields = line.strip().split(",")
            if fields == [""]:
                continue
            if len(fields) != 10 or fields[1] != "D":
                raise ValueError(f"line {number} is not a daily row")
            close = float(fields[7])
            if not (math.isfinite(close) and close > 0):
                raise ValueError(f"close of {fields[7]} in line {number}")
            closes[_day(fields[2])] = close
    return closes


def _assets(con: duckdb.DuckDBPyConnection, as_of: date) -> dict[str, str]:
    """``{symbol: entity id}`` of the assets with bars up to ``as_of``, by their latest symbol. When a symbol went from
    one asset to another, it is the one that traded last."""
    rows = con.execute(
        """
        WITH named AS (
            SELECT entity_id, symbol, src_seq FROM series
            QUALIFY row_number() OVER (PARTITION BY entity_id ORDER BY src_seq DESC) = 1
        ), traded AS (
            SELECT entity_id, max(date) AS last FROM bars WHERE date <= ? GROUP BY entity_id
        )
        SELECT symbol, entity_id FROM named JOIN traded USING (entity_id)
        QUALIFY row_number() OVER (PARTITION BY symbol ORDER BY last DESC, src_seq DESC, entity_id) = 1
        """,
        [as_of],
    ).fetchall()
    return dict(rows)


# What a read of the day sees: the latest version known by then of each bar and action, without the voided actions and
# without anything later.
_BARS = """(
    SELECT * FROM (
        SELECT entity_id, date, open, high, low, close, volume, date AS known_on, src_seq FROM bars
        UNION ALL
        SELECT entity_id, date, open, high, low, close, volume, known_on, src_seq FROM bar_revisions
    ) WHERE entity_id = $id AND date <= $day AND known_on <= $day
    QUALIFY row_number() OVER (PARTITION BY date ORDER BY known_on DESC, src_seq DESC) = 1
)"""
_ACTIONS = """(
    SELECT * FROM (
        SELECT * FROM corporate_actions WHERE entity_id = $id AND ex_date <= $day AND known_on <= $day
        QUALIFY row_number() OVER (PARTITION BY ex_date, kind ORDER BY known_on DESC, src_seq DESC) = 1
    ) WHERE NOT voided
)"""


def _our_closes(con: duckdb.DuckDBPyConnection, entity_id: str, as_of: date) -> dict[date, float]:
    """Fully adjusted as of the day."""
    sql = f"SELECT date, close FROM ({daily_sql(_BARS, _ACTIONS, 'full', as_of)})"
    return dict(con.execute(sql, {"id": entity_id, "day": as_of}).fetchall())


@dataclass(frozen=True)
class _Own:
    """Our side as traded: closes, the days with volume 0, and the dividends and splits by day."""

    raw: dict[date, float]
    untraded: dict[date, bool]  # whether the close is that of the day before
    events: list[tuple[date, str, float]]


def _own(con: duckdb.DuckDBPyConnection, entity_id: str, as_of: date) -> _Own:
    params = {"id": entity_id, "day": as_of}
    rows = con.execute(f"SELECT date, close, volume FROM {_BARS} ORDER BY date", params).fetchall()
    events = con.execute(
        f"SELECT ex_date, kind, coalesce(ratio, amount) FROM {_ACTIONS} ORDER BY ex_date, kind", params
    ).fetchall()
    untraded = {d: i > 0 and rows[i - 1][1] == c for i, (d, c, v) in enumerate(rows) if v == 0}
    return _Own({d: c for d, c, _ in rows}, untraded, events)
