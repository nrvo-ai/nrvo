"""Companies: what the SEC's EDGAR says about who files. Four kinds of answers: the list of tickers, a company's
submissions (names, industry code, filings), the older pages of its filings, and the headers of its annual reports.

The submissions tell today's industry code only. A filing's header keeps the code and the name of its day, and when the
filing was accepted, so the headers are the history. A header opens the text of the whole filing, which can be many
megabytes: only its first ``HEADER_BYTES`` are asked for, and the archive says so.
"""

import json
import re
from collections.abc import Callable, Sequence
from dataclasses import dataclass
from datetime import UTC, date, datetime
from functools import wraps
from typing import Any
from zoneinfo import ZoneInfo

from ..store.archive import Archive, Item, Member
from . import BadAnswer, item_name
from .fetch import Answer

SOURCE = "sec"
TICKERS, SUBMISSIONS, PAGES, HEADERS = "tickers", "submissions", "pages", "headers"  # the archive's kinds
PACK = 50  # answers per archive item
HEADER_BYTES = 32768
MIN_TICKERS = 5000  # about half of what the list has in 2026

TICKERS_URL = "https://www.sec.gov/files/company_tickers_exchange.json"

# Reports for a year, which every company files and whose headers have its code. Amendments (/A) add nothing to them.
ANNUAL_FORMS = frozenset({"10-K", "10-K405", "10-KSB", "10-KSB40", "10-KT", "20-F", "40-F"})

_NEW_YORK = ZoneInfo("America/New_York")
_CIK = re.compile(r"[0-9]{10}")
_ACCESSION = re.compile(r"[0-9]{10}-[0-9]{2}-[0-9]{6}")
_PAGE = re.compile(r"CIK([0-9]{10})-submissions-[0-9]{3,}\.json")
_TICKER = re.compile(r"([A-Z]+)(?:-(?:(P)([A-Z]*)|([A-Z])))?")


@dataclass(frozen=True)
class TickerRow:
    """``ticker`` is the SEC's spelling (``our_symbol`` gives ours)."""

    cik: str
    name: str
    ticker: str
    exchange: str | None


@dataclass(frozen=True)
class FormerName:
    """The days are New York's. Spans can overlap, and a name can differ from the current one only in case."""

    name: str
    since: date
    until: date


@dataclass(frozen=True)
class AnnualFiling:
    accession: str
    form: str
    filed_on: date


@dataclass(frozen=True)
class Page:
    """An older page of a company's filings; another ``count`` or ``filed_to`` means that it has changed."""

    name: str
    count: int
    filed_from: date
    filed_to: date


@dataclass(frozen=True)
class Submissions:
    """``filings`` are the annual ones among the recent, oldest first. ``first_filed`` is of any form, on any page."""

    cik: str
    name: str
    sic: str | None
    tickers: list[str]
    former_names: list[FormerName]
    filings: list[AnnualFiling]
    pages: list[Page]
    first_filed: date | None


@dataclass(frozen=True)
class Header:
    """The company as its filing had it. ``known_at`` (UTC) is when the SEC accepted the filing."""

    name: str
    sic: str | None
    known_at: datetime


# -- URLs ------------------------------------------------------------------------------------


def submissions_url(cik: str) -> str:
    return f"https://data.sec.gov/submissions/CIK{_known(_CIK, cik)}.json"


def page_url(name: str) -> str:
    return f"https://data.sec.gov/submissions/{_known(_PAGE, name)}"


def filing_url(cik: str, accession: str) -> str:
    """The filing's whole text: ask for its first ``HEADER_BYTES`` only."""
    return f"https://www.sec.gov/Archives/edgar/data/{int(_known(_CIK, cik))}/{_known(_ACCESSION, accession)}.txt"


def _known(form: re.Pattern[str], text: str) -> str:
    if not form.fullmatch(text):
        raise ValueError(f"{text!r} is not of the form {form.pattern}")
    return text


# -- the archive -----------------------------------------------------------------------------


