"""What the SEC's answers say about companies, as facts in the catalog.

Four kinds of item (``sec.py``): the list of tickers (whose company each listed asset is, and the proposals of
``proposals.py``), a company's
submissions (former names, its annual reports), the older pages of those, and the headers of the reports (its name and
industry code on the day it filed). As every load, each decides only from the item and what earlier items gave.

A fact is ``published`` only where the SEC says when it was: a header by its acceptance. Today's values are
``observed``, and former names and all that was true before we first asked are ``backfilled``.
"""

import re
from collections import defaultdict
from collections.abc import Sequence
from dataclasses import dataclass
from datetime import date, timedelta
from typing import Any

import duckdb

from ..store.archive import Item
from ..store.catalog import AttrFact, insert_attrs, visible_attrs_sql
from . import BadAnswer, sec, storable
from .outcome import Outcome, Rejected, add_entities, naive, pack_outcome, stable_id, utc_day
from .proposals import propose


def company_id(cik: str) -> str:
    return stable_id("company", sec.SOURCE, cik)


@dataclass(frozen=True)
class Pack:
    """The answers of one item: ``(entity id of the company, what the answer is about, the parsed answer)``."""

    size: int
    parsed: list[tuple[str, str, Any]]
    rejected: list[Rejected]


_FILER = re.compile(r"/edgar/data/(\d+)/")


def parse(kind: str, about: str, url: str | None, body: bytes) -> Any:
    """One answer of a pack: ``about`` is the company's number, the page's name or the report's accession number."""
    if kind == sec.SUBMISSIONS:
        return sec.parse_submissions(body, about)
    if kind == sec.PAGES:
        return sec.parse_page(body)
    filer = _FILER.search(url or "")  # a report can be of several companies: whose header we asked for is in the URL
    if kind != sec.HEADERS or not filer:
        raise BadAnswer(f"the pack does not say how to read {about}")
    return sec.parse_header(body, f"{int(filer[1]):010d}", about)


def read_tickers(bodies: list[tuple[bytes, dict]], item: Item) -> list[sec.TickerRow]:
    return sec.parse_tickers(bodies[0][0])


def read_pack(bodies: list[tuple[bytes, dict]], item: Item) -> Pack:
    """Any of the packs. A bad answer is rejected and the others go on."""
    parsed, rejected = [], []
    for body, member in bodies:
        about, id = member.get("symbol"), member.get("entityId")
        try:
            if not about or not id:
                raise BadAnswer("the pack does not say what this answer is about")
            parsed.append((id, about, parse(item.kind, about, member.get("url"), body)))
        except MemoryError:
            raise
        except Exception as e:
            why = e if isinstance(e, BadAnswer) else f"unreadable: {type(e).__name__}: {e}"
            rejected.append(Rejected(about, id, storable(why)))
    return Pack(len(bodies), parsed, rejected)


# -- the list of tickers ---------------------------------------------------------------------


