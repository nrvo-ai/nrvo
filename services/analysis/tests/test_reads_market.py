"""The market reads, over stores loaded from synthetic archive items as the ingest would load them."""

import json
import math
import shutil
from datetime import UTC, date, datetime, time, timedelta
from pathlib import Path

import duckdb
import pytest
from fake_sources import Service, weekdays
from market_items import D, World, chart

from analysis import query as query_mod
from analysis import reads as reads_mod
from analysis import reads_market  # noqa: F401  (registers the reads)
from analysis.config import Settings
from analysis.contract import QueryRequest, ReadRequest, RunRequest
from analysis.ingest.load import GSCPI_ID
from analysis.query import execute_query
from analysis.reads import ReadError, execute_read, mask_id
from analysis.reads_market import _first_week_end
from analysis.runs import RunManager
from analysis.store.catalog import AttrFact, insert_attrs
from analysis.store.market import MarketStore
from analysis.store.tables import run_file

FIXTURES = Path(__file__).parent.parent / "contract-fixtures"
OWNER = "team_7k2m9q4x1c0zab"
A, B, OLD, NOBODY = (f"e_{c * 16}" for c in "abcd")


B_ROW = ("BBB", "Beta Inc")


def run_request(key, owner=OWNER, at="2020-01-01T00:00:00.000Z", **more):
    """Its snapshot is older than any day the tests read, so that masked reads are allowed."""
    body = json.loads((FIXTURES / "run-request.json").read_text())
    body["snapshot"]["at"] = at
    return RunRequest.model_validate({**body, "key": key, "owner": owner, **more})


class Desk(World):
    """A world whose runs can be started and read."""

    def __init__(self, root):
        super().__init__(root)
        self.settings = Settings(secret="s", data_dir=root, mask_key="mask-key", run_retention=100)
        self.runs = RunManager(self.settings, self.catalog)
        self._n = 0

    def close(self):
        self.runs.close()
        self.catalog.close()

    def run(self, **more):
        self._n += 1
        run = self.runs.start(run_request(f"k{self._n}", **more))
        assert self.runs.wait_idle(10)
        run = self.runs.get(run.run_id)
        assert run.status == "done", run.error
        return run

    def result(self, name, params=None, **more):
        req = ReadRequest.model_validate({"name": name, "owner": OWNER, "params": params or {}, "limit": 2000, **more})
        return execute_read(self.settings, self.runs, self.catalog, req)

    def read(self, name, params=None, **more):
        return self.result(name, params, **more).rows

    def query(self, sql, **more):
        return execute_query(self.settings, self.runs, QueryRequest(sql=sql, owner=OWNER, **more)).rows

    def refused(self, name, params=None, **more):
        with pytest.raises(ReadError) as e:
            self.result(name, params, **more)
        return e.value.code, e.value.permanent, e.value.status


@pytest.fixture
def desk(tmp_path):
    d = Desk(tmp_path / "desk")
    yield d
    d.close()


def evening(day):
    """After the close of ``day`` and still the same day in UTC."""
    return datetime.combine(D(day), time(22), UTC)


# -- Apple's split of 2020 -------------------------------------------------------------------

APPLE_BARS = [
    ("2020-08-06", 455.61, 50607200),
    ("2020-08-07", 444.45, 49453300),
    ("2020-08-28", 499.23, 46907500),
    ("2020-08-31", 129.04, 225702700),
]
APPLE = chart("AAPL", APPLE_BARS, splits=[("2020-08-31", 4, 1)], dividends=[("2020-08-07", 0.82)])


@pytest.fixture
def apple(desk):
    desk.put_bars(evening("2020-09-01"), ("AAPL", A, APPLE))
    desk.load()
    desk.run()
    return desk


def closes(desk, **params):
    as_of = params.pop("asOf", None)
    return {r["date"]: r["close"] for r in desk.read("bars.series", {"ids": [A], **params}, asOf=as_of)}


def test_apple_before_and_after_its_split(apple):
    assert closes(apple, adjust="none")["2020-08-28"] == 499.23
    # On the 30th nobody had four shares for one yet.
    assert closes(apple, asOf="2020-08-30")["2020-08-28"] == 499.23
    assert closes(apple, asOf="2020-08-31")["2020-08-28"] == pytest.approx(124.8075)
    assert closes(apple, adjust="none", asOf="2020-08-31")["2020-08-28"] == 499.23
    (friday,) = apple.read("bars.series", {"ids": [A], "from": "2020-08-28", "to": "2020-08-28"})
    assert list(friday) == ["entityId", "date", "open", "high", "low", "close", "volume", "beforeListing"]
    assert (friday["entityId"], friday["volume"]) == (A, 187600000)
    # The dividend comes out of the prices before its ex-date only.
    full = closes(apple, adjust="full", asOf="2020-08-28")
    assert full["2020-08-06"] == pytest.approx(455.61 - 0.82) and full["2020-08-07"] == 444.45


def test_apple_actions(apple):
    dividend = {"entityId": A, "exDate": "2020-08-07", "kind": "dividend", "ratio": None, "amount": 0.82}
    split = {"entityId": A, "exDate": "2020-08-31", "kind": "split", "ratio": 4.0, "amount": None}
    rows = [{**dividend, "knownOn": "2020-08-07"}, {**split, "knownOn": "2020-08-31"}]
    rows = [{**r, "beforeListing": False} for r in rows]
    assert apple.read("actions.list", {"ids": [A]}) == rows
    assert apple.read("actions.list", {"ids": [A]}, asOf="2020-08-30") == rows[:1]
    assert apple.read("actions.list", {"ids": [A]}, asOf="2020-08-06") == []
    assert apple.read("actions.list", {"ids": [A], "kinds": ["split"]}) == rows[1:]
    assert apple.read("actions.list", {"ids": [A], "from": "2020-08-08"}) == rows[1:]
    assert apple.read("actions.list", {"ids": [A], "to": "2020-08-07"}) == rows[:1]