def archive_tickers(archive: Archive, answer: Answer, meta: dict | None = None) -> Item:
    at = answer.fetched_at
    day, name = at.astimezone(UTC).date(), item_name(at, "tickers.json")
    return archive.put(SOURCE, day, name, answer.body, kind=TICKERS, url=answer.url, fetched_at=at, meta=meta)


def archive_submissions(archive: Archive, answers: Sequence[tuple[str, str, Answer]], meta: dict | None = None) -> Item:
    """``(cik, the company's entity id, answer)``, up to ``PACK`` of them. The other packs only have another key."""
    return _archive(archive, SUBMISSIONS, answers, meta)


def archive_pages(archive: Archive, answers: Sequence[tuple[str, str, Answer]], meta: dict | None = None) -> Item:
    """``(page name, the company's entity id, answer)``."""
    return _archive(archive, PAGES, answers, meta)


def archive_headers(archive: Archive, answers: Sequence[tuple[str, str, Answer]], meta: dict | None = None) -> Item:
    """``(accession, the company's entity id, answer)``, each answer the first ``HEADER_BYTES`` of a filing."""
    return _archive(archive, HEADERS, answers, {**(meta or {}), "firstBytes": HEADER_BYTES})


def _archive(archive: Archive, kind: str, answers: Sequence[tuple[str, str, Answer]], meta: dict | None) -> Item:
    if not 1 <= len(answers) <= PACK:
        raise ValueError(f"a pack holds 1 to {PACK} answers, not {len(answers)}")
    at = max(a.fetched_at for _, _, a in answers)
    # The id is in the name because several companies can file one report together.
    members = [Member(f"{id}-{key}", a.body, a.url, a.fetched_at, key, id) for key, id, a in answers]
    day, name = at.astimezone(UTC).date(), item_name(at, f"{kind}.zip")
    return archive.put_pack(SOURCE, day, name, members, kind=kind, fetched_at=at, meta=meta)


# -- parsing ---------------------------------------------------------------------------------


def _strict[**P, T](parse: Callable[P, T]) -> Callable[P, T]:
    """Whatever a parser trips over in an answer makes it a ``BadAnswer``."""

    @wraps(parse)
    def checked(*args: P.args, **kwargs: P.kwargs) -> T:
        try:
            return parse(*args, **kwargs)
        except (ValueError, KeyError, IndexError, TypeError, AttributeError, OverflowError, RecursionError) as e:
            raise BadAnswer(f"unexpected answer: {type(e).__name__}: {e}") from e

    return checked


@_strict
def parse_tickers(body: bytes) -> list[TickerRow]:
    """Every ticker of the list once. Left out are rows without a ticker, and a ticker that two companies have: the list
    does not say whose it is."""
    told = json.loads(body)
    fields = told["fields"]
    at = [fields.index(name) for name in ("cik", "name", "ticker", "exchange")]
    rows: dict[str, TickerRow] = {}
    disputed: set[str] = set()
    for row in told["data"]:
        if len(row) != len(fields):
            raise BadAnswer(f"a row of {len(row)} values for {len(fields)} fields")
        cik, name, ticker, exchange = (row[i] for i in at)
        if ticker is None or ticker == "":
            continue
        if type(cik) is not int or not 0 < cik < 10**10:
            raise BadAnswer(f"cik {cik!r}")
        new = TickerRow(f"{cik:010d}", _text(name), _text(ticker), _text(exchange) if exchange else None)
        if rows.setdefault(new.ticker, new).cik != new.cik:
            disputed.add(new.ticker)
    if len(rows) < MIN_TICKERS:
        raise BadAnswer(f"the list has {len(rows)} tickers: implausibly short")
    return [row for ticker, row in rows.items() if ticker not in disputed]


def our_symbol(ticker: str) -> str | None:
    """The listings files' spelling of one of the SEC's tickers: ``BRK-B`` is ``BRK.B``, the preferred ``ABR-PD`` is
    ``ABR$D``. None when it is not certain: a suffix with U, W or R can be a unit, a warrant or a right."""
    match = _TICKER.fullmatch(ticker)
    if not match:
        return None
    root, preferred, series, letter = match.groups()
    if preferred:
        return f"{root}${series}"
    if letter is None:
        return root
    return None if letter in "UWR" else f"{root}.{letter}"


