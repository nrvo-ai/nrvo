"""Synthetic archive items, put with the adapters' own helpers."""

import json
from datetime import UTC, date, datetime, time, timedelta
from zoneinfo import ZoneInfo

import duckdb
from test_gscpi import workbook

from analysis.ingest import gscpi, load, nasdaq, yahoo
from analysis.ingest.fetch import Answer
from analysis.ingest.load import Loader, adoptions, handovers
from analysis.store import decisions
from analysis.store.archive import Archive
from analysis.store.catalog import Catalog
from analysis.store.market import MarketStore

NEW_YORK = ZoneInfo("America/New_York")
NASDAQ_ROWS = [("AAPL", "Apple Inc. - Common Stock"), ("QQQ", "Invesco QQQ Trust", True)]
# Enough lines that a test can drop one or two without the file counting as cut short.
FILLER = [(f"F{c}", f"Filler {c} Corp") for c in "ABCDEF"]


def D(day):
    return date.fromisoformat(day)


def noon(day):
    return datetime.combine(D(day), time(12), UTC)


def listing_files(day, other, nasdaq_rows=NASDAQ_ROWS, at="21:30"):
    """Both files of ``day``, made ``at`` New York time, and that time."""
    made = datetime.combine(D(day), time.fromisoformat(at), NEW_YORK)
    trailer = f"File Creation Time: {made:%m%d%Y%H:%M}"
    rows = [r if len(r) == 3 else (*r, False) for r in [*nasdaq_rows, *FILLER, *other]]
    n = len(nasdaq_rows)
    a = [nasdaq._NASDAQ_HEADER, *(f"{s}|{name}|Q|N|N|100|{'NY'[etf]}|N" for s, name, etf in rows[:n]), trailer]
    b = [nasdaq._OTHER_HEADER, *(f"{s}|{name}|N|{s}|{'NY'[etf]}|100|N|{s}" for s, name, etf in rows[n:]), trailer]
    return *("\r\n".join([*f, ""]).encode() for f in (a, b)), made


class World:
    """A data directory with its archive, catalog, market store and loader."""

    def __init__(self, root):
        self.root = root
        self.archive = Archive(root)
        self.catalog = Catalog(root / "catalog.duckdb")
        self.market = MarketStore(root)
        self.loader = Loader(self.archive, self.catalog, self.market)

    def load(self, **kwargs):
        return self.loader.load_pending(**kwargs)

    # -- items ---------------------------------------------------------------------------------

    def put_listings(self, day, other, nasdaq_rows=NASDAQ_ROWS, at="21:30", adopt=None):
        """The files of ``day`` (made ``at`` New York time), fetched half an hour later."""
        a, b, made = listing_files(day, other, nasdaq_rows, at)
        fetched = (made + timedelta(minutes=30)).astimezone(UTC)
        answers = [Answer(200, f, u, fetched) for f, u in ((a, "n"), (b, "o"))]
        if adopt is None:
            adopt = adoptions(self.catalog, nasdaq.parse_listings(*(x.body for x in answers)))
        return nasdaq.archive_listings(self.archive, *answers, adopt)

    def put_bars(self, at, *answers):
        """``answers``: (symbol, entity id, body)."""
        at = noon(at) if isinstance(at, str) else at
        passed = handovers(self.catalog, [e for _, e, _ in answers], at.date())
        answers = [(s, e, Answer(200, body, f"y/{s}", at)) for s, e, body in answers]
        return yahoo.archive_bars(self.archive, answers, {"handovers": passed})

    def put_gscpi(self, at, rows):
        return gscpi.archive_gscpi(self.archive, Answer(200, workbook(rows), "g", noon(at)))

    # -- what the stores hold --------------------------------------------------------------------

    def confirm(self, old, new, **more):
        return decisions.confirm(self.catalog, old, new, bar_days=self.market.bar_days, **more)

    def ids(self):
        """{symbol: entity id} as the files last had it."""
        return dict(self.cat("SELECT symbol, entity_id FROM listing_state WHERE symbol <> ''"))

    def facts(self, id):
        """(attr, value, valid_from, known day), in the order written."""
        rows = self.cat(
            "SELECT attr, value, valid_from, CAST(known_at AS DATE) FROM entity_attrs WHERE entity_id = ? "
            "AND src_seq IS NOT NULL ORDER BY src_seq, rowid",
            id,
        )
        return [(a, v, str(f), k and str(k)) for a, v, f, k in rows]

    def cat(self, sql, *params):
        return self.catalog.cursor().execute(sql, list(params)).fetchall()

    def mkt(self, sql, *params):
        with duckdb.connect(str(self.market.current().path), read_only=True) as con:
            return con.execute(sql, list(params)).fetchall()

    def dump(self):
        """Every row of both stores that a rebuild must give again."""
        catalog = {t: self.cat(f"SELECT * FROM {t} ORDER BY ALL") for t in ("entities", *load._SHARED, *load._LOADED)}
        tables = ("bars", "bar_revisions", "corporate_actions", "driver_values", "series", "loads")
        return catalog, {t: self.mkt(f"SELECT * FROM {t} ORDER BY ALL") for t in tables}


def chart(symbol, bars, splits=(), dividends=(), first="2000-01-03", session=None):
    """A chart answer. ``bars``: (day, raw close, raw volume), adjusted here for ``splits`` as the source does it;
    open, high and low follow from the close. ``dividends`` are raw too."""

    def at(day, hour=9, minute=30):
        return int(datetime.combine(D(day), time(hour, minute), NEW_YORK).timestamp())

    def factor(day):
        f = 1.0
        for ex, n, m in splits:
            f *= n / m if ex > day else 1
        return f

    closes = [c / factor(d) for d, c, _ in bars]
    quote = {
        "open": closes,
        "high": [c * 1.01 for c in closes],
        "low": [c * 0.99 for c in closes],
        "close": closes,
        "volume": [None if v is None else round(v * factor(d)) for d, _, v in bars],
    }
    session = session or (bars[-1][0] if bars else "2026-01-05")
    meta = {
        "symbol": symbol,
        "currency": "USD",
        "firstTradeDate": first and at(first),
        "exchangeTimezoneName": "America/New_York",
        "dataGranularity": "1d",
        "currentTradingPeriod": {"regular": {"start": at(session), "end": at(session, 16, 0)}},
    }
    events = {
        "splits": {d: {"date": at(d), "numerator": n, "denominator": m} for d, n, m in splits},
        "dividends": {d: {"date": at(d), "amount": a / factor(d)} for d, a in dividends},
    }
    result = {"meta": meta, "timestamp": [at(b[0]) for b in bars], "events": events, "indicators": {"quote": [quote]}}
    return json.dumps({"chart": {"result": [result], "error": None}}).encode()
