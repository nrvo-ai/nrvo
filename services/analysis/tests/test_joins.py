"""Joined assets: an alias counts from the day it was known, and two ids then have one history."""

from datetime import date, datetime, timedelta

import duckdb
import httpx
import pytest
from fake_sources import OTHER, Service, weekdays
from market_items import D, chart
from test_reads_market import Desk, evening, every_read

from analysis.ingest import load
from analysis.joins import windows
from analysis.reads import mask_id
from analysis.store.catalog import Catalog, live_ids_sql
from analysis.store.decisions import NotDecided, undo
from analysis.store.tables import cat_file

SINCE, KNOWN = "2026-03-06", "2026-03-12"
FB, META = ("FACE", "Facebook, Inc."), ("META", "Meta Platforms, Inc.")
FILE_DAYS = [str(d) for d in weekdays(D("2026-03-16"), 11)]  # from Monday 2026-03-02 on
# The old id's bars stop one session before its last day in the files: that day is left to the new one.
OLD_DAYS = [str(d) for d in weekdays(D("2026-03-04"), 20)]
EARLY = "2026-01-05"  # the source has one bar from before the old id's first
NEW_DAYS = [EARLY, *OLD_DAYS[-3:], "2026-03-05", *(d for d in FILE_DAYS if d >= SINCE)]


def alias(desk, old, new, since=SINCE, known=KNOWN):
    desk.catalog.add_alias(old, new, D(since), evening(known))


@pytest.fixture
def desk(tmp_path):
    """FACE leaves the files on the day META comes, with a split of 2:1 on that day. Not joined yet."""
    d = Desk(tmp_path / "desk")
    for day in FILE_DAYS:
        d.put_listings(day, [FB if day < SINCE else META], at="12:00")
        d.load()
    d.old = d.cat("SELECT entity_id FROM entity_attrs WHERE attr = 'ticker' AND value = 'FACE'")[0][0]
    d.new = d.ids()["META"]
    old = chart("FACE", [(day, 100.0 + i, 1000) for i, day in enumerate(OLD_DAYS)], dividends=[(OLD_DAYS[-1], 1.0)])
    d.put_bars(evening("2026-03-05"), ("FACE", d.old, old))
    d.put_bars(evening("2026-03-16"), ("META", d.new, new_bars(NEW_DAYS)))
    d.load()
    yield d
    d.close()


def new_bars(days):
    closes = [(day, (60.0 if day >= SINCE else 130.0) + i, 3000) for i, day in enumerate(days)]
    return chart("META", closes, splits=[(SINCE, 2, 1)])


def series(desk, id, **params):
    more = {k: params.pop(k) for k in ("asOf", "mask", "runId") if k in params}
    return desk.read("bars.series", {"ids": [id], "adjust": "none", **params}, **more)


# -- which aliases count, and whose days are whose -----------------------------------------------


def test_chains_are_flattened_and_circles_lead_to_nobody(tmp_path):
    cat = Catalog(tmp_path / "c.duckdb")
    a, b, c, x, y, z = (cat.add_entity("asset", []) for _ in range(6))
    for old, new, known in ((a, b, "2026-01-05"), (b, c, "2026-01-07"), (x, y, "2026-01-05"), (y, x, "2026-01-07")):
        cat.add_alias(old, new, D("2026-01-02"), evening(known))
    cat.add_alias(z, x, D("2026-01-02"), evening("2026-01-05"))
    assert cat.live_ids(D("2026-01-04")) == {}
    assert cat.live_ids(D("2026-01-06")) == {a: b, x: y, z: y}
    assert cat.live_ids(D("2026-01-07")) == {a: c, b: c, x: None, y: None, z: None}
    on = lambda id, day: cat.resolve(id, D(day))  # noqa: E731
    assert [on(a, d) for d in ("2026-01-04", "2026-01-05", "2026-01-07")] == [a, b, c]
    assert (on(z, "2026-01-07"), cat.resolve(a), cat.resolve("e_unknown")) == (None, c, None)
    assert sorted(cat.listed_as_of(D("2026-01-07"))) == []
    cat.close()