def test_periods(apple):
    weeks = apple.read("bars.series", {"ids": [A], "interval": "1w", "adjust": "none"})
    assert [(w["date"], w["through"], w["sessions"], w["complete"]) for w in weeks] == [
        ("2020-08-03", "2020-08-07", 2, True),
        ("2020-08-24", "2020-08-28", 1, True),
        ("2020-08-31", "2020-08-31", 1, False),
    ]
    assert list(weeks[0])[7:] == ["through", "sessions", "complete", "beforeListing"]
    assert (weeks[0]["open"], weeks[0]["close"], weeks[0]["volume"]) == (455.61, 444.45, 100100000)
    (month,) = apple.read("bars.series", {"ids": [A], "interval": "1mo"})
    assert (month["date"], month["sessions"], month["complete"]) == ("2020-08-01", 4, True)
    # from and to choose whole periods by their first day, so no period is cut in two.
    chosen = apple.read("bars.series", {"ids": [A], "interval": "1w", "from": "2020-08-04", "to": "2020-08-24"})
    assert [(w["date"], w["through"]) for w in chosen] == [("2020-08-24", "2020-08-28")]


def test_caps_and_last(apple):
    apple.put_bars(evening("2020-09-02"), ("ZIM", B, chart("ZIM", [(d, 10.0, 5) for d, _, _ in APPLE_BARS])))
    apple.load()
    apple.run()
    days = [d for d, _, _ in APPLE_BARS]
    both = {"ids": [B, A, A]}
    key = lambda rows: [(r["entityId"], r["date"]) for r in rows]  # noqa: E731
    assert key(apple.read("bars.series", both)) == [(e, d) for e in (A, B) for d in days]
    assert key(apple.read("bars.series", {**both, "last": 1})) == [(A, days[-1]), (B, days[-1])]
    assert key(apple.read("bars.series", {**both, "last": 2, "to": days[2]})) == [
        (e, d) for e in (A, B) for d in days[1:3]
    ]
    cut = apple.result("bars.series", both, limit=5)
    assert (key(cut.rows), cut.truncated) == ([(A, d) for d in days] + [(B, days[0])], True)
    assert apple.result("bars.series", both, limit=8).truncated is False


@pytest.mark.parametrize(
    ("name", "params"),
    [
        ("bars.series", {}),
        ("bars.series", {"ids": []}),
        ("bars.series", {"ids": [f"e_{i}" for i in range(21)]}),
        ("bars.series", {"ids": ["AAPL"]}),
        ("bars.series", {"ids": [A], "interval": "1h"}),
        ("bars.series", {"ids": [A], "adjust": "dividend"}),
        ("bars.series", {"ids": [A], "from": "2020-02-30"}),
        ("bars.series", {"ids": [A], "last": 0}),
        ("bars.series", {"ids": [A], "last": 2001}),
        ("bars.series", {"ids": [A], "from_": "2020-01-01"}),
        ("actions.list", {"ids": [A], "kinds": ["merger"]}),
        ("actions.list", {"ids": [A], "kinds": []}),
        ("actions.list", {"ids": [A], "last": 3}),
        ("drivers.series", {"ids": [A], "kinds": ["split"]}),
        ("ingest.coverage", {"by": "asset"}),
        ("ingest.coverage", {"by": "year", "ids": [A]}),
        ("ingest.coverage", {"by": "month"}),
        ("ingest.status", {"last": 101}),
        ("ingest.status", {"ids": [A]}),
    ],
)
def test_params_are_validated(apple, name, params):
    assert apple.refused(name, params) == ("invalid_request", True, 422)


def test_a_merged_id_answers_for_its_live_one(apple):
    apple.catalog.add_entity("asset", [], id=OLD)
    run = apple.run()
    apple.catalog.add_alias(OLD, A)
    merged = apple.run()
    for name, params in [("bars.series", {}), ("actions.list", {}), ("ingest.coverage", {"by": "asset"})]:
        rows = apple.read(name, {"ids": [OLD, A, NOBODY], **params}, runId=merged.run_id)
        mine = [{**r, "entityId": None} for r in rows if r["entityId"] == A]
        theirs = [{**r, "entityId": None} for r in rows if r["entityId"] == OLD]
        assert mine and mine == theirs and len(rows) == 2 * len(mine)
    # The run from before the merge does not know of it.
    assert {r["entityId"] for r in apple.read("bars.series", {"ids": [OLD, A]}, runId=run.run_id)} == {A}
    # Aliases in a circle lead to nobody.
    apple.catalog.add_alias(A, OLD)
    apple.run()
    assert apple.read("bars.series", {"ids": [OLD, A]}) == []


def test_masked_market_reads(apple):
    real = apple.read("bars.series", {"ids": [A]}, asOf="2020-08-31")
    masked = apple.read("bars.series", {"ids": [A]}, asOf="2020-08-31", mask="w1")
    assert masked == [{**r, "entityId": mask_id("mask-key", "w1", A)} for r in real]
    (action,) = apple.read("actions.list", {"ids": [A]}, asOf="2020-08-30", mask="w1")
    assert action["entityId"] == mask_id("mask-key", "w1", A)
    assert apple.refused("bars.series", {"ids": [A]}, mask="w1") == ("hindsight", True, 422)
    for name in ("ingest.coverage", "ingest.status"):
        assert apple.refused(name, mask="w1", asOf="2020-08-31") == ("hindsight", True, 422)


def test_only_live_reads_reach_the_live_catalog(apple, monkeypatch):
    seen = {}
    for name in ("bars.series", "entity.attrs", "ingest.status"):
        read = reads_mod.READS[name]
        spy = lambda ctx, params, name=name: seen.update({name: ctx.live}) or []  # noqa: E731
        monkeypatch.setitem(
            reads_mod.READS, name, reads_mod.NamedRead(name, (), (), spy, market=read.market, live=read.live)
        )
        apple.read(name)
    assert seen["bars.series"] is None and seen["entity.attrs"] is None and seen["ingest.status"] is not None


# -- point in time ---------------------------------------------------------------------------

START, END = D("2026-03-23"), D("2026-04-19")
GOOD_FRIDAY = D("2026-04-03")
GRID = [START + timedelta(days=i) for i in range((END - START).days + 1)]
SESSIONS = [d for d in GRID if d.weekday() < 5 and d != GOOD_FRIDAY]
HISTORY = [D(d) for d in ("2025-12-30", "2025-12-31", "2026-01-02", "2026-01-05", "2026-03-19", "2026-03-20")]
LISTED = [("ZIM", "ZIM Integrated Shipping"), ("GONE", "Gone Inc.")]
VINTAGES = {
    D("2026-03-24"): [("31-Jan-2026", -0.2), ("28-Feb-2026", 0.1)],
    D("2026-04-08"): [("31-Jan-2026", -0.3), ("28-Feb-2026", 0.1), ("31-Mar-2026", 0.7)],
}