def tickers_to_catalog(con: duckdb.DuckDBPyConnection, item: Item, rows: list[sec.TickerRow]) -> Outcome:
    """Link the listed assets to their companies, then look for assets that another one may continue.

    The SEC's list can go on naming the former holder of a symbol for days. So an asset is linked only when the name in
    the exchange's file agrees with the SEC's; until then it has no company, or keeps the one it had.
    """
    day = utc_day(item.fetched_at)
    listed = con.execute("""
        SELECT entity_id, symbol, name FROM listing_state
        WHERE symbol <> '' AND NOT gone AND last_day = (SELECT max(last_day) FROM listing_state)
    """).fetchall()
    by_symbol = {symbol: r for r in rows if (symbol := sec.our_symbol(r.ticker))}
    links = {
        id: by_symbol[symbol]
        for id, symbol, name in listed
        if symbol in by_symbol and sec.same_name(by_symbol[symbol].name, name)
    }
    companies = {company_id(r.cik): r for r in links.values()}
    add_entities(con, "company", sorted(companies), item)
    seen = _visible(con, [*links, *companies], day)
    facts = []

    def observe(id: str, attr: str, value: str) -> None:
        if seen.get((id, attr)) != value:
            facts.append(AttrFact(id, attr, value, day, None, item.fetched_at, "observed", item.seq))

    for id, r in sorted(links.items()):
        observe(id, "company", company_id(r.cik))
    for id, r in sorted(companies.items()):
        observe(id, "cik", r.cik)
        observe(id, "name", r.name)
    _insert(con, facts, item)

    tickers = defaultdict(list)
    for r in rows:
        tickers[r.cik].append(r.ticker)
    known = con.execute("SELECT cik FROM companies").fetchall()
    names = {r.cik: r.name for r in rows}
    ciks = sorted({r.cik for r in companies.values()} | {c for (c,) in known if c in names})
    if ciks:
        # A company whose name or tickers changed is asked about again at once: ``stale``.
        con.execute(
            """
            INSERT INTO companies (company_id, cik, listed_name, listed_tickers)
            SELECT unnest(?::VARCHAR[]), unnest(?::VARCHAR[]), unnest(?::VARCHAR[]), unnest(?::VARCHAR[])
            ON CONFLICT (company_id) DO UPDATE SET
                stale = stale OR (listed_name, listed_tickers)
                    IS DISTINCT FROM (excluded.listed_name, excluded.listed_tickers),
                listed_name = excluded.listed_name, listed_tickers = excluded.listed_tickers
            """,
            [
                [company_id(c) for c in ciks],
                ciks,
                [names[c] for c in ciks],
                [",".join(sorted(tickers[c])) for c in ciks],
            ],
        )
    back = _link_back(con, item, list(companies))
    return Outcome("loaded", rows=len(facts) + back + propose(con, item, rows, company_id))


def _visible(con: duckdb.DuckDBPyConnection, ids: Sequence[str], day: date) -> dict[tuple[str, str], str]:
    rows = con.execute(
        f"SELECT entity_id, attr, value FROM ({visible_attrs_sql(day)}) "
        "WHERE entity_id IN (SELECT unnest(?::VARCHAR[]))",
        [list(ids)],
    ).fetchall()
    return {(id, attr): value for id, attr, value in rows}


def _insert(con: duckdb.DuckDBPyConnection, facts: list[AttrFact], item: Item) -> None:
    if facts:
        insert_attrs(con, facts, naive(item.fetched_at))


def _link_back(con: duckdb.DuckDBPyConnection, item: Item, companies: Sequence[str]) -> int:
    """The link of an asset to its first known company also holds before we saw it: from the company's first filing on,
    backfilled. A company that took the place of another one begins to file then, so it does not reach too far back."""
    rows = con.execute(
        """
        SELECT a.entity_id, a.value, c.first_filed FROM (
            SELECT entity_id, value, valid_from FROM entity_attrs WHERE attr = 'company'
            QUALIFY row_number() OVER (PARTITION BY entity_id ORDER BY valid_from, src_seq) = 1
        ) a JOIN companies c ON c.company_id = a.value
        WHERE c.first_filed < a.valid_from AND a.value IN (SELECT unnest(?::VARCHAR[]))
            AND NOT EXISTS (SELECT 1 FROM entity_attrs b
                WHERE b.entity_id = a.entity_id AND b.attr = 'company' AND b.known_basis = 'backfilled')
        ORDER BY a.entity_id
        """,
        [list(companies)],
    ).fetchall()
    _insert(con, [AttrFact(id, "company", c, first, src_seq=item.seq) for id, c, first in rows], item)
    return len(rows)


# -- submissions, their older pages, headers -------------------------------------------------


