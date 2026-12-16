"""Which two listed assets may be one security under two ids: proposals for an operator, never joins.

When a company changes its name and its symbol, the exchange's files show one asset leave and another one come. With
each list of tickers from the SEC, ``propose`` looks at every asset that left and those that came around then, and
writes down what it finds: ``proposed`` when nothing is left to doubt, else ``unsure`` with the reason. No read of
prices or attributes changes by it. An operator decides (``store/decisions.py``), and what was decided is not looked at
here: so a rebuild finds the same.

The closes on the two sides are the market store's, which a load of this item cannot count on. They are looked up when
the list is fetched (``closes``) and archived with it.
"""

import re
from collections import defaultdict
from collections.abc import Iterable, Mapping
from dataclasses import astuple, dataclass, replace
from datetime import date, timedelta

import duckdb

from ..store.archive import Item
from ..store.catalog import Catalog
from ..store.decisions import LAST_PROPOSALS
from ..store.market import ATTACHED, MarketStore, known_actions_sql, known_bars_sql
from . import sec
from .outcome import naive

NEAR_DAYS = 30  # further apart than this, a security that left and one that came are not worth a doubt
RIVAL_DAYS = 7  # another share of the company that comes or goes so near to the change may be the one
PRICE_DAYS = 10  # a close further than this from the change says nothing about it
PRICE_RATIO = 1.5  # between the two closes, splits taken out; more is for a person to look at

# -- what a listed name says the security is -------------------------------------------------

_OTHER = re.compile(r"\b(warrant|right|unit|preferred|preference|note|debenture|bond|debt|subordinated|cumulative)s?\b")
_SHARES = r"(?P<kind>common|ordinary) (?:stock|shares?)(?: of beneficial interest)?"
_PLAIN = (
    re.compile(rf"(?:class (?P<before>[a-z]) )?{_SHARES}(?: class (?P<after>[a-z]))?"),
    re.compile(
        r"(?P<kind>american depositary) (?:shares?|receipts?)"
        r"(?: (?:each )?represent(?:ing|s) (?P<what>[a-z0-9 ]*\b(?:ordinary|common) shares?))?"
    ),
)
_PAR_VALUE = re.compile(r"(?: (?:no|\d+))* par value(?: per share)?(?: \d+)*$")


def description(listed_name: str, company_names: Iterable[str]) -> str | None:
    """What the exchange's name says after the company's: "class a common stock". None when it does not begin with one
    of the SEC's names of the company, so that nobody can tell where the one ends and the other begins."""
    rest = None
    for name in company_names:
        left = sec.after_name(name, listed_name)
        if left is not None and (rest is None or len(left) < len(rest)):
            rest = left
    return None if rest is None else _PAR_VALUE.sub("", " ".join(rest))


def plain_share(described: str) -> tuple[str, str | None, str | None] | None:
    """``(kind, class, what an ADS represents)`` of a description that says common stock, ordinary shares or American
    depositary shares and nothing else; None for any other, known or not."""
    for pattern in _PLAIN:
        if m := pattern.fullmatch(described):
            g = m.groupdict()
            if g.get("before") and g.get("after"):
                return None
            what = g.get("what")
            if what and _OTHER.search(what):
                return None
            return g["kind"], g.get("before") or g.get("after"), what and re.sub(r"\bshares\b", "share", what)
    return None


def is_other(listed_name: str) -> bool:
    """The name says that it is no share: a warrant, a right, a unit, a preferred, a note."""
    return bool(_OTHER.search(" ".join(sec.words(listed_name))))


# -- proposals -------------------------------------------------------------------------------


@dataclass(frozen=True)
class _Asset:
    id: str
    symbol: str | None  # the last one it had
    name: str
    first_day: date
    left: date | None  # the first file day without it, once it is gone
    company: str | None