def zim(day):
    """What the source says on ``day``: two corrections of one bar, a split, a dividend whose amount is corrected, and
    one that is taken back."""
    on = lambda d: day >= D(d)  # noqa: E731
    days = [d for d in HISTORY + SESSIONS if d <= day]
    raw = {d: 40.0 + i * 0.25 for i, d in enumerate(days)}
    raw = {d: c / 2 if d >= D("2026-04-07") else c for d, c in raw.items()}
    raw[D("2026-03-20")] += 0.5 * on("2026-03-30") + 0.25 * on("2026-04-08")
    dividends = [(d, a) for d, a in [("2026-03-27", 0.3), ("2026-04-01", 0.55 if on("2026-04-10") else 0.5)] if on(d)]
    if on("2026-04-08"):
        dividends = dividends[1:]
    splits = [("2026-04-07", 2, 1)] if on("2026-04-07") else []
    return chart("ZIM", [(str(d), c, 1000 + i) for i, (d, c) in enumerate(raw.items())], splits, dividends)


def gone(day):
    """Trades until it leaves the listings, and lacks one session."""
    days = [d for d in HISTORY + SESSIONS if d <= day and d < D("2026-04-02") and d != D("2026-03-26")]
    return chart("GONE", [(str(d), 5.0, 100) for d in days], first="2001-02-05")


def sic(value, known, basis="observed"):
    at = evening(known) if known else None
    return AttrFact(A, "sic", value, D("2026-03-01"), None, at, basis if known else "backfilled")


FACTS = [sic("4400", "2026-03-25"), sic("4412", "2026-04-06")]


class Feed:
    """Gives a desk what was published on each day."""

    def __init__(self, desk):
        self.desk = desk
        # The seed is adopted by its listing, so its id is known beforehand.
        seeded = [("ticker", "ZIM"), ("name", "ZIM Integrated Shipping"), ("sic", "9999")]
        attrs = [{"attr": a, "value": v, "valid_from": "2021-01-28"} for a, v in seeded]
        desk.catalog.add_entity("asset", attrs, id=A)

    def day(self, day):
        news = [f for f in FACTS if f.known_at.date() == day]
        if news:
            insert_attrs(self.desk.catalog.cursor(), news, datetime(2026, 3, 1))
        if day not in SESSIONS:
            return
        listed = [r for r in LISTED if r[0] != "GONE" or day < D("2026-04-02")]
        if day >= D("2026-04-06"):
            listed.append(("NEWC", "New Corp"))
        self.desk.put_listings(str(day), listed, at="12:00")
        self.desk.load()
        answers = [("ZIM", A, zim(day))]
        if day < D("2026-04-02"):
            answers.append(("GONE", self.desk.ids()["GONE"], gone(day)))
        self.desk.put_bars(evening(str(day)), *answers)
        if day in VINTAGES:
            self.desk.put_gscpi(str(day), VINTAGES[day])
        self.desk.load()


def every_read(ids):
    reads = [
        ("bars.series", {"ids": ids, "interval": i, "adjust": a, "last": 12})
        for i, a in [("1d", "none"), ("1d", "split"), ("1d", "full"), ("1w", "full"), ("1mo", "split")]
    ]
    reads += [("actions.list", {"ids": ids}), ("drivers.series", {"ids": [GSCPI_ID]})]
    reads += [("ingest.coverage", p) for p in ({}, {"by": "year"}, {"by": "asset", "ids": ids})]
    return reads


@pytest.fixture(scope="module")
def full(tmp_path_factory):
    """A desk that was given everything. The tests share it and only read."""
    desk = Desk(tmp_path_factory.mktemp("full"))
    feed = Feed(desk)
    for day in GRID:
        feed.day(day)
    desk.run()
    yield desk
    desk.close()


def test_each_day_is_answered_as_it_would_have_been_on_that_day(full, tmp_path):
    """``asOf`` D over the whole store against a run of a store that has only been given what came by D."""
    told = Desk(tmp_path / "told")
    feed = Feed(told)
    ids = [A, full.ids()["GONE"], full.ids()["NEWC"]]
    seen = {}
    for day in GRID:
        feed.day(day)
        told.run()
        for name, params in every_read(ids):
            masks = (None,) if name == "ingest.coverage" or params.get("adjust", "split") != "split" else (None, "w1")
            for mask in masks:
                got = full.read(name, params, asOf=str(day), mask=mask)
                assert got == told.read(name, params, asOf=str(day), mask=mask), (day, name, params, mask)
                seen.setdefault((name, params.get("by") or params.get("interval")), set()).add(json.dumps(got))
        # Attributes: the same too, but for facts filled in later, which say so and are never in a masked read.
        attrs = {"ids": [*ids, GSCPI_ID]}
        now, then = (d.read("entity.attrs", attrs, asOf=str(day)) for d in (full, told))
        assert [r for r in now if r not in then and r["knownBasis"] != "backfilled"] == []
        assert [r for r in then if r not in now] == []
        now, then = (d.read("entity.attrs", attrs, asOf=str(day), mask="w1") for d in (full, told))
        assert now == then
        assert [(r["value"], r["knownAt"]) for r in now] == (
            [] if day < D("2026-03-25") else [("4400" if day < D("2026-04-06") else "4412", None)]
        )
    told.close()
    # The grid did cross the events: no read gave one answer all along.
    assert min(len(answers) for answers in seen.values()) > 1, {k: len(v) for k, v in seen.items()}