def test_an_alias_says_when_it_was_known(tmp_path):
    cat = Catalog(tmp_path / "c.duckdb")
    a, b, c = (cat.add_entity("asset", []) for _ in range(3))
    cat.add_alias(a, b)
    cat.add_alias(b, c, D("2026-03-06"), datetime.fromisoformat("2026-03-12T23:30:00-04:00"))
    first, second = cat.cursor().execute("SELECT * FROM aliases ORDER BY n").fetchall()
    n, old, new, decision, since, note, known_at = first
    assert (n, old, new, decision, since, note) == (1, a, b, "joined", known_at.date(), None)
    assert second == (2, b, c, "joined", D("2026-03-06"), None, datetime(2026, 3, 13, 3, 30))
    cat.close()


def test_whose_days_are_whose():
    day = lambda n: date(2026, 1, n)  # noqa: E731
    spans = {"a": (day(5), day(10)), "b": (day(8), day(20)), "live": (date.min, date.max)}
    first, rest = ("live", date.min, day(4)), ("live", day(21), date.max)
    # A chain: b's days are those that a left, and the last one has what is outside of both.
    for olds in ({"live": ["b"], "b": ["a"]}, {"live": ["a", "b"]}):
        parts = sorted(windows("live", olds, spans), key=lambda w: w[1])
        assert parts == [first, ("a", day(5), day(10)), ("b", day(11), day(20)), rest]
    # Days between the two belong to the one that came next in the chain, as before the second join.
    apart = {**spans, "b": (day(15), day(20))}
    assert ("b", day(11), day(20)) in windows("live", {"live": ["b"], "b": ["a"]}, apart)
    assert windows("live", {"live": ["a"]}, {"live": spans["live"]}) == [("live", date.min, date.max)]


# -- one history -----------------------------------------------------------------------------


def test_a_joined_history(desk):
    alias(desk, desk.old, desk.new)
    desk.run()
    rows = series(desk, desk.new)
    expected = [
        (EARLY, 130.0, True),  # before the old id's first bar
        *((d, 100.0 + i, False) for i, d in enumerate(OLD_DAYS)),
        ("2026-03-05", 134.0, True),
        *((d, 65.0 + i, False) for i, d in enumerate(NEW_DAYS[5:])),
    ]
    assert [(r["date"], r["close"], r["beforeListing"]) for r in rows] == expected
    assert series(desk, desk.old) == [{**r, "entityId": desk.old} for r in rows]
    actions = desk.read("actions.list", {"ids": [desk.old]})
    assert [(r["exDate"], r["kind"], r["beforeListing"]) for r in actions] == [
        (OLD_DAYS[-1], "dividend", False), (SINCE, "split", False),
    ]  # fmt: skip
    assert desk.read("bars.series", {"ids": [desk.old, desk.new], "last": 1, "adjust": "none"}) == sorted(
        [rows[-1], {**rows[-1], "entityId": desk.old}], key=lambda r: r["entityId"]
    )

    masked = series(desk, desk.old, asOf="2026-03-16", mask="w1")
    assert masked == [{**r, "entityId": mask_id("mask-key", "w1", desk.old)} for r in rows if not r["beforeListing"]]


def test_adjusting_across_the_join(desk):
    """The split came on the new id's first day, and it is the old id's bars that it changes."""
    alias(desk, desk.old, desk.new)
    desk.run()
    split, full = ({r["date"]: r for r in series(desk, desk.old, adjust=a)} for a in ("split", "full"))
    paid, before = OLD_DAYS[-1], OLD_DAYS[-2]
    assert (split[before]["close"], split[before]["volume"], split[SINCE]["close"]) == (59.0, 2000, 65.0)
    assert (full[paid]["close"], full[before]["close"]) == (59.5, pytest.approx(59.0 * (1 - 1 / 118)))


