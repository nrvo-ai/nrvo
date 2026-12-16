"""Listings: the two symbol files Nasdaq publishes for every US exchange, read as one snapshot of a day.

Only parsing lives here. What a missing or new symbol means is decided where the listings are loaded, so a file that
might be cut short must never get that far: no trailer line, no listings.
"""

import re
from dataclasses import dataclass
from datetime import UTC, date, datetime
from zoneinfo import ZoneInfo

from ..store.archive import Archive, Item, Member
from . import BadAnswer, item_name
from .fetch import Answer

SOURCE, KIND = "nasdaq", "listings"

NASDAQ_LISTED_URL = "https://www.nasdaqtrader.com/dynamic/SymDir/nasdaqlisted.txt"
OTHER_LISTED_URL = "https://www.nasdaqtrader.com/dynamic/SymDir/otherlisted.txt"

_NASDAQ_FILE, _OTHER_FILE = "nasdaqlisted.txt", "otherlisted.txt"
_NASDAQ_HEADER = "Symbol|Security Name|Market Category|Test Issue|Financial Status|Round Lot Size|ETF|NextShares"
_OTHER_HEADER = "ACT Symbol|Security Name|Exchange|CQS Symbol|ETF|Round Lot Size|Test Issue|NASDAQ Symbol"
_TRAILER = re.compile(r"File Creation Time: (\d{8}\d{2}:\d{2})\|*")
_EASTERN = ZoneInfo("America/New_York")

EXCHANGES = {
    "Q": "Nasdaq",
    "N": "NYSE",
    "A": "NYSE American",
    "P": "NYSE Arca",
    "Z": "Cboe BZX",
    "V": "IEX",
    "F": "Texas Stock Exchange",  # not in Nasdaq's description of the file; its test symbols there are named TXSE
}


@dataclass(frozen=True)
class Listing:
    """``exchange`` is a name from ``EXCHANGES``, or the file's own code when it is a new one."""

    symbol: str
    name: str
    exchange: str
    etf: bool


@dataclass(frozen=True)
class Listings:
    """``file_day`` is the files' day in New York; ``published_at`` (UTC) is when the later of the two was made."""

    file_day: date
    published_at: datetime
    rows: list[Listing]


def archive_listings(
    archive: Archive, nasdaq: Answer | None, other: Answer | None, adopt: dict[str, str], meta: dict | None = None
) -> Item:
    """Archive both files, as received, in one pack: one without the other says nothing about a missing symbol.

    When only one arrived (the other is None) it is archived all the same; such a pack is never loaded.
    ``adopt`` (``load.adoptions``) is kept with them, so that a rebuild repeats the decision without the seeds.
    """
    arrived = [(name, a) for name, a in ((_NASDAQ_FILE, nasdaq), (_OTHER_FILE, other)) if a]
    at = max(a.fetched_at for _, a in arrived)
    members = [Member(name, a.body, a.url, a.fetched_at) for name, a in arrived]
    day, name = at.astimezone(UTC).date(), item_name(at, "listings.zip")
    return archive.put_pack(SOURCE, day, name, members, kind=KIND, fetched_at=at, meta={**(meta or {}), "adopt": adopt})


def read_listings(bodies: dict[str, bytes]) -> Listings:
    """The listings of a pack, given its bodies by member name."""
    missing = [name for name in (_NASDAQ_FILE, _OTHER_FILE) if name not in bodies]
    if missing:
        raise BadAnswer(f"the pack has no {' and no '.join(missing)}")
    return parse_listings(bodies[_NASDAQ_FILE], bodies[_OTHER_FILE])


def parse_listings(nasdaq_bytes: bytes, other_bytes: bytes) -> Listings:
    nasdaq_at, nasdaq = _read("nasdaqlisted", nasdaq_bytes, _NASDAQ_HEADER)
    other_at, other = _read("otherlisted", other_bytes, _OTHER_HEADER)
    if nasdaq_at.date() != other_at.date():
        raise BadAnswer(f"the files are from two days: {nasdaq_at.date()} and {other_at.date()}")
    rows = [
        Listing(r["Symbol"], r["Security Name"], EXCHANGES["Q"], r["ETF"] == "Y")
        for r in nasdaq
        if r["Test Issue"] != "Y"
    ]
    rows += [
        Listing(r["ACT Symbol"], r["Security Name"], EXCHANGES.get(r["Exchange"], r["Exchange"]), r["ETF"] == "Y")
        for r in other
        if r["Test Issue"] != "Y"
    ]
    seen: set[str] = set()
    for row in rows:
        if not row.symbol or not row.name:
            raise BadAnswer(f"a line without a symbol or a name: {row}")
        if row.symbol in seen:
            raise BadAnswer(f"symbol {row.symbol} is listed twice")
        seen.add(row.symbol)
    return Listings(nasdaq_at.date(), max(nasdaq_at, other_at).astimezone(UTC), rows)


def _read(file: str, data: bytes, header: str) -> tuple[datetime, list[dict[str, str]]]:
    try:
        lines = data.decode("utf-8").splitlines()
    except UnicodeDecodeError as e:
        raise BadAnswer(f"{file}: not UTF-8 text") from e
    while lines and not lines[-1].strip():
        lines.pop()
    if not lines or lines[0] != header:
        raise BadAnswer(f"{file}: unexpected header {lines[0][:200] if lines else ''!r}")
    trailer = _TRAILER.fullmatch(lines[-1].strip())
    if not trailer:
        raise BadAnswer(f"{file}: no 'File Creation Time' line at the end, so it may be cut short")
    try:
        made_at = datetime.strptime(trailer[1], "%m%d%Y%H:%M").replace(tzinfo=_EASTERN)
    except ValueError as e:
        raise BadAnswer(f"{file}: bad creation time {trailer[1]!r}") from e
    columns = header.split("|")
    rows = []
    for number, line in enumerate(lines[1:-1], start=2):
        fields = [f.strip() for f in line.split("|")]
        if len(fields) != len(columns):
            raise BadAnswer(f"{file}: line {number} has {len(fields)} fields, not {len(columns)}")
        rows.append(dict(zip(columns, fields, strict=True)))
    return made_at, rows