def test_what_the_days_say(full):
    """The same store by hand, so that the comparison above cannot agree on nonsense."""

    def close(day, as_of, **params):
        params = {"ids": [A], "adjust": "none", "from": day, "to": day, **params}
        return [r["close"] for r in full.read("bars.series", params, asOf=as_of)][0]

    assert [close("2026-03-20", d) for d in ("2026-03-29", "2026-03-30", "2026-04-07", "2026-04-08")] == [
        41.25, 41.75, 41.75, 42.0,
    ]  # fmt: skip
    assert close("2026-03-20", "2026-04-07", adjust="split") == 41.75 / 2

    def dividends(as_of):
        rows = full.read("actions.list", {"ids": [A], "kinds": ["dividend"]}, asOf=as_of)
        return [(r["exDate"][5:], r["amount"], r["knownOn"][5:]) for r in rows]

    first, second = ("03-27", 0.3, "03-27"), ("04-01", 0.5, "04-01")
    assert dividends("2026-03-26") == []
    assert dividends("2026-04-07") == [first, second]
    # Missing from the answer of the 8th, and from that of a week later too.
    assert dividends("2026-04-08") == [first, second]
    assert dividends("2026-04-10") == [first, ("04-01", 0.55, "04-10")]
    assert dividends("2026-04-15") == [("04-01", 0.55, "04-10")]

    def index(as_of):
        rows = full.read("drivers.series", {"ids": [GSCPI_ID]}, asOf=as_of)
        assert all(r["knownBasis"] == "observed" for r in rows)
        return [(r["date"], r["value"], r["vintage"]) for r in rows]

    assert index("2026-03-23") == []  # what was published before our first download is not known
    assert index("2026-04-07") == [("2026-01-31", -0.2, "2026-03-24"), ("2026-02-28", 0.1, "2026-03-24")]
    assert [v for _, v, _ in index("2026-04-08")] == [-0.3, 0.1, 0.7]
    march = full.read("drivers.series", {"ids": [GSCPI_ID], "from": "2026-03-01"})
    assert [(r["date"], r["value"]) for r in march] == [("2026-03-31", 0.7)]

    def week(as_of):
        rows = full.read("bars.series", {"ids": [A], "interval": "1w", "last": 1}, asOf=as_of)
        return rows[0]["date"], rows[0]["through"], rows[0]["sessions"], rows[0]["complete"]

    # The week of Good Friday is known to be over once another session has come.
    assert week("2026-04-02") == ("2026-03-30", "2026-04-02", 4, False)
    assert week("2026-04-05") == ("2026-03-30", "2026-04-02", 4, False)
    assert week("2026-04-06") == ("2026-04-06", "2026-04-06", 1, False)
    weeks = full.read("bars.series", {"ids": [A], "interval": "1w", "last": 2}, asOf="2026-04-06")
    assert weeks[0]["complete"] is True
    assert week("2026-04-10")[2:] == (5, True)


def test_where_the_whole_store_knows_more_by_design(full):
    """Before our first download nothing was in any store, but bars, splits and dividends were public then."""
    day = "2026-01-04"
    assert [r["date"] for r in full.read("bars.series", {"ids": [A]}, asOf=day)] == [str(d) for d in HISTORY[:3]]
    assert full.read("drivers.series", {"ids": [GSCPI_ID]}, asOf=day) == []
    (summary,) = full.read("ingest.coverage", asOf=day)
    assert (summary["listingsSince"], summary["listed"], summary["unknown"]) == (None, 0, 2)


def test_a_day_downloaded_later_than_it_was_traded(desk):
    """The other difference by design: the bar is known on its own date, a correction of it only on its download's."""
    desk.put_bars(evening("2026-05-04"), ("LATE", B, chart("LATE", [("2026-04-13", 7.0, 1), ("2026-04-14", 8.0, 1)])))
    desk.put_bars(evening("2026-05-05"), ("LATE", B, chart("LATE", [("2026-04-13", 7.0, 1), ("2026-04-14", 8.1, 1)])))
    desk.load()
    desk.run()
    late = lambda d: [r["close"] for r in desk.read("bars.series", {"ids": [B]}, asOf=d)]  # noqa: E731
    assert [late(d) for d in ("2026-04-13", "2026-05-04", "2026-05-05")] == [[7.0], [7.0, 8.0], [7.0, 8.1]]
    # The first trade date Yahoo gives was filled in later, and says so.
    listed = [r for r in desk.read("entity.attrs", {"ids": [B]}, asOf="2026-01-04") if r["attr"] == "listed"]
    assert [(r["value"], r["knownAt"], r["knownBasis"]) for r in listed] == [("2000-01-03", None, "backfilled")]


# -- coverage --------------------------------------------------------------------------------


def test_coverage(full):
    gone = full.ids()["GONE"]
    (row,) = full.read("ingest.coverage")
    note = row.pop("note")
    n = len(HISTORY + SESSIONS)
    assert row == {
        "assets": 2, "listed": 1, "delisted": 1, "unknown": 0, "symbolsReused": 0, "delistedWithoutBars": 0,
        "barsBeforeListing": 0, "barsSince": "2026-03-23",
        "listedInFiles": len(full.ids()) - 1,
        "bars": n + len([d for d in HISTORY + SESSIONS if d < D("2026-04-02")]) - 1,
        "firstBar": "2025-12-30", "lastBar": str(SESSIONS[-1]), "listingsSince": "2026-03-23",
    }  # fmt: skip
    assert "2026-03-23" in note and "delisted before then have no price history here" in note

    assert full.read("ingest.coverage", {"by": "year"}) == [
        {"year": 2025, "assets": 2, "delisted": 1, "delistedWithoutBars": 0, "survivorsOnly": True},
        {
            "year": 2026,
            "assets": 2,
            "delisted": 1,
            "delistedWithoutBars": 0,
            "survivorsOnly": True,
        },  # listings began in March
    ]

    rows = {r["entityId"]: r for r in full.read("ingest.coverage", {"by": "asset", "ids": [A, gone, GSCPI_ID, NOBODY]})}
    fetch = {
        "listedSince": None,
        "barsBeforeListing": 0,
        "actionsInDoubt": 0,
        "symbolSince": None,
        "formerHolder": None,
        "nextHolder": None,
        "lastFetchStatus": None,
        "lastFetchAt": None,
        "lastFetchError": None,
    }
    assert rows == {
        A: {
            "entityId": A, "firstBar": "2025-12-30", "lastBar": str(SESSIONS[-1]), "sessions": n, "missingSessions": 0,
            "firstTradeDate": "2000-01-03", "status": "listed", **fetch,
        },
        gone: {
            "entityId": gone, "firstBar": "2025-12-30", "lastBar": "2026-04-01",
            "sessions": len([d for d in HISTORY + SESSIONS if d < D("2026-04-02")]) - 1, "missingSessions": 1,
            "firstTradeDate": "2001-02-05", "status": "delisted", **fetch,
        },
        GSCPI_ID: {
            "entityId": GSCPI_ID, "firstBar": None, "lastBar": None, "sessions": 0, "missingSessions": None,
            "firstTradeDate": None, "status": "unknown", **fetch,
        },
    }  # fmt: skip