@pytest.mark.parametrize(
    ("interval", "period", "expected"),
    [
        ("1w", "2026-03-02", ("2026-03-02", "2026-03-06", 5, True, 58.5, 65.0, True)),
        ("1w", "2026-02-23", ("2026-02-23", "2026-02-27", 5, True, 56.0, 58.0, False)),
        ("1mo", "2026-03-01", ("2026-03-02", "2026-03-16", 11, False, 58.5, 71.0, True)),
    ],
)
def test_weeks_and_months_go_over_the_join(desk, interval, period, expected):
    """One week with days of both ids. It has a day from before the new one's listing, so it says so."""
    alias(desk, desk.old, desk.new)
    desk.run()
    (row,) = series(desk, desk.old, interval=interval, adjust="split", **{"from": period, "to": period})
    first = series(desk, desk.old, adjust="split", **{"from": expected[0], "last": 2000})[0]
    assert first["date"] == expected[0]
    got = (first["date"], *(row[k] for k in ("through", "sessions", "complete", "open", "close", "beforeListing")))
    assert got == expected
    masked = series(desk, desk.old, interval=interval, asOf="2026-03-16", mask="w1", **{"from": period, "to": period})
    assert masked[0]["sessions"] == expected[2] - expected[-1] and not masked[0]["beforeListing"]


def test_a_chain_of_three(desk):
    """The asset is renamed once more: each change of id leaves the days before it as they were."""
    for day in ("2026-03-17", "2026-03-18", "2026-03-19", "2026-03-20", "2026-03-23"):
        desk.put_listings(day, [("NEXT", "Next Platforms Corp")], at="12:00")
        desk.load()
    last = desk.ids()["NEXT"]
    bars = [("2025-12-01", 900.0, 9), ("2026-03-05", 901.0, 9), ("2026-03-17", 80.0, 9), ("2026-03-18", 81.0, 9)]
    desk.put_bars(evening("2026-03-18"), ("NEXT", last, chart("NEXT", bars)))
    desk.load()
    alias(desk, desk.old, desk.new)
    desk.run()
    two = series(desk, desk.new)
    alias(desk, desk.new, last, "2026-03-17", "2026-03-23")
    desk.run()
    rows = series(desk, desk.old)
    assert rows == [{**r, "entityId": desk.old} for r in series(desk, desk.new)]
    assert rows == [{**r, "entityId": desk.old} for r in series(desk, last)]
    assert [{**r, "entityId": desk.new} for r in rows[1:-2]] == two
    assert [(r["close"], r["beforeListing"]) for r in (rows[0], *rows[-2:])] == [
        (900.0, True), (80.0, False), (81.0, False),
    ]  # fmt: skip
    assert series(desk, desk.new, asOf="2026-03-17") == two
    (row,) = desk.read("ingest.coverage", {"by": "asset", "ids": [desk.old]})
    assert (row["sessions"], row["barsBeforeListing"]) == (len(rows), 3)


@pytest.mark.parametrize("without", ["old", "new"])
def test_one_of_the_two_has_no_bars(tmp_path, without):
    d = Desk(tmp_path)
    a, b = d.catalog.add_entity("asset", []), d.catalog.add_entity("asset", [])
    d.put_bars(evening("2026-03-16"), ("X", b if without == "old" else a, chart("X", [("2026-03-03", 1.0, 5)])))
    d.load()
    alias(d, a, b)
    d.run()
    assert [len(series(d, id)) for id in (a, b)] == [1, 1]
    (row,) = d.read("ingest.coverage", {"by": "asset", "ids": [a]})
    assert (row["entityId"], row["sessions"]) == (a, 1)
    assert d.read("ingest.coverage")[0]["assets"] == 1
    d.close()


# -- point in time ---------------------------------------------------------------------------


def reads_of(desk):
    yield from every_read([desk.old, desk.new])
    yield "entity.attrs", {"ids": [desk.old, desk.new]}


def test_a_join_changes_nothing_before_it_was_known(desk):
    """The answers of a run made after the join against those of one made before it, day by day."""
    before = desk.run().run_id
    alias(desk, desk.old, desk.new)
    after = desk.run().run_id
    changed = set()
    for day in FILE_DAYS:
        for name, params in reads_of(desk):
            for mask in (None,) if name == "ingest.coverage" else (None, "w1"):
                then, now = (desk.read(name, params, asOf=day, mask=mask, runId=r) for r in (before, after))
                if day < KNOWN:
                    assert now == then, (day, name, params, mask)
                elif now != then:
                    changed.add(name)
    assert changed == {"bars.series", "actions.list", "ingest.coverage", "entity.attrs"}