def submissions_to_catalog(con: duckdb.DuckDBPyConnection, item: Item, pack: Pack) -> Outcome:
    day = utc_day(item.fetched_at)
    ids = [id for id, _, _ in pack.parsed]
    add_entities(con, "company", ids, item)
    seen, had = _visible(con, ids, day), _backfilled(con, ids)
    facts = []
    for id, _, s in pack.parsed:
        for fact in [
            AttrFact(id, "name", name, since, until, src_seq=item.seq) for name, since, until in name_history(s)
        ] + ([AttrFact(id, "cik", s.cik, s.first_filed, src_seq=item.seq)] if s.first_filed else []):
            if (id, fact.attr, fact.value, fact.valid_from, fact.valid_to) not in had:
                facts.append(fact)
        if s.sic and seen.get((id, "sic")) != s.sic:
            facts.append(AttrFact(id, "sic", s.sic, day, None, item.fetched_at, "observed", item.seq))
        con.execute(
            """
            INSERT INTO companies (company_id, cik, first_filed, submissions_on, tried_on) VALUES ($1, $2, $3, $4, $4)
            ON CONFLICT (company_id) DO UPDATE SET first_filed = least(first_filed, excluded.first_filed),
                submissions_on = excluded.submissions_on, tried_on = excluded.tried_on, error = NULL, stale = false
            """,
            [id, s.cik, s.first_filed, day],
        )
        _add_filings(con, id, s.filings)
        for p in s.pages:
            con.execute(
                """
                INSERT INTO company_pages (name, company_id, filing_count, filing_to) VALUES (?, ?, ?, ?)
                ON CONFLICT (name) DO UPDATE SET
                    state = CASE WHEN (filing_count, filing_to) = (excluded.filing_count, excluded.filing_to)
                        THEN state END,
                    filing_count = excluded.filing_count, filing_to = excluded.filing_to
                """,
                [p.name, id, p.count, p.filed_to],
            )
    _insert(con, facts, item)
    back = _link_back(con, item, ids)
    for r in pack.rejected:
        con.execute("UPDATE companies SET tried_on = ?, error = ? WHERE company_id = ?", [day, r.reason, r.entity_id])
    return pack_outcome(pack.size, pack.rejected, len(facts) + back)


def name_history(s: sec.Submissions) -> list[tuple[str, date, date | None]]:
    """``(name, first day, the day after its last or None)`` of a company's names.

    The SEC gives the first and the last filing day of each former name. Between two of them the older one is taken to
    hold until the next begins, and the last until the day after its last filing. A spelling that a few filings used
    while another name went on holds for just those days.
    """
    former = sorted(s.former_names, key=lambda f: (f.since, f.until))

    def inside(f) -> bool:
        return any(o != f and o.since <= f.since and f.until <= o.until for o in former)

    main = [f for f in former if not inside(f)]
    current = max((f.until for f in former), default=None)
    current = current + timedelta(days=1) if current else s.first_filed
    names = []
    for f in former:
        following = [o.since for o in main if o.since > f.since] if f in main else []
        until = min(following, default=current if f in main else f.until + timedelta(days=1))
        names.append((f.name, f.since, until))
    return [*names, (s.name, current, None)] if current else names


def _backfilled(con: duckdb.DuckDBPyConnection, ids: Sequence[str]) -> set[tuple]:
    return set(
        con.execute(
            "SELECT entity_id, attr, value, valid_from, valid_to FROM entity_attrs "
            "WHERE known_basis = 'backfilled' AND entity_id IN (SELECT unnest(?::VARCHAR[]))",
            [list(ids)],
        ).fetchall()
    )


def _add_filings(con: duckdb.DuckDBPyConnection, id: str, filings: Sequence[sec.AnnualFiling]) -> None:
    if filings:
        con.execute(
            "INSERT INTO company_filings (accession, company_id, form, filed_on) "
            "SELECT unnest(?::VARCHAR[]), ?, unnest(?::VARCHAR[]), unnest(?::DATE[]) ON CONFLICT DO NOTHING",
            [[f.accession for f in filings], id, [f.form for f in filings], [f.filed_on for f in filings]],
        )


def pages_to_catalog(con: duckdb.DuckDBPyConnection, item: Item, pack: Pack) -> Outcome:
    for id, _, filings in pack.parsed:
        _add_filings(con, id, filings)
    _note(con, "company_pages", "name", item, pack)
    return pack_outcome(pack.size, pack.rejected, 0)