def test_coverage_shows_a_symbol_that_changed_hands(desk):
    """From the day it was known, and no longer once an alias says that both are one company."""
    days = ["2026-03-02", "2026-03-03", "2026-03-04"]
    ids = []
    for day, name in zip(days, ["Alpha Inc", "Alpha Inc", "Beta Corp"], strict=True):
        desk.put_listings(day, [("AAA", name)])
        desk.load()
        ids.append(desk.ids()["AAA"])
    _, old, new = ids
    history = [(d, 10.0 + i, 1) for i, d in enumerate([*days, "2026-03-05"])]
    desk.put_bars(evening("2026-03-12"), ("AAA", new, chart("AAA", history)))
    desk.load()
    desk.run()

    def seen(**more):
        (row,) = desk.read("ingest.coverage", {"by": "asset", "ids": [new]}, **more)
        (summary,) = desk.read("ingest.coverage", **more)
        return row["symbolSince"], row["formerHolder"], row["firstBar"], summary["symbolsReused"]

    assert seen() == ("2026-03-04", old, "2026-03-05", 1)
    assert desk.read("ingest.coverage", {"by": "asset", "ids": [new]}, asOf="2026-03-04") == []
    (row,) = desk.read("ingest.coverage", {"by": "asset", "ids": [old]})
    assert (row["symbolSince"], row["formerHolder"], row["nextHolder"]) == (None, None, new)
    desk.catalog.add_alias(old, new)
    desk.run()
    assert seen() == (None, None, "2026-03-05", 0)


def test_bars_from_before_a_listing_say_so(desk):
    """NEW is listed on 2026-03-10 and the source also gives bars of 2019, its own from another market or those of the
    company that had the symbol then."""
    for day, rows in (("2026-03-02", [B_ROW]), ("2026-03-10", [B_ROW, ("NEW", "Newco Inc")])):
        desk.put_listings(day, rows)
        desk.load()
    new, other = desk.ids()["NEW"], desk.ids()["BBB"]
    past = [("2019-01-07", 40.0, 900), ("2019-01-08", 41.0, 900)]
    now = [("2026-03-09", 12.0, 500), ("2026-03-10", 12.0, 500), ("2026-03-11", 12.5, 500)]
    paid = {"dividends": [("2019-01-08", 1.0), ("2026-03-11", 0.1)]}
    both = ((s, id, chart(s, past + now, **paid)) for s, id in (("NEW", new), ("BBB", other)))
    desk.put_bars(evening("2026-03-12"), *both)
    desk.load()
    desk.run()

    def marks(name="bars.series", id=new, day="date", **params):
        return {r[day][2:]: r["beforeListing"] for r in desk.read(name, {"ids": [id], **params})}

    desk.run(at="2018-01-01T00:00:00.000Z")
    assert marks() == {"19-01-07": True, "19-01-08": True, "26-03-09": True, "26-03-10": False, "26-03-11": False}
    assert marks(interval="1w") == {"19-01-07": True, "26-03-09": True}
    assert marks("actions.list", day="exDate") == {"19-01-08": True, "26-03-11": False}
    assert set(marks(id=other).values()) == {False}

    def masked(name, as_of, **params):
        return len(desk.read(name, {"ids": [new], **params}, asOf=as_of, mask="w1"))

    # A scored window never rests on them, whether the listing is still to come or long known.
    assert [masked("bars.series", d) for d in ("2019-02-01", "2026-03-12")] == [0, 2]
    assert [masked("actions.list", d) for d in ("2019-02-01", "2026-03-12")] == [0, 1]

    rows = {r["entityId"]: r for r in desk.read("ingest.coverage", {"by": "asset", "ids": [new, other]})}
    assert (rows[new]["listedSince"], rows[new]["barsBeforeListing"]) == ("2026-03-10", 3)
    assert (rows[other]["listedSince"], rows[other]["barsBeforeListing"]) == (None, 0)
    assert desk.read("ingest.coverage")[0]["barsBeforeListing"] == 1
    # Before its listing nobody knew of that, nor were there any downloads.
    (early,) = desk.read("ingest.coverage", {"by": "asset", "ids": [new]}, asOf="2026-03-09")
    assert (early["sessions"], early["listedSince"], early["barsBeforeListing"]) == (3, None, 0)
    (early,) = desk.read("ingest.coverage", asOf="2026-03-09")
    assert (early["barsSince"], early["barsBeforeListing"]) == (None, 0)
    sql = "SELECT count(*) FROM mkt.bars b JOIN ({}) l ON l.entity_id = b.entity_id AND b.date < l.day"
    listed = "SELECT entity_id, valid_from AS day FROM cat.entity_attrs WHERE attr = 'listed' AND src_seq IS NOT NULL "
    assert desk.query(sql.format(listed + "AND known_basis = 'published'")) == [[3]]


def test_companies_gone_before_their_bars_came_are_counted(desk):
    """XCO leaves the files before anyone asked for its bars, although listings and bars of others were there."""
    for day in map(str, weekdays(date(2025, 1, 17), 15)):  # from 2024-12-30 on
        desk.put_listings(day, [B_ROW, *([("XCO", "Xco Widgets Inc")] if day < "2025-01-08" else [])])
    desk.load()
    for day in (date(2024, 12, 31), date(2025, 1, 17)):
        bars = [(str(d), 10.0, 100) for d in weekdays(day, 290)]
        desk.put_bars(evening(str(day)), ("BBB", desk.ids()["BBB"], chart("BBB", bars)))
    desk.load()
    desk.run()
    (row,) = desk.read("ingest.coverage")
    assert (row["delisted"], row["delistedWithoutBars"], row["barsSince"]) == (0, 1, "2024-12-31")
    assert "1 of the companies delisted since has no price history" in row["note"]
    years = desk.read("ingest.coverage", {"by": "year"})
    assert [(r["year"], r["delistedWithoutBars"], r["survivorsOnly"]) for r in years] == [
        (2023, 1, True), (2024, 1, True), (2025, 1, True),
    ]  # fmt: skip
    # Five file days are needed to know that it is gone.
    assert desk.read("ingest.coverage", asOf="2025-01-13")[0]["delistedWithoutBars"] == 0
    assert desk.read("ingest.coverage", {"by": "year"}, asOf="2025-01-13")[-1]["survivorsOnly"] is False