def test_later_items_change_no_day_of_a_joined_history(desk):
    alias(desk, desk.old, desk.new)
    first = desk.run().run_id
    for day in ("2026-03-17", "2026-03-18"):
        desk.put_listings(day, [META], at="12:00")
    desk.put_bars(evening("2026-03-18"), ("META", desk.new, new_bars([*NEW_DAYS, "2026-03-17", "2026-03-18"])))
    desk.load()
    later = desk.run().run_id
    for day in ("2026-03-04", "2026-03-11", KNOWN, "2026-03-13", "2026-03-16"):
        for name, params in reads_of(desk):
            answers = [desk.read(name, params, asOf=day, runId=r) for r in (first, later)]
            assert answers[0] == answers[1], (day, name, params)
    assert len(series(desk, desk.old, runId=later)) == len(series(desk, desk.old, runId=first)) + 2


def test_a_run_frozen_before_aliases_had_days(desk):
    """Its file stays as it is, and reads and SQL see today's columns."""
    run = desk.run().run_id
    path = cat_file(desk.settings.data_dir, run)
    path.chmod(0o644)
    with duckdb.connect(str(path)) as con:
        con.execute('DROP TABLE aliases; CREATE TABLE aliases (old_id VARCHAR, new_id VARCHAR, "at" TIMESTAMP)')
        con.execute("INSERT INTO aliases VALUES (?, ?, TIMESTAMP '2026-03-12 10:00:00')", [desk.old, desk.new])
    path.chmod(0o444)
    rows = series(desk, desk.old)
    assert rows and rows == [{**r, "entityId": desk.old} for r in series(desk, desk.new)]
    assert series(desk, desk.old, asOf="2026-03-11") != series(desk, desk.new, asOf="2026-03-11")
    assert desk.query("SELECT * FROM cat.aliases") == [
        [1, desk.old, desk.new, "joined", KNOWN, None, "2026-03-12T10:00:00"]
    ]
    assert desk.query("SELECT count(*) > 0 FROM cat.entity_attrs WHERE known_basis = 'published'") == [[True]]


def test_sql_can_join_what_mkt_does_not(desk):
    """As the contract says: mkt.* has each id's own rows."""
    alias(desk, desk.old, desk.new)
    desk.run()
    assert desk.query(f"SELECT count(*) FROM mkt.bars WHERE entity_id = '{desk.old}'") == [[len(OLD_DAYS)]]
    joined = f"""
        WITH a AS (SELECT * FROM (
            SELECT * FROM cat.aliases WHERE decision <> 'rejected' AND known_at::date <= DATE '{KNOWN}'
            QUALIFY row_number() OVER (PARTITION BY old_id ORDER BY n DESC) = 1) WHERE decision = 'joined')
        SELECT coalesce(a.new_id, b.entity_id) AS entity_id, b.* EXCLUDE (entity_id)
        FROM mkt.bars b LEFT JOIN a ON a.old_id = b.entity_id
        WHERE (a.since IS NULL OR b.date < a.since)
            AND NOT EXISTS (SELECT 1 FROM a n WHERE n.new_id = b.entity_id AND b.date < n.since)
        ORDER BY b.date"""
    assert [r[:2] for r in desk.query(joined)] == [[desk.new, d] for d in [*OLD_DAYS, *NEW_DAYS[5:]]]


# -- coverage --------------------------------------------------------------------------------


def test_coverage_of_a_joined_asset(desk):
    run = desk.run().run_id
    (apart,) = desk.read("ingest.coverage", runId=run)
    assert [apart[k] for k in ("assets", "listed", "delisted", "barsBeforeListing")] == [2, 1, 1, 1]
    alias(desk, desk.old, desk.new)
    desk.run()
    (row,) = desk.read("ingest.coverage")
    n = len(series(desk, desk.new))
    assert [row[k] for k in ("assets", "listed", "delisted", "unknown", "delistedWithoutBars")] == [1, 1, 0, 0, 0]
    assert (row["bars"], row["barsBeforeListing"], row["symbolsReused"]) == (n, 1, 0)
    assert (row["firstBar"], row["lastBar"], row["listedInFiles"]) == (EARLY, FILE_DAYS[-1], apart["listedInFiles"])
    (year,) = desk.read("ingest.coverage", {"by": "year"})
    assert (year["assets"], year["delisted"], year["delistedWithoutBars"]) == (1, 0, 0)
    both = desk.read("ingest.coverage", {"by": "asset", "ids": [desk.old, desk.new]})
    assert [{**r, "entityId": None} for r in both[:1]] == [{**r, "entityId": None} for r in both[1:]]
    (asset, _) = both
    expected = {
        "firstBar": EARLY, "lastBar": FILE_DAYS[-1], "sessions": n, "missingSessions": 0, "status": "listed",
        "listedSince": None,  # the old id was in the first file
        "barsBeforeListing": 2, "actionsInDoubt": 0, "symbolSince": None, "formerHolder": None, "nextHolder": None,
    }  # fmt: skip
    assert {k: asset[k] for k in expected} == expected