@_strict
def parse_submissions(body: bytes, cik: str) -> Submissions:
    """The answer to ``submissions_url(cik)``, which must be about that company."""
    told = json.loads(body)
    if told["cik"] != cik:
        raise BadAnswer(f"the answer is about cik {told['cik']!r}, not {cik}")
    sic = told["sic"] or None
    if sic is not None and not re.fullmatch("[0-9]{4}", sic):
        raise BadAnswer(f"sic {sic!r}")
    days, filings = _filings(told["filings"]["recent"])
    pages = [_page(p, cik) for p in told["filings"]["files"]]
    return Submissions(
        cik=cik,
        name=_text(told["name"]),
        sic=None if sic == "0000" else sic,
        tickers=[_text(t) for t in _list(told["tickers"])],
        former_names=[FormerName(_text(n["name"]), _day(n["from"]), _day(n["to"])) for n in told["formerNames"]],
        filings=filings,
        pages=pages,
        first_filed=min([*days, *(p.filed_from for p in pages)], default=None),
    )


@_strict
def parse_page(body: bytes) -> list[AnnualFiling]:
    """The annual filings of an older page, oldest first."""
    return _filings(json.loads(body))[1]


def _filings(columns: dict[str, list]) -> tuple[list[date], list[AnnualFiling]]:
    """The filing days of all rows, and the annual filings."""
    if len({len(_list(c)) for c in columns.values()}) > 1:
        raise BadAnswer("the columns are not equally long")
    days = [date.fromisoformat(d) for d in columns["filingDate"]]
    rows = zip(columns["accessionNumber"], columns["form"], days, strict=True)
    annual = [AnnualFiling(_known(_ACCESSION, a), form, day) for a, form, day in rows if form in ANNUAL_FORMS]
    return days, sorted(annual, key=lambda f: (f.filed_on, f.accession))


def _page(page: dict[str, Any], cik: str) -> Page:
    match = _PAGE.fullmatch(page["name"])
    if not match or match[1] != cik:
        raise BadAnswer(f"a page named {page['name']!r}")
    if type(page["filingCount"]) is not int:
        raise BadAnswer(f"a page of {page['filingCount']!r} filings")
    return Page(
        page["name"],
        page["filingCount"],
        date.fromisoformat(page["filingFrom"]),
        date.fromisoformat(page["filingTo"]),
    )


def _list(value: Any) -> list:
    if not isinstance(value, list):
        raise BadAnswer(f"{type(value).__name__} where a list should be")
    return value


def _text(value: Any) -> str:
    """Text that says something and can be stored (JSON can carry half characters, which nothing else takes)."""
    if not isinstance(value, str) or not value.strip():
        raise BadAnswer(f"{value!r} where text should be")
    value.encode()
    return value.strip()


def _day(time: str) -> date:
    at = datetime.fromisoformat(time)
    if at.tzinfo is None:
        raise BadAnswer(f"a time without a zone: {time!r}")
    return at.astimezone(_NEW_YORK).date()


_END = re.compile(r"</(?:SEC|IMS)-HEADER>")
_COMPANY = re.compile(r"^[ \t]*COMPANY DATA:[ \t]*$", re.M)
# What can follow the data of a company. A name that a company had before comes after one of these.
_NEXT = re.compile(
    r"^[ \t]*(?:FILING VALUES|BUSINESS ADDRESS|MAIL ADDRESS|FORMER COMPANY|COMPANY DATA|OWNER DATA|FILER|FILED BY|"
    r"SUBJECT COMPANY|REPORTING-OWNER|ISSUER):[ \t]*$",
    re.M,
)