def headers_to_catalog(con: duckdb.DuckDBPyConnection, item: Item, pack: Pack) -> Outcome:
    """The name and the code as each report gives them, also when they repeat the last one's: headers come in any
    order, so which of them changed something is not known here."""
    facts = [
        AttrFact(id, attr, value, utc_day(h.known_at), None, h.known_at, "published", item.seq)
        for id, _, h in pack.parsed
        for attr, value in (("name", h.name), ("sic", h.sic))
        if value
    ]
    _insert(con, facts, item)
    _note(con, "company_filings", "accession", item, pack)
    return pack_outcome(pack.size, pack.rejected, len(facts))


def _note(con: duckdb.DuckDBPyConnection, table: str, key: str, item: Item, pack: Pack) -> None:
    day = utc_day(item.fetched_at)
    done = [(about, id, "loaded", None) for id, about, _ in pack.parsed]
    done += [(r.symbol, r.entity_id, "failed", r.reason) for r in pack.rejected]
    for about, id, state, error in done:
        con.execute(
            f"UPDATE {table} SET state = ?, error = ?, tried_on = ? WHERE {key} = ? AND company_id = ?",
            [state, error, day, about, id],
        )


# -- what to ask for next --------------------------------------------------------------------

AGAIN_DAYS = 28  # a company's submissions are read again after this, and what could not be read is tried again


@dataclass(frozen=True)
class Wanted:
    """One answer to ask for: the kind of item it goes into, whose it is, what it is about, and where it is."""

    kind: str
    company_id: str
    about: str
    url: str
    failed: bool = False  # the last answer was not usable


def wanted(con: duckdb.DuckDBPyConnection, kind: str, companies: Sequence[str] | None, today: date) -> list[Wanted]:
    """What is missing of one kind (``submissions``, ``pages`` or ``headers``), the newest first and what
    could not be read before last; ``companies`` None: of every company whose submissions were read before."""
    mine = "submissions_on IS NOT NULL" if companies is None else "company_id IN (SELECT unnest($ids::VARCHAR[]))"
    params: dict[str, Any] = {"today": today} | ({} if companies is None else {"ids": list(companies)})
    retry = f"(error IS NULL OR tried_on + {AGAIN_DAYS} <= $today)"
    if kind == "submissions":
        rows = con.execute(
            f"SELECT company_id, cik, error IS NOT NULL FROM companies WHERE {mine} AND {retry} AND "
            f"(submissions_on IS NULL OR stale OR submissions_on + {AGAIN_DAYS} <= $today) "
            "ORDER BY error IS NOT NULL, submissions_on NULLS FIRST, company_id",
            params,
        ).fetchall()
        return [Wanted(kind, id, cik, sec.submissions_url(cik), failed) for id, cik, failed in rows]
    todo = f"(state IS NULL OR (state = 'failed' AND tried_on + {AGAIN_DAYS} <= $today))"
    of_mine = f"company_id IN (SELECT company_id FROM companies WHERE {mine})"
    if kind == "pages":
        rows = con.execute(
            f"SELECT company_id, name, state IS NOT NULL FROM company_pages WHERE {todo} AND {of_mine} "
            "ORDER BY state IS NOT NULL, filing_to DESC, name",
            params,
        ).fetchall()
        return [Wanted(kind, id, name, sec.page_url(name), failed) for id, name, failed in rows]
    todo = todo.replace("state", "f.state").replace("tried_on", "f.tried_on")
    rows = con.execute(
        "SELECT f.company_id, f.accession, c.cik, f.state IS NOT NULL FROM company_filings f "
        f"JOIN companies c USING (company_id) WHERE {todo} AND f.{of_mine} "
        "ORDER BY f.state IS NOT NULL, f.filed_on DESC, f.accession, f.company_id",
        params,
    ).fetchall()
    return [Wanted(kind, id, a, sec.filing_url(cik, a), failed) for id, a, cik, failed in rows]


def companies_of(con: duckdb.DuckDBPyConnection, assets: Sequence[str], day: date) -> list[str]:
    rows = con.execute(
        f"SELECT DISTINCT value FROM ({visible_attrs_sql(day)}) WHERE attr = 'company' "
        "AND entity_id IN (SELECT unnest(?::VARCHAR[])) ORDER BY value",
        [list(assets)],
    ).fetchall()
    return [c for (c,) in rows]