def test_a_merged_id_is_no_company_without_bars(tmp_path):
    d = Desk(tmp_path)
    for day in FILE_DAYS:
        d.put_listings(day, [("OTH", "Other Corp"), FB if day < SINCE else META], at="12:00")
        d.load()
    old = d.cat("SELECT entity_id FROM listing_state WHERE symbol = 'FACE'")[0][0]
    d.put_bars(evening("2026-03-16"), ("OTH", d.ids()["OTH"], chart("OTH", [("2026-03-03", 1.0, 5)])))
    d.load()
    d.run()
    assert d.read("ingest.coverage")[0]["delistedWithoutBars"] == 1
    assert old not in d.catalog.listed_as_of(D("2026-03-16"))
    alias(d, old, d.ids()["META"])
    d.run()
    assert d.read("ingest.coverage")[0]["delistedWithoutBars"] == 0
    assert d.read("ingest.coverage", {"by": "year"})[0]["delistedWithoutBars"] == 0
    assert d.read("ingest.coverage", asOf="2026-03-11")[0]["delistedWithoutBars"] == 0  # four file days away
    d.close()


def test_holders_of_a_symbol_are_live_ids(tmp_path):
    """SYM passes from A to B (one company, B under a new name), then to C."""
    d = Desk(tmp_path)
    ids = []
    for day, name in zip(FILE_DAYS, ("Alpha Inc", "Beta Corp", "Gamma Corp"), strict=False):
        d.put_listings(day, [("SYM", name)], at="12:00")
        d.load()
        ids.append(d.ids()["SYM"])
    a, b, c = ids

    def holders():
        rows = {r["entityId"]: r for r in d.read("ingest.coverage", {"by": "asset", "ids": ids})}
        return [(rows[i]["symbolSince"], rows[i]["formerHolder"], rows[i]["nextHolder"]) for i in ids]

    d.run()
    assert holders() == [(None, None, b), (FILE_DAYS[1], a, c), (FILE_DAYS[2], b, None)]
    alias(d, a, b, FILE_DAYS[1])
    d.run()
    assert holders() == [(None, None, c), (None, None, c), (FILE_DAYS[2], b, None)]
    assert load.handovers(d.catalog, [b, c], D("2026-03-20")) == {c: {"since": FILE_DAYS[2], "from": [b]}}
    alias(d, b, c, FILE_DAYS[2])
    d.run()
    assert holders() == [(None, None, None)] * 3
    assert load.handovers(d.catalog, ids, D("2026-03-20")) == {}
    d.close()


# -- entities --------------------------------------------------------------------------------


def test_attributes_lookup_and_search(desk):
    alias(desk, desk.old, desk.new)
    desk.run()
    old, new = (desk.read("entity.attrs", {"ids": [i]}, asOf=KNOWN) for i in (desk.old, desk.new))
    assert old and old == [{**r, "entityId": desk.old} for r in new]
    assert {r["attr"]: r["value"] for r in old}["ticker"] == "META"
    earlier = {r["attr"]: r["value"] for r in desk.read("entity.attrs", {"ids": [desk.old]}, asOf="2026-03-11")}
    assert earlier["ticker"] == "FACE"

    cat = desk.catalog
    hits = lambda q, day: [(h.id, h.ticker, h.name, h.score) for h in cat.search(q, D(day))]  # noqa: E731
    live = (desk.new, *META)
    assert hits("facebook", "2026-03-11") == [(desk.old, *FB, 2)]
    assert hits("facebook", KNOWN) == [(*live, 2)]
    assert hits("meta", KNOWN) == [(*live, 3)]
    assert hits("inc.", KNOWN).count((*live, 1)) == 1  # in both names, shown once
    shown = lambda day: [(h.id, h.ticker, h.score) for h in cat.lookup([desk.old, "e_x", desk.new], D(day))]  # noqa: E731
    assert shown(KNOWN) == [(desk.new, "META", 0)] * 2
    assert shown("2026-03-11") == [(desk.old, "FACE", 0), (desk.new, "META", 0)]
    listed = cat.listed_as_of(D(KNOWN))
    assert desk.new in listed and desk.old not in listed