@_strict
def parse_header(body: bytes, cik: str, accession: str) -> Header:
    """What the start of a filing's text says about the company with this ``cik``, one of perhaps several in it.

    Filings of the 1990s tell only their day: then it counts as known at the end of that day in New York.
    """
    text = body.decode("latin-1").replace("\r\n", "\n")
    if not re.search("<(?:SEC|IMS)-HEADER>", text):
        raise BadAnswer("no header")
    end = _END.search(text)
    if end:
        text = text[: end.start()]
    starts = [m.end() for m in _COMPANY.finditer(text)]
    opening = text[: starts[0]] if starts else text
    if (number := _value(opening, "ACCESSION NUMBER")) != accession:
        raise BadAnswer(f"the header is of filing {number!r}, not {accession}")
    for start in starts:
        after = _NEXT.search(text, start)
        block = text[start : after.start() if after else len(text)]
        if not after and not end:
            break
        if (_value(block, "CENTRAL INDEX KEY") or "").zfill(10) == cik:
            code = re.search(r"\[([0-9]{4})\]$", _value(block, "STANDARD INDUSTRIAL CLASSIFICATION") or "")
            return Header(
                name=_text(_value(block, "COMPANY CONFORMED NAME")),
                sic=code[1] if code and code[1] != "0000" else None,
                known_at=_public(opening),
            )
    raise BadAnswer(
        f"no company {cik} in the header" if end else f"the header is cut short before all of company {cik}"
    )


def _value(text: str, label: str) -> str | None:
    match = re.search(rf"^[ \t]*{label}:(.*)$", text, re.M)
    return " ".join(match[1].split()) if match else None


def _public(opening: str) -> datetime:
    """When the filing was public: at its acceptance, but not before EDGAR opens on its filing date.

    What is sent after 17:30 gets the next business day as its filing date, "6:00 a.m. ET", and is not disseminated
    before (sec.gov, "Determine the status of my filing"). The few forms for which that is not so are none of ours.
    """
    filed = _value(opening, "FILED AS OF DATE") or ""
    match = re.search(r"^<ACCEPTANCE-DATETIME>(.*)$", opening, re.M)
    times = [f"{filed}060000", match[1].strip()] if match else [f"{filed}235959"]
    if bad := [t for t in times if not re.fullmatch("[0-9]{14}", t)]:
        raise BadAnswer(f"accepted or filed at {bad[0][:40]!r}")
    # fold: of an hour that the end of summer time repeats, the later one.
    return max(datetime.strptime(t, "%Y%m%d%H%M%S").replace(tzinfo=_NEW_YORK, fold=1).astimezone(UTC) for t in times)


# -- names -----------------------------------------------------------------------------------

# Words that say what kind of company it is, not which.
_FORMS = frozenset(
    """inc incorporated corp corporation co company companies ltd limited plc llc lp sa nv ag se ab holding holdings
    group trust fund the and of""".split()  # noqa: SIM905
)
# The SEC tells companies of one name apart by a state or a word at the end: "3M CO /DE/", "DOE CORP /NEW/".
_MARK = re.compile(r"[/\\][A-Z]{2,3}[/\\]?\s*$")


def same_name(sec_name: str, listed_name: str) -> bool:
    """Whether a listing's name can be that of the SEC's company: it begins with the whole of it, legal form aside and
    however it is spaced, or has more than half of its telling words."""
    telling = set(words(_MARK.sub("", sec_name))) - _FORMS
    if not telling:
        return False
    return after_name(sec_name, listed_name) is not None or 2 * len(telling & set(words(listed_name))) > len(telling)


def after_name(sec_name: str, listed_name: str) -> list[str] | None:
    """The words of a listing's name after the company's, whose legal forms can differ; None when it does not begin with
    the SEC's name."""
    ours, listed = words(_MARK.sub("", sec_name)), words(listed_name)
    while ours and ours[-1] in _FORMS:
        ours.pop()
    name = "".join(ours)
    # Only whole words of the listing: "Ally" does not begin "Allyance".
    for n in range(1, len(listed) + 1) if name else ():
        if "".join(listed[:n]) == name:
            while n < len(listed) and listed[n] in _FORMS:
                n += 1
            return listed[n:]
    return None


def words(name: str) -> list[str]:
    return re.findall("[a-z0-9]+", name.casefold())