def test_survivors_only_until_the_first_bars(desk):
    """Listings alone do not help: whoever left before its bars came is not here."""
    desk.put_listings("2025-12-30", LISTED, at="12:00")
    days = [(str(d), 5.0, 1) for d in weekdays(date(2026, 2, 2), 30)]
    desk.put_bars(evening("2026-02-02"), ("ZIM", A, chart("ZIM", days)))
    desk.load()
    desk.run()
    assert [r["survivorsOnly"] for r in desk.read("ingest.coverage", {"by": "year"})] == [True, True]


def test_an_action_in_doubt_shows_in_the_coverage(desk):
    bars = [(str(d), 10.0, 1) for d in weekdays(date(2026, 3, 6), 5)]
    for day, paid in (("2026-03-06", [("2026-03-04", 0.5)]), ("2026-03-09", [])):
        desk.put_bars(evening(day), ("AAA", A, chart("AAA", bars, dividends=paid)))
    desk.load()
    desk.run()
    doubt = lambda d: desk.read("ingest.coverage", {"by": "asset", "ids": [A]}, asOf=d)[0]["actionsInDoubt"]  # noqa: E731
    assert [doubt("2026-03-06"), doubt("2026-03-09")] == [0, 1]
    assert len(desk.read("actions.list", {"ids": [A]})) == 1


def gcd_of_volumes(rows):
    return math.gcd(*(r["volume"] for r in rows))


@pytest.mark.parametrize("mask", [None, "w1"])
def test_no_volume_tells_of_a_later_reverse_split(desk, mask):
    """Two assets with the same trading, one of which has a 1:150 split months later. Volumes of the other are what
    was traded, to the share; the source has the first one's only in units of 150."""
    days = [str(d) for d in weekdays(date(2024, 3, 1), 120)]
    raw = [(d, 3.0, 400 + 7_919 * i * i) for i, d in enumerate(days)]
    late = [("2024-06-03", 450.0, 1000)]
    desk.put_bars(
        evening("2024-06-07"),
        ("AAA", A, chart("AAA", raw + late, splits=[("2024-06-03", 1, 150)])),
        ("BBB", B, chart("BBB", raw + late)),
    )
    desk.load()
    desk.run()
    split, plain = (desk.read("bars.series", {"ids": [i]}, asOf="2024-03-01", mask=mask) for i in (A, B))
    assert gcd_of_volumes(split) == gcd_of_volumes(plain) == 100
    for rows in (split, plain):
        assert all(len(str(r["volume"]).rstrip("0")) <= 3 for r in rows)
    off = [abs(x["volume"] - y["volume"]) for x, y in zip(split, plain, strict=True)]
    assert all(d <= 0.011 * y["volume"] + 200 for d, y in zip(off, plain, strict=True))


def test_masked_rows_are_not_in_the_order_of_the_real_ids(desk):
    ids = [f"e_{c * 16}" for c in "abcdefgh"]
    day = [("2026-03-02", 5.0, 1), ("2026-03-03", 5.0, 1)]
    desk.put_bars(evening("2026-03-04"), *((f"{c}X", id, chart(f"{c}X", day)) for c, id in zip("ABCDEFGH", ids)))  # noqa: B905
    for id in ids:
        insert_attrs(desk.catalog.cursor(), [AttrFact(id, "sic", "1", D("2020-01-01"), None, evening("2020-01-01"),
                     "published")], datetime(2026, 3, 1))  # fmt: skip
    desk.load()
    desk.run()
    for name, more in (("bars.series", {}), ("entity.attrs", {})):
        for mask in ("w1", "w2"):
            rows = desk.read(name, {"ids": ids, **more}, asOf="2026-03-03", mask=mask)
            shown = list(dict.fromkeys(r["entityId"] for r in rows))
            assert len(shown) == 8 and shown == sorted(shown)
        real = desk.read(name, {"ids": ids}, asOf="2026-03-03")
        assert list(dict.fromkeys(r["entityId"] for r in real)) == ids
    # Nor does what is cut off tell which ids come first.
    (first, _) = desk.read("bars.series", {"ids": ids}, asOf="2026-03-03", mask="w1", limit=2)
    assert first["entityId"] == min(mask_id("mask-key", "w1", id) for id in ids)


def test_coverage_before_the_first_prices(desk):
    desk.put_listings("2026-01-02", LISTED, at="12:00")
    desk.load()
    desk.run()
    (row,) = desk.read("ingest.coverage")
    assert row["note"].startswith("Listings have been collected since 2026-01-02; no prices have been downloaded yet. ")


def test_coverage_without_listings(apple):
    (row,) = apple.read("ingest.coverage")
    assert (row["assets"], row["unknown"], row["listedInFiles"], row["listingsSince"]) == (1, 1, 0, None)
    assert "No listings file has been loaded" in row["note"]
    assert [r["survivorsOnly"] for r in apple.read("ingest.coverage", {"by": "year"})] == [True]


@pytest.mark.parametrize(("first_file", "survivors"), [("2026-01-02", [True, False]), ("2026-01-05", [True, True])])
def test_survivors_only_until_the_first_listings(desk, first_file, survivors):
    desk.put_listings(first_file, LISTED, at="12:00")
    desk.put_bars(evening("2026-01-02"), ("ZIM", A, chart("ZIM", [(str(d), 5.0, 1) for d in HISTORY[:3]])))
    desk.load()
    desk.run()
    assert [r["survivorsOnly"] for r in desk.read("ingest.coverage", {"by": "year"})] == survivors


def test_first_trading_week():
    # 2026 began on a Thursday, 2027 begins on a Friday: its first session is Monday the 4th.
    assert [_first_week_end(y) for y in (2026, 2027)] == [date(2026, 1, 4), date(2027, 1, 10)]