@dataclass(frozen=True)
class Closes:
    """The last close before the change and the first one from it on, as traded, and the new shares for one old that
    the splits in between gave."""

    old_close: float
    old_close_on: date
    new_close: float
    new_close_on: date
    split: float


@dataclass(frozen=True)
class Proposal:
    """A row of ``join_proposals``, in its column order, up to when it was found."""

    old_id: str
    new_id: str
    company_id: str
    verdict: str
    reason: str | None
    old_symbol: str | None
    old_name: str
    new_symbol: str | None
    new_name: str
    left_on: date | None
    came_on: date
    old_close: float | None = None
    old_close_on: date | None = None
    new_close: float | None = None
    new_close_on: date | None = None
    split: float | None = None


_COLUMNS = ", ".join(Proposal.__dataclass_fields__)


def _assets(con: duckdb.DuckDBPyConnection) -> list[_Asset]:
    rows = con.execute("""
        SELECT l.entity_id, t.value, l.name, l.first_day, CASE WHEN l.gone THEN l.first_absent_day END, c.value
        FROM listing_state l LEFT JOIN (
            SELECT entity_id, value FROM entity_attrs WHERE attr = 'company' AND known_basis = 'observed'
            QUALIFY row_number() OVER (PARTITION BY entity_id ORDER BY valid_from DESC, src_seq DESC) = 1
        ) c USING (entity_id) LEFT JOIN (
            SELECT entity_id, value FROM entity_attrs
            WHERE attr = 'ticker' AND value IS NOT NULL AND src_seq IS NOT NULL
            QUALIFY row_number() OVER (PARTITION BY entity_id ORDER BY valid_from DESC, src_seq DESC) = 1
        ) t USING (entity_id)
        WHERE NOT l.etf ORDER BY l.entity_id
    """).fetchall()
    return [_Asset(*r) for r in rows]


def propose(con: duckdb.DuckDBPyConnection, item: Item, rows: list[sec.TickerRow], company_id) -> int:
    """Judge every pair anew with this list of tickers; returns how many verdicts are new or have changed. A pair that
    is none any more (the old one is listed again, say) is ``withdrawn``."""
    assets = _assets(con)
    names = defaultdict(list)
    for id, name in con.execute("""
        SELECT DISTINCT a.entity_id, a.value FROM entity_attrs a JOIN companies c ON c.company_id = a.entity_id
        WHERE a.attr = 'name' AND a.value IS NOT NULL ORDER BY ALL
    """).fetchall():
        names[id].append(name)
    listed_by_sec = {symbol: (company_id(r.cik), r.name) for r in rows if (symbol := sec.our_symbol(r.ticker))}
    last = {p.old_id + p.new_id: p for r in con.execute(f"SELECT {_COLUMNS} FROM ({LAST_PROPOSALS})").fetchall()
            if (p := Proposal(*r))}  # fmt: skip
    archived = {k: _closes_from(v) for k, v in (item.meta.get("closes") or {}).items()}

    came: dict[date, list[_Asset]] = defaultdict(list)
    left: dict[date, list[_Asset]] = defaultdict(list)
    for a in assets:
        came[a.first_day].append(a)
        if a.left:
            left[a.left].append(a)

    found: dict[str, Proposal] = {}
    for old in assets:
        if old.left is None:
            continue
        for new in _near(came, old.left, NEAR_DAYS):
            if new.id == old.id or new.first_day <= old.first_day:
                continue
            company = new.company or old.company
            if company is None:
                continue
            doubts = []
            if old.company is None or new.company is None or old.company != new.company:
                unproven = _unproven(old, new, names, listed_by_sec)
                if unproven is None or is_other(old.name) or is_other(new.name):
                    continue  # nothing connects them
                doubts.append(unproven)
            key = old.id + new.id
            closes = archived.get(key) or _known_closes(last.get(key))
            companies = {old.company, new.company} - {None}
            theirs = [n for c in sorted(companies) for n in names[c]]
            rivals = {
                a.id: a
                for a in (*_near(left, old.left, RIVAL_DAYS), *_near(came, old.left, RIVAL_DAYS))
                if a.id not in (old.id, new.id)
                and not is_other(a.name)
                and (a.company in companies or any(sec.same_name(n, a.name) for n in theirs))
            }
            doubts += _doubts(old, new, list(rivals.values()), theirs, closes)
            found[key] = Proposal(
                old.id, new.id, company, "unsure" if doubts else "proposed", "; ".join(doubts) or None, old.symbol,
                old.name, new.symbol, new.name, old.left, new.first_day, *(astuple(closes) if closes else ()),
            )  # fmt: skip
    for key, p in last.items():
        if key not in found and p.verdict != "withdrawn":
            again = any(a.id == p.old_id and a.left is None for a in assets)
            why = "the old one is listed again" if again else "nothing connects the two any more"
            found[key] = replace(p, verdict="withdrawn", reason=why)
    new_rows = [p for key, p in found.items() if last.get(key) != p]
    if new_rows:
        at = naive(item.fetched_at)
        places = ", ".join("?" * (len(Proposal.__dataclass_fields__) + 2))
        con.executemany(
            f"INSERT INTO join_proposals ({_COLUMNS}, found_at, src_seq) VALUES ({places})",
            [[*astuple(p), at, item.seq] for p in new_rows],
        )
    return len(new_rows)