def test_the_ticker_of_a_merged_seed_finds_the_live_one(tmp_path):
    cat = Catalog(tmp_path / "c.duckdb")
    make = lambda t, n: cat.add_entity(  # noqa: E731
        "asset", [{"attr": a, "value": v, "valid_from": "2020-01-01"} for a, v in (("ticker", t), ("name", n))]
    )
    old, new = make(*FB), make(*META)
    cat.add_alias(old, new)
    assert [(h.id, h.ticker, h.score) for h in cat.search("face", None)] == [(new, "META", 3)]
    cat.close()


# -- ingest ----------------------------------------------------------------------------------


def test_the_nightly_goes_on_with_the_live_id(tmp_path):
    s = Service(tmp_path)
    s.listed = [*OTHER, FB]
    s.ingest("k", symbols=["FACE"])
    s.listed = [*OTHER, META]
    s.now += timedelta(days=1)
    s.ingest("n1")
    assert s.asked()[-1] == "FACE"  # nothing says yet that META is the same company
    ids = {symbol: id for id, symbol in s.cat("SELECT entity_id, symbol FROM listing_state")}
    since = s.now.date()
    for day in (since + timedelta(days=d) for d in (1, 2, 5, 6)):
        s.now = s.now.replace(day=day.day)
        s.ingest(f"gone{day.day}")  # the last is the fifth file day without FACE
    s.app.state.catalog.add_alias(ids["FACE"], ids["META"], since, s.now)
    s.instead["META"] = httpx.Response(500)
    s.now += timedelta(days=1)
    s.ingest("n2")
    assert s.asked()[-1] == "META" and "META" not in s.stored()
    del s.instead["META"]
    s.now += timedelta(days=1)
    s.ingest("n3")
    assert s.stored()["META"] == 30
    s.close()


def test_a_merged_seed_is_not_adopted(desk):
    seed = desk.catalog.add_entity(
        "asset", [{"attr": a, "value": v, "valid_from": "2020-01-01"} for a, v in (("ticker", "NEW"), ("name", "New"))]
    )
    desk.catalog.add_alias(seed, desk.new)
    item = desk.put_listings("2026-03-17", [META, ("NEW", "New Corp")])
    assert item.meta["adopt"] == {}


def test_a_rebuild_leaves_the_decisions_alone(desk):
    alias(desk, desk.old, desk.new)
    undo(desk.catalog, desk.old, desk.new, now=evening("2026-03-13"))
    desk.confirm(desk.old, desk.new, since=D(SINCE), anyway=True, now=evening("2026-03-16"), note="press release")
    mine, yours = desk.catalog.add_entity("asset", []), desk.catalog.add_entity("asset", [])
    desk.catalog.add_alias(mine, yours)
    desk.run()
    before, rows, history = desk.dump(), desk.cat("SELECT * FROM aliases ORDER BY n"), series(desk, desk.old)
    assert [r[3] for r in rows] == ["joined", "undone", "joined", "joined"]
    desk.loader.rebuild()
    assert desk.dump() == before and desk.cat("SELECT * FROM aliases ORDER BY n") == rows
    desk.run()
    assert series(desk, desk.old) == history


# -- undone, and listed again ----------------------------------------------------------------