def test_status_and_last_fetch(tmp_path):
    """Both come from the live catalog of a running service."""
    s = Service(tmp_path)
    s.ingest("first", symbols=["ZIM", "NOPE"])
    body = json.loads((FIXTURES / "run-request.json").read_text())
    assert s.http("POST", "/runs", body).status_code == 200 and s.app.state.runs.wait_idle(10)

    def read(name, params, **more):
        res = s.http("POST", "/read", {"name": name, "owner": OWNER, "params": params, **more})
        assert res.status_code == 200, res.text
        return res.json()["rows"]

    second, _ = s.ingest("second", sources=["drivers"])
    rows = read("ingest.status", {})
    assert [(r["key"], r["source"]) for r in rows] == [
        ("second", "drivers"), ("first", "listings"), ("first", "drivers"), ("first", "bars"), ("first", "companies"),
    ]  # fmt: skip
    assert list(rows[0]) == [
        "ingestId", "key", "status", "requestedAt", "startedAt", "finishedAt", "source", "sourceStatus",
        "sourceStartedAt", "sourceFinishedAt", "message", "requested", "fetched", "failed", "rows",
    ]  # fmt: skip
    assert (rows[0]["ingestId"], rows[0]["status"], rows[0]["sourceStatus"]) == (second.ingest_id, "done", "done")
    assert "NOPE" in rows[3]["message"] and (rows[3]["requested"], rows[3]["failed"]) == (2, 1)
    assert (rows[4]["sourceStatus"], rows[4]["status"]) == ("unconfigured", "done")
    # asOf does not turn it into the past.
    assert read("ingest.status", {"last": 1}, asOf="2020-01-01") == rows[:1]

    ids = [dict(s.cat("SELECT symbol, entity_id FROM listing_state"))["ZIM"]]
    (asset,) = read("ingest.coverage", {"by": "asset", "ids": ids})
    assert (asset["lastFetchStatus"], asset["lastFetchAt"][:10], asset["lastFetchError"]) == ("ok", "2026-03-03", None)
    # Only the last attempt is kept: for a day before it there is nothing to say.
    (asset,) = read("ingest.coverage", {"by": "asset", "ids": ids}, asOf="2026-03-02")
    assert (asset["lastFetchStatus"], asset["lastFetchAt"]) == (None, None) and asset["sessions"] > 0
    s.close()


# -- which market data a run reads -----------------------------------------------------------


def all_answers(desk, run, ids):
    return [desk.read(name, params, runId=run.run_id, asOf="2026-04-30") for name, params in every_read(ids)]


def test_a_run_keeps_its_answers(desk):
    feed = Feed(desk)
    half = GRID.index(D("2026-04-01"))
    for day in GRID[:half]:
        feed.day(day)
    run = desk.run()
    ids = [A, desk.ids()["GONE"]]
    before = all_answers(desk, run, ids)
    sql = "SELECT * FROM mkt.{} ORDER BY ALL"
    tables = ("bars", "bar_revisions", "corporate_actions", "driver_values", "series")
    seen = [desk.query(sql.format(t)) for t in tables]
    assert all(seen)
    for day in GRID[half:]:
        feed.day(day)
    later = desk.run()
    assert all_answers(desk, run, ids) == before
    assert [desk.query(sql.format(t), run_id=run.run_id) for t in tables] == seen
    after = all_answers(desk, later, ids)
    assert after != before
    desk.loader.rebuild()
    assert all_answers(desk, run, ids) == before and all_answers(desk, later, ids) == after
    # An authored run reads what its base read.
    authored = desk.run(scope="authored", baseRunId=run.run_id)
    assert desk.read("bars.series", {"ids": [A]}, runId=authored.run_id) == desk.read(
        "bars.series", {"ids": [A]}, runId=run.run_id
    )


MARKET_READS = [
    ("bars.series", {"ids": [A]}),
    ("actions.list", {"ids": [A]}),
    ("drivers.series", {"ids": [A]}),
    ("ingest.coverage", {}),
]


@pytest.mark.parametrize("foundation", [False, True])
def test_a_run_without_market_data(desk, foundation):
    run = desk.run()
    if foundation:  # its run file is from before the column
        path = run_file(desk.root, run.run_id)
        path.chmod(0o644)
        with duckdb.connect(str(path)) as con:
            con.execute("ALTER TABLE run_info DROP COLUMN market_seq")
    desk.put_bars(evening("2020-09-01"), ("AAPL", A, APPLE))
    desk.load()  # too late for that run
    for name, params in MARKET_READS:
        assert desk.refused(name, params) == ("no_market_data", False, 422)
    with pytest.raises(ReadError, match="Start a new full run"):
        desk.read("bars.series", {"ids": [A]})
    assert desk.read("ingest.status") == []
    assert desk.read("entity.attrs", {"ids": [A]}) == []
    for table in ("bars", "bar_revisions", "corporate_actions", "driver_values", "series"):
        assert desk.query(f"SELECT * FROM mkt.{table}") == []


def test_a_store_being_rebuilt_is_not_permanent(apple):
    apple.put_gscpi("2020-09-02", [("31-Jan-2020", 1.0)])
    apple.load()
    apple.run()  # reads item 2
    shutil.rmtree(apple.market.directory)
    for _ in range(2):  # without a generation, then with one that is too old
        assert apple.refused("bars.series", {"ids": [A]}) == ("read_failed", False, 503)
        with pytest.raises(ReadError) as e:
            apple.query("SELECT 1")
        assert (e.value.code, e.value.permanent, e.value.status) == ("read_failed", False, 503)
        apple.load(seq_limit=1)
    apple.load()
    assert len(apple.read("bars.series", {"ids": [A]})) == 4


def test_a_generation_replaced_while_it_is_looked_up(apple, monkeypatch):
    current, stale = MarketStore.current, []

    def replaced_after_the_look(self):
        found = current(self)
        if not stale:
            stale.append(found)
            for i in range(2):  # the store keeps two
                apple.put_gscpi(f"2020-09-0{i + 2}", [("31-Jan-2020", float(i))])
                apple.load()
            assert not found.path.exists()
        return found

    monkeypatch.setattr(reads_mod.MarketStore, "current", replaced_after_the_look)
    assert len(apple.read("bars.series", {"ids": [A]})) == 4 and stale


def test_a_generation_that_cannot_be_opened(apple):
    path = apple.market.current().path
    path.chmod(0o644)
    path.write_bytes(b"not a duckdb file" * 100)
    assert apple.refused("bars.series", {"ids": [A]}) == ("read_failed", False, 503)


# -- ad-hoc SQL ------------------------------------------------------------------------------


def test_query_sees_every_version(full):
    sql = "SELECT close, known_on FROM mkt.{} WHERE entity_id = '" + A + "' AND date = '2026-03-20' ORDER BY known_on"
    assert full.query(sql.format("bars")) == [[42.0, "2026-04-08"]]
    versions = [[41.25, "2026-03-20"], [41.75, "2026-03-30"], [42.0, "2026-04-08"]]
    assert full.query(sql.format("bar_revisions")) == versions
    assert full.query("SELECT DISTINCT date FROM mkt.bar_revisions") == [["2026-03-20"]]
    assert full.query("SELECT known_on, voided FROM mkt.corporate_actions WHERE ex_date = '2026-03-27' ORDER BY 1") == [
        ["2026-03-27", False],
        ["2026-04-15", True],
    ]
    assert full.query("SELECT DISTINCT known_on FROM mkt.driver_values ORDER BY 1") == [["2026-03-24"], ["2026-04-08"]]