def _near(by_day: Mapping[date, list[_Asset]], day: date, within: int) -> Iterable[_Asset]:
    for days in range(-within, within + 1):
        yield from by_day.get(day + timedelta(days=days), ())


def _unproven(
    old: _Asset, new: _Asset, names: Mapping[str, list[str]], listed_by_sec: Mapping[str, tuple[str, str]]
) -> str | None:
    """What connects two assets that the SEC's list did not both give to one company, and why that is no proof. None
    when nothing does: that they left and came in the same days says nothing."""
    if new.company:
        if not any(sec.same_name(n, old.name) for n in names.get(new.company, ())):
            return None
        if old.company:
            return "the SEC has them under two company numbers"
        return "only the name connects them: the SEC's list was never seen to give the old one a company"
    by, sec_name = listed_by_sec.get(new.symbol or "", (None, None))
    if by == old.company:
        return (
            f"the SEC's list gives {new.symbol} to the same company, but as {sec_name!r}: the exchange's name differs"
        )
    if any(sec.same_name(n, new.name) for n in names.get(old.company or "", ())):
        return f"only the name connects them: the SEC's list does not give {new.symbol} to the old one's company"
    return None


def _doubts(old: _Asset, new: _Asset, rivals: list[_Asset], names: list[str], closes: Closes | None) -> list[str]:
    """Every reason why the two may not be one security. ``names``: the SEC's of their companies."""
    doubts = []
    if new.first_day != old.left:
        doubts.append(f"the new one came on {new.first_day} and the old one left on {old.left}")
    shares = []
    for a in (old, new):
        described = description(a.name, names)
        if described is None:
            doubts.append(f"none of the SEC's names of the company begins the exchange's name {a.name!r}")
        elif (share := plain_share(described)) is None:
            doubts.append(f"not plainly common stock, ordinary shares or ADSs: {described or a.name!r}")
        else:
            shares.append((described, share))
    if len(shares) == 2 and shares[0][1] != shares[1][1]:
        doubts.append(f"the exchange describes them differently: {shares[0][0]!r} and {shares[1][0]!r}")
    if rivals:
        symbols = ", ".join(sorted(a.symbol or a.name for a in rivals))
        doubts.append(f"another share of the company came or left within {RIVAL_DAYS} days: {symbols}")
    if closes is None:
        # For other pairs nobody looks (``closes``).
        if new.first_day == old.left and old.company == new.company:
            doubts.append(f"no closes within {PRICE_DAYS} days on both sides of the change to compare")
        return doubts
    ratio = closes.new_close * closes.split / closes.old_close
    if not 1 / PRICE_RATIO <= ratio <= PRICE_RATIO:
        doubts.append(
            f"the price went from {closes.old_close:g} to {closes.new_close:g} over the change"
            + (f", with a split of {closes.split:g}:1" if closes.split != 1 else "")
        )  # fmt: skip
    return doubts