def test_an_undone_join_counts_until_it_was_undone(desk):
    """Also one that an operator added without a proposal; and the pair can be joined again."""
    desk.run()
    apart = {d: every(desk, d) for d in ("2026-03-11", "2026-03-13")}
    alias(desk, desk.old, desk.new)
    desk.run()
    joined = every(desk, "2026-03-12")
    assert joined != every(desk, "2026-03-11") == apart["2026-03-11"]
    undo(desk.catalog, desk.old, desk.new, now=evening("2026-03-13"))
    desk.run()
    assert every(desk, "2026-03-12") == joined
    assert {d: every(desk, d) for d in apart} == apart
    desk.confirm(desk.old, desk.new, since=D(SINCE), anyway=True, now=evening("2026-03-16"))
    desk.run()
    assert every(desk, "2026-03-12") == joined and every(desk, "2026-03-13") == apart["2026-03-13"]
    both = [{r["date"]: r["close"] for r in series(desk, id, asOf="2026-03-16")} for id in (desk.old, desk.new)]
    assert both[0] == both[1]


def every(desk, day):
    ids = {"ids": [desk.old, desk.new]}
    return [desk.read(n, ids, asOf=day) for n in ("bars.series", "actions.list", "entity.attrs")]


def test_an_old_id_that_is_listed_again_stands_for_itself(desk):
    """FACE -> META -> FACE: the old id has the new bars, so the alias must not hide them."""
    alias(desk, desk.old, desk.new)
    desk.run()
    joined = every(desk, "2026-03-16")
    again = ["2026-03-17", "2026-03-18", "2026-03-19", "2026-03-20", "2026-03-23", "2026-03-24"]
    for day in again:
        desk.put_listings(day, [FB], at="12:00")
        desk.load()
    assert desk.ids()["FACE"] == desk.old
    bars = [(day, 100.0 + i, 1000) for i, day in enumerate(OLD_DAYS)] + [(day, 70.0, 5) for day in again]
    desk.put_bars(evening("2026-03-24"), ("FACE", desk.old, chart("FACE", bars, dividends=[(OLD_DAYS[-1], 1.0)])))
    desk.load()
    desk.run()
    assert every(desk, "2026-03-16") == joined
    live = series(desk, desk.old, asOf="2026-03-24")
    assert [r["date"] for r in live][-6:] == again
    attrs = {r["attr"]: r["value"] for r in desk.read("entity.attrs", {"ids": [desk.old]}, asOf="2026-03-24")}
    assert attrs["ticker"] == "FACE" and "delisted" not in attrs
    cat, today = desk.catalog, D("2026-03-24")
    assert [(h.id, h.ticker) for h in cat.search("face", today) if h.id == desk.old] == [(desk.old, "FACE")]
    assert desk.old in cat.listed_as_of(today) and desk.new not in cat.listed_as_of(today)
    (row,) = desk.read("ingest.coverage", {"by": "asset", "ids": [desk.old]})
    assert (row["status"], row["lastBar"]) == ("listed", again[-1])
    ((join),) = desk.read("company.coverage", {"by": "joins"})
    assert join["status"] == "set_aside" and "listed the old one since" in join["reason"]
    assert desk.read("company.coverage")[0]["joinsSetAside"] == 1
    # Now the other way round: what META had in between belongs to FACE.
    undo(desk.catalog, desk.old, desk.new, now=evening("2026-03-24"))
    back = {"since": D(again[0]), "anyway": True, "now": evening("2026-03-24")}
    with pytest.raises(NotDecided, match=f"{desk.old} was listed itself before.*--hide-bars"):
        desk.confirm(desk.new, desk.old, **back)
    desk.confirm(desk.new, desk.old, **back, hide_bars=True)
    desk.run()
    closes = {r["date"]: r["close"] for r in series(desk, desk.old, asOf="2026-03-24")}
    own = {r["date"]: r["close"] for r in joined[0] if r["date"] >= SINCE}
    assert own and {d: closes[d] for d in own} == own and {closes[d] for d in again} == {70.0}


def test_the_one_rule_is_plain_sql(desk):
    """``live_ids_sql`` can stand in any FROM, also more than once."""
    alias(desk, desk.old, desk.new)
    rule = live_ids_sql(D(KNOWN), "aliases")
    assert desk.cat(f"SELECT a.live_id FROM ({rule}) a JOIN ({rule}) b USING (old_id)") == [(desk.new,)]