@pytest.mark.parametrize("day", ["2026-03-29", "2026-03-30", "2026-04-08"])
def test_the_documented_sql_for_a_day_answers_as_the_reads_do(full, day):
    """The recipes of the contract and of ``market.query``'s description."""
    bars = full.query(
        f"""
        SELECT date, close FROM (SELECT * FROM mkt.bars UNION ALL SELECT * FROM mkt.bar_revisions)
        WHERE entity_id = '{A}' AND known_on <= '{day}'
        QUALIFY row_number() OVER (PARTITION BY entity_id, date ORDER BY known_on DESC, src_seq DESC) = 1
        ORDER BY date
        """
    )
    read = full.read("bars.series", {"ids": [A], "adjust": "none"}, asOf=day)
    assert bars == [[r["date"], r["close"]] for r in read]
    actions = full.query(
        f"""
        SELECT ex_date, kind FROM (
            SELECT * FROM mkt.corporate_actions WHERE entity_id = '{A}' AND known_on <= '{day}'
            QUALIFY row_number() OVER (PARTITION BY entity_id, ex_date, kind ORDER BY known_on DESC, src_seq DESC) = 1
        ) WHERE NOT voided ORDER BY ALL
        """
    )
    assert actions == [[r["exDate"], r["kind"]] for r in full.read("actions.list", {"ids": [A]}, asOf=day)]


def test_query_refuses_mask_before_opening_anything(apple, monkeypatch):
    def opened(*args):
        raise AssertionError("a run was opened")

    monkeypatch.setattr(query_mod, "open_run_view", opened)
    with pytest.raises(ReadError) as e:
        apple.query("SELECT * FROM mkt.bars", mask="w1")
    assert (e.value.code, e.value.permanent) == ("query_not_in_replay", True)


REFUSED_SQL = [
    "SELECT * FROM mkt_file.bars",
    'SELECT * FROM "MKT_FILE".main.bars',
    "SELECT max(date) FROM query_table('mkt' || '_file.bars')",
    "SELECT * FROM query('SELECT max(date) FROM mkt' || '_file.bars')",
    "SELECT * FROM pragma_storage_info('mkt' || '_file.bars')",
    "SELECT (SELECT max(estimated_size) FROM duckdb_tables()) AS n",
    "SELECT path FROM duckdb_databases()",
    "SELECT * FROM duckdb_tables",
    "SELECT * FROM information_schema.tables",
    "SELECT * FROM pg_catalog.pg_tables",
    "WITH duckdb_tables AS (SELECT 1) SELECT * FROM duckdb_tables",
    "WITH d AS (FROM duckdb_databases()) SELECT * FROM d",
    "SHOW ALL TABLES",
    "SELECT * FROM runs",
    "SELECT * FROM '/etc/passwd'",
]


@pytest.mark.parametrize("sql", REFUSED_SQL)
def test_query_reads_only_the_runs_tables(apple, sql):
    with pytest.raises(ReadError) as e:
        apple.query(sql)
    assert (e.value.code, e.value.permanent) == ("query_refused", True)


@pytest.mark.parametrize(
    "sql",
    [
        "SELECT count(*) FROM mkt.bars",
        "SELECT count(*) FROM memory.mkt.bars b JOIN run.main.run_info i ON true LEFT JOIN cat.aliases ON true",
        "WITH RECURSIVE n AS (SELECT 1 AS i UNION ALL SELECT i + 1 FROM n WHERE i < 4), "
        "b AS (FROM mkt.bars) SELECT (SELECT max(i) FROM N) FROM b LIMIT 1",
        "SELECT count(*) FROM (SUMMARIZE mkt.bars) WHERE column_name <= 'known_on' AND column_name <> 'high'",
        "SELECT count(*) FROM range(4) t(i), LATERAL (SELECT unnest([i]))",
        "SELECT count(*) FROM (PIVOT mkt.bars ON entity_id IN ('e_a') USING sum(close) GROUP BY date)",
    ],
)
def test_query_allows_plain_sql_over_them(apple, sql):
    assert apple.query(sql) == [[4]]


def test_nothing_later_than_the_run_is_in_reach_of_a_query(desk):
    """Neither rows nor statistics: also when two newer generations have replaced the run's own."""
    late = [("2020-09-01", 134.18, 1), ("2020-09-02", 131.4, 2), ("2020-09-03", 120.0, 3)]
    splits = {"splits": [("2020-08-31", 4, 1)], "dividends": [("2020-08-07", 0.82)]}
    runs = []
    for i in range(4):
        desk.put_bars(evening(f"2020-09-0{i + 1}"), ("AAPL", A, chart("AAPL", APPLE_BARS + late[:i], **splits)))
        desk.load()
        runs.append(desk.run())
    for i, run in enumerate(runs):
        for sql in (
            "SELECT max(date) FROM mkt.bars",
            "SELECT stats(date).max FROM mkt.bars LIMIT 1",
            "SELECT max FROM (SUMMARIZE mkt.bars) WHERE column_name = 'date'",
        ):
            assert desk.query(sql, run_id=run.run_id)[0][0][:10] == (["2020-08-31"] + [b[0] for b in late])[i], sql
        assert (
            desk.read("bars.series", {"ids": [A]}, runId=run.run_id)[-1]["date"]
            == [*["2020-08-31"], *[b[0] for b in late]][i]
        )
    assert len(list((desk.market.directory / "cut").iterdir())) == 2
    desk.loader.rebuild()
    assert not (desk.market.directory / "cut").exists()
    assert desk.query("SELECT max(date) FROM mkt.bars", run_id=runs[0].run_id) == [["2020-08-31"]]


def test_a_query_cannot_fill_the_disk(apple):
    with pytest.raises(ReadError, match="(?i)temp"):
        apple.query(
            "SELECT max(x) FROM (SELECT h - lag(h) OVER (ORDER BY h) AS x FROM "
            "(SELECT hash(range)::HUGEINT AS h FROM range(120000000)))",
            timeout_ms=30000,
        )