# -- closes ----------------------------------------------------------------------------------


def _known_closes(p: Proposal | None) -> Closes | None:
    return Closes(p.old_close, p.old_close_on, p.new_close, p.new_close_on, p.split) if p and p.old_close else None


def _closes_from(v: list) -> Closes:
    return Closes(v[0], date.fromisoformat(v[1]), v[2], date.fromisoformat(v[3]), v[4])


def closes(catalog: Catalog, market: MarketStore, today: date) -> dict[str, list]:
    """The closes around each change that needs them, as JSON for the archive: of the pairs of one company where the new
    one came on the day the old one left, that have none yet. The key is the two ids in a row."""
    cur = catalog.cursor()
    assets = _assets(cur)
    have = {r[0] for r in cur.execute("SELECT old_id || new_id FROM join_proposals WHERE old_close > 0").fetchall()}
    came = defaultdict(list)
    for a in assets:
        if a.company:
            came[a.first_day, a.company].append(a)
    pairs = [
        (old.id, new.id, new.first_day)
        for old in assets
        if old.left and old.company
        for new in came[old.left, old.company]
        if new.id != old.id and old.id + new.id not in have
    ]
    current = market.current()
    if not pairs or current is None:
        return {}
    with duckdb.connect(":memory:") as con:
        quoted = str(current.path).replace("'", "''")
        con.execute(f"ATTACH '{quoted}' AS {ATTACHED} (READ_ONLY)")
        con.execute(
            "CREATE TEMP TABLE pairs AS SELECT unnest($1::VARCHAR[]) AS old_id, unnest($2::VARCHAR[]) AS new_id, "
            "unnest($3::DATE[]) AS since",
            [list(column) for column in zip(*pairs, strict=True)],
        )
        mine = "entity_id IN (SELECT old_id FROM pairs UNION SELECT new_id FROM pairs)"
        con.execute(
            f"CREATE TEMP TABLE b AS SELECT entity_id, date, close FROM ({known_bars_sql(current.seq, today)}) "
            f"WHERE {mine} AND close > 0"
        )
        rows = con.execute(
            f"""
            SELECT p.old_id || p.new_id, o.close, o.date, n.close, n.date, coalesce((
                SELECT product(ratio) FROM (
                    SELECT DISTINCT ex_date, ratio FROM ({known_actions_sql(current.seq, today)}) a
                    WHERE a.kind = 'split' AND a.entity_id IN (p.old_id, p.new_id)
                        AND a.ex_date > o.date AND a.ex_date <= n.date)
            ), 1)
            FROM pairs p
            JOIN (SELECT p.old_id, p.new_id, max(b.date) AS o_day FROM pairs p JOIN b ON b.entity_id = p.old_id
                AND b.date < p.since AND b.date >= p.since - {PRICE_DAYS} GROUP BY ALL) od USING (old_id, new_id)
            JOIN (SELECT p.old_id, p.new_id, min(b.date) AS n_day FROM pairs p JOIN b ON b.entity_id = p.new_id
                AND b.date >= p.since AND b.date <= p.since + {PRICE_DAYS} GROUP BY ALL) nd USING (old_id, new_id)
            JOIN b o ON o.entity_id = p.old_id AND o.date = o_day
            JOIN b n ON n.entity_id = p.new_id AND n.date = n_day
            ORDER BY 1
            """
        ).fetchall()
    return {key: [oc, od.isoformat(), nc, nd.isoformat(), float(split)] for key, oc, od, nc, nd, split in rows}
