import json
import re
import shutil
from datetime import UTC, date, datetime, timedelta

import duckdb
import pytest
from market_items import FILLER, NASDAQ_ROWS, D, World, chart, noon

from analysis.ingest import nasdaq, yahoo
from analysis.ingest.fetch import Answer
from analysis.ingest.load import GSCPI_ID, ArchiveBehind, adoptions, stable_id
from analysis.store.archive import Member
from analysis.store.catalog import handovers_sql, visible_attrs_sql

# File days: weekdays from Monday 2026-03-02 on.
DAYS = [str(date(2026, 3, 2) + timedelta(days=7 * (i // 5) + i % 5)) for i in range(20)]
A, B = ("AAA", "Alpha Inc"), ("BBB", "Beta Inc")


@pytest.fixture
def w(tmp_path):
    world = World(tmp_path)
    yield world
    world.catalog.close()


def next_day(day):
    """The files are made in the evening in New York: the UTC day after."""
    return str(D(day) + timedelta(days=1))


def visible(w, id, day):
    rows = w.cat(f"SELECT attr, value FROM ({visible_attrs_sql(D(day))}) WHERE entity_id = ?", id)
    return dict(rows)


def listings(w, *days):
    """One file per day and load; ``days``: the rows of each."""
    for day, rows in zip(DAYS, days, strict=False):
        w.put_listings(day, rows)
        (result,) = w.load()
        assert result.status == "loaded", result
    return w.ids()


# -- listings --------------------------------------------------------------------------------


def test_first_file(w):
    w.put_listings(DAYS[0], [A])
    (result,) = w.load()
    ids = w.ids()
    assert (result.seq, result.source, result.kind) == (1, "nasdaq", "listings")
    assert (result.status, result.rows) == ("loaded", 27)
    assert len(ids) == 9
    assert ids["AAA"] == stable_id("asset", "nasdaq", "AAA", DAYS[0])
    assert re.fullmatch("e_[a-z2-7]{16}", ids["AAA"])
    known = next_day(DAYS[0])
    assert w.facts(ids["AAA"]) == [
        ("ticker", "AAA", DAYS[0], known),
        ("name", "Alpha Inc", DAYS[0], known),
        ("exchange", "NYSE", DAYS[0], known),
    ]
    assert w.cat("SELECT DISTINCT known_basis, known_at, src_seq, recorded_at FROM entity_attrs") == [
        ("published", datetime(2026, 3, 3, 2, 30), 1, datetime(2026, 3, 3, 3, 0))
    ]
    assert w.cat("SELECT DISTINCT kind, created_at FROM entities") == [("asset", datetime(2026, 3, 3, 3, 0))]
    assert visible(w, ids["AAA"], DAYS[0]) == {}  # made after the end of that UTC day
    assert visible(w, ids["AAA"], known)["ticker"] == "AAA"


def test_later_symbols_are_listed_on_their_first_file_day(w):
    ids = listings(w, [A], [A, B])
    assert ids["BBB"] == stable_id("asset", "nasdaq", "BBB", DAYS[1])
    assert ("listed", DAYS[1], DAYS[1], next_day(DAYS[1])) in w.facts(ids["BBB"])
    assert not [f for f in w.facts(ids["AAA"]) if f[0] == "listed"]


def test_rename_and_exchange(w):
    ids = listings(w, [A], [("AAA", "Alpha Holdings Inc")])
    assert w.facts(ids["AAA"])[3:] == [("name", "Alpha Holdings Inc", DAYS[1], next_day(DAYS[1]))]
    w.put_listings(DAYS[2], [], [*NASDAQ_ROWS, ("AAA", "Alpha Holdings Inc")])
    w.load()
    assert w.ids()["AAA"] == ids["AAA"]
    assert w.facts(ids["AAA"])[4:] == [("exchange", "Nasdaq", DAYS[2], next_day(DAYS[2]))]


@pytest.mark.parametrize(
    ("second", "day"),
    [
        (("AAA", "Other Corp"), "2026-03-13"),  # 11 days after the last file
        (("AAA", "Alpha Daily ETF", True), DAYS[1]),  # a fund is not a company with a new name
    ],
)
def test_ticker_reuse(w, second, day):
    old = listings(w, [A])["AAA"]
    w.put_listings(day, [second])
    w.load()
    new = w.ids()["AAA"]
    assert new == stable_id("asset", "nasdaq", "AAA", day) != old
    assert w.facts(old)[3:] == [("ticker", None, day, next_day(day))]
    assert w.cat("SELECT symbol, absent_days, gone FROM listing_state WHERE entity_id = ?", old) == [("", 1, False)]


def test_a_rename_ten_days_apart_is_still_one(w):
    old = listings(w, [A])["AAA"]
    w.put_listings("2026-03-12", [("AAA", "Alpha Two")])
    w.load()
    assert w.ids()["AAA"] == old


def test_a_new_name_after_an_absence_is_reuse(w):
    old = listings(w, [A], [])["AAA"]
    w.put_listings(DAYS[2], [("AAA", "Other Corp")])
    w.load()
    assert w.ids()["AAA"] != old
    for day in DAYS[3:6]:
        w.put_listings(day, [("AAA", "Other Corp")])
    w.load()
    assert ("delisted", DAYS[1], DAYS[1], next_day(DAYS[5])) in w.facts(old)
    assert visible(w, w.ids()["AAA"], next_day(DAYS[5]))["ticker"] == "AAA"
    assert "ticker" not in visible(w, old, next_day(DAYS[5]))


def test_ticker_change(w):
    old = listings(w, [A])["AAA"]
    ids = listings_from(w, 1, [("XYZ", "Alpha Inc")])
    assert ids["XYZ"] == old and "AAA" not in ids
    assert w.facts(old)[3:] == [("ticker", "XYZ", DAYS[1], next_day(DAYS[1]))]
    assert visible(w, old, DAYS[1])["ticker"] == "AAA"
    assert visible(w, old, next_day(DAYS[1]))["ticker"] == "XYZ"


def listings_from(w, start, *days):
    for day, rows in zip(DAYS[start:], days, strict=False):
        w.put_listings(day, rows)
        w.load()
    return w.ids()


@pytest.mark.parametrize(
    ("before", "after"),
    [
        ([A, ("AAB", "Alpha Inc")], [("AAB", "Alpha Inc"), ("XYZ", "Alpha Inc")]),  # two had the name
        ([A], [("XYZ", "Alpha Inc"), ("XYW", "Alpha Inc")]),  # two have it now
        ([A], [("XYZ", "Alpha Inc", True)]),  # a fund now
        ([A], [("XYZ", "ALPHA INC")]),  # not the exact name
        ([A], [A, ("XYZ", "Alpha Inc")]),  # the name did not leave
    ],
)
def test_an_uncertain_ticker_change_is_a_new_asset(w, before, after):
    old = listings(w, before)["AAA"]
    assert listings_from(w, 1, after)["XYZ"] == stable_id("asset", "nasdaq", "XYZ", DAYS[1]) != old


def test_a_symbol_handed_on_in_the_step_its_asset_moves(w):
    old = listings(w, [A])["AAA"]
    ids = listings_from(w, 1, [("AAA", "Newcomer Corp"), ("XYZ", "Alpha Inc")])
    assert ids["XYZ"] == old
    assert ids["AAA"] == stable_id("asset", "nasdaq", "AAA", DAYS[1])
    assert visible(w, old, DAYS[3])["ticker"] == "XYZ"


@pytest.mark.parametrize(
    ("name", "others"),
    [
        ("Beta Corp", [("ALPH", "Alpha Holdings")]),  # the old company is back under another symbol and name
        ("Beta Corp", []),  # nothing says it is the same company
        ("Alpha Gold Corp", [("ALPH", "Alpha Holdings")]),  # either could be the old one
        ("Alpha Holdings", [("ALPH", "Alpha Inc Class A")]),  # only legal forms differ, yet so they do there
        ("Filler Holdings Inc", []),  # a word that many names have, and a legal form, say nothing
    ],
)
def test_a_symbol_taken_over_by_the_next_file_is_a_new_asset(w, name, others):
    crowd = [(f"G{a}{b}", f"Filler {a}{b}") for a in "ABCDE" for b in "ABCDE"]
    before = ("AAA", "Filler Alpha Inc") if name.startswith("Filler") else A
    old = listings(w, [before, *crowd])["AAA"]
    ids = listings_from(w, 1, [("AAA", name), *others, *crowd])
    assert old not in ids.values()
    assert ids["AAA"] == stable_id("asset", "nasdaq", "AAA", DAYS[1])
    assert w.facts(old)[3:] == [("ticker", None, DAYS[1], next_day(DAYS[1]))]


def test_a_name_that_only_gains_common_words_is_the_same(w):
    crowd = [(f"G{a}{b}", f"Global Partners {a}{b}") for a in "ABCDE" for b in "ABCDE"]
    old = listings(w, [("GLP", "Global Partners LP"), *crowd])["GLP"]
    assert listings_from(w, 1, [("GLP", "Global Partners LP Common Units"), *crowd])["GLP"] == old


def test_all_securities_of_a_company_are_renamed_at_once(w):
    old = listings(w, [A, ("AAAW", "Alpha Inc Warrants"), ("AAAU", "Alpha Inc Units")])
    rows = [("AAA", "Alpha Gold Corp"), ("AAAW", "Alpha Gold Corp Warrants"), ("AAAU", "Alpha Gold Corp Units")]
    assert listings_from(w, 1, rows) == old


@pytest.mark.parametrize("name", ["Alpha Gold Corp", "Alpha Corp"])
def test_no_rename_when_the_old_name_is_at_another_known_symbol(w, name):
    old = listings(w, [A, B])
    ids = listings_from(w, 1, [("AAA", name), ("BBB", "Alpha Inc")])
    assert old["AAA"] not in ids.values()


def test_two_assets_that_trade_symbols_are_not_renamed_into_each_other(w):
    old = listings(w, [A, B])
    ids = listings_from(w, 1, [("AAA", "Beta Inc"), ("BBB", "Alpha Inc")])
    assert not {ids["AAA"], ids["BBB"]} & {old["AAA"], old["BBB"]}


def test_delisted_after_five_file_days(w):
    id = listings(w, [A], [], [], [], [])["AAA"]
    assert len(w.facts(id)) == 3  # four days absent: nothing concluded
    listings_from(w, 5, [])
    known = next_day(DAYS[5])
    assert w.facts(id)[3:] == [
        ("delisted", DAYS[1], DAYS[1], known),
        ("delist_reason", "unknown", DAYS[1], known),
        ("ticker", None, DAYS[1], known),
    ]
    # Dated back, but not known before the fifth file.
    assert visible(w, id, DAYS[5])["ticker"] == "AAA" and "delisted" not in visible(w, id, DAYS[5])
    assert visible(w, id, known) == {
        "name": "Alpha Inc", "exchange": "NYSE", "delisted": DAYS[1], "delist_reason": "unknown"
    }  # fmt: skip
    listings_from(w, 6, [], [])
    assert len(w.facts(id)) == 6


def test_back_within_five_days_starts_the_count_again(w):
    id = listings(w, [A], [], [], [], [], [A], [], [], [], [])["AAA"]
    assert len(w.facts(id)) == 3


def test_a_delisting_is_taken_back(w):
    id = listings(w, [A, B], [B], [B], [B], [B], [B], [B])["AAA"]
    ids = listings_from(w, 7, [A, B])
    known = next_day(DAYS[7])
    assert ids["AAA"] == id
    assert w.facts(id)[6:] == [
        ("delisted", None, DAYS[7], known),
        ("delist_reason", None, DAYS[7], known),
        ("ticker", "AAA", DAYS[7], known),
    ]
    assert "delisted" in visible(w, id, DAYS[7])
    assert visible(w, id, known) == {"ticker": "AAA", "name": "Alpha Inc", "exchange": "NYSE"}


def test_a_symbol_back_under_another_name_is_a_new_asset(w):
    old = listings(w, [A], [], [], [], [], [])["AAA"]
    ids = listings_from(w, 6, [("AAA", "Other Corp")])
    assert ids["AAA"] == stable_id("asset", "nasdaq", "AAA", DAYS[6]) != old
    assert len(w.facts(old)) == 6


def test_two_items_of_the_same_file_day(w):
    ids = listings(w, [A, B], [B])
    w.put_listings(DAYS[1], [("BBB", "Beta Holdings"), ("CCC", "Gamma Inc")], at="22:30")
    w.load()
    assert w.cat("SELECT absent_days FROM listing_state WHERE entity_id = ?", ids["AAA"]) == [(1,)]
    assert w.facts(ids["BBB"])[3:] == [("name", "Beta Holdings", DAYS[1], next_day(DAYS[1]))]
    assert w.ids()["CCC"] == stable_id("asset", "nasdaq", "CCC", DAYS[1])
    w.put_listings(DAYS[1], [A, ("CCC", "Gamma Inc")], at="23:30")  # A is back, B is not in this one
    w.load()
    state = dict(w.cat("SELECT symbol, absent_days FROM listing_state"))
    assert (state["AAA"], state["BBB"]) == (0, 0)
    listings_from(w, 2, [A])
    assert dict(w.cat("SELECT symbol, absent_days FROM listing_state"))["BBB"] == 1


def test_an_id_is_not_used_twice_on_one_day(w):
    listings(w, [B])
    seen = set()
    for hour, name, etf in ((20, "One", False), (21, "Two", True), (22, "Three", False)):
        w.put_listings(DAYS[1], [B, ("AAA", name, etf)], at=f"{hour}:00")
        w.load()
        seen.add(w.ids()["AAA"])
    assert len(seen) == 3


def test_an_older_file_changes_nothing(w):
    listings(w, [A], [A])
    before = w.cat("SELECT * FROM entity_attrs ORDER BY ALL"), w.cat("SELECT * FROM listing_state ORDER BY ALL")
    w.put_listings("2026-02-27", [B])
    (result,) = w.load()
    assert (result.status, result.rows) == ("skipped", 0)
    assert "2026-02-27" in result.error
    assert before == (
        w.cat("SELECT * FROM entity_attrs ORDER BY ALL"), w.cat("SELECT * FROM listing_state ORDER BY ALL")
    )  # fmt: skip


def test_bad_listings_are_recorded_and_change_no_state(w):
    listings(w, [A])
    before = w.cat("SELECT * FROM entity_attrs ORDER BY ALL"), w.cat("SELECT * FROM listing_state ORDER BY ALL")
    good = w.archive.items()[0]
    one_file = [Member(n, b) for n, b, _ in w.archive.members(good)][:1]
    w.archive.put_pack("nasdaq", D(DAYS[1]), "partial.zip", one_file, kind="listings", fetched_at=noon(DAYS[1]))
    w.put_listings(DAYS[1], [A], nasdaq_rows=[])  # whole, with its trailer, but empty
    w.archive.put("nasdaq", D(DAYS[1]), "not-a-pack", b"x", kind="listings", fetched_at=noon(DAYS[1]))
    results = w.load()
    assert [r.status for r in results] == ["failed"] * 3
    assert "otherlisted.txt" in results[0].error
    assert "implausibly short" in results[1].error
    assert before == (
        w.cat("SELECT * FROM entity_attrs ORDER BY ALL"), w.cat("SELECT * FROM listing_state ORDER BY ALL")
    )  # fmt: skip
    assert w.cat("SELECT seq, status FROM catalog_loads ORDER BY seq") == [
        (1, "loaded"), (2, "failed"), (3, "failed"), (4, "failed")
    ]  # fmt: skip
    listings_from(w, 2, [A, B])  # the next good one goes on
    assert "BBB" in w.ids()


# -- adoption --------------------------------------------------------------------------------


def seed(w, ticker, name, **more):
    attrs = [("ticker", ticker), ("name", name), ("listed", "2000-01-03"), *more.items()]
    return w.catalog.add_entity("asset", [{"attr": a, "value": v, "valid_from": "2000-01-03"} for a, v in attrs])


def test_adoption(w):
    apple = seed(w, "AAPL", "Apple Inc.")
    seed(w, "AAA", "Alp")  # not a whole word of the listed name
    seed(w, "BBB", "Beta Inc", delisted="2001-01-02")  # the symbol may be someone else's by now
    seed(w, "FA", "Filler A"), seed(w, "FA", "Filler A Corp")  # which one?
    item = w.put_listings(DAYS[0], [A, B])
    assert item.meta["adopt"] == {"AAPL": apple}
    w.load()
    ids = w.ids()
    assert ids["AAPL"] == apple
    assert ids["AAA"] == stable_id("asset", "nasdaq", "AAA", DAYS[0])
    assert [f[0] for f in w.facts(apple)] == ["ticker", "name", "exchange"]
    assert visible(w, apple, DAYS[3])["name"] == "Apple Inc. - Common Stock"
    assert visible(w, apple, DAYS[3])["listed"] == "2000-01-03"
    file = nasdaq.read_listings({n: b for n, b, _ in w.archive.members(item)})
    assert adoptions(w.catalog, file) == {}  # it is managed now


def test_adoption_after_the_first_file_keeps_the_listing_date(w):
    listings(w, [A])
    beta = seed(w, "BBB", "Beta Inc")
    ids = listings_from(w, 1, [A, B])
    assert ids["BBB"] == beta
    assert visible(w, beta, DAYS[3])["listed"] == "2000-01-03"


# -- bars ------------------------------------------------------------------------------------

E1, E2 = "e_" + "a" * 16, "e_" + "b" * 16
WEEK = [
    ("2026-01-05", 100.0, 1000),
    ("2026-01-06", 101.0, 1100),
    ("2026-01-07", 102.0, 1200),
    ("2026-01-08", 103.0, 1300),
]


def put(w, at, bars, *, id=E1, symbol="AAA", **more):
    w.put_bars(at, (symbol, id, chart(symbol, bars, **more)))
    return w.load()[0]


def closes(w, table="bars"):
    return [(str(d), c) for d, c in w.mkt(f"SELECT date, close FROM {table} ORDER BY date, src_seq")]


def actions(w):
    rows = w.mkt(
        "SELECT ex_date, kind, coalesce(ratio, amount), voided, known_on FROM corporate_actions "
        "ORDER BY src_seq, ex_date, kind"
    )
    return [(str(d), k, v, x, str(o)) for d, k, v, x, o in rows]


def test_first_bars(w):
    result = put(w, "2026-01-09", WEEK, dividends=[("2026-01-07", 0.5)])
    assert (result.status, result.rows, result.rejected) == ("loaded", 6, ())  # 4 bars, a dividend, a listing date
    assert w.mkt("SELECT * FROM bars WHERE date = DATE '2026-01-06'") == [
        (E1, date(2026, 1, 6), 101.0, 102.01, 99.99, 101.0, 1100, 1)
    ]
    assert w.mkt("SELECT count(*) FROM bar_revisions") == [(0,)]
    assert actions(w) == [("2026-01-07", "dividend", 0.5, False, "2026-01-07")]
    assert w.mkt("SELECT * FROM series") == [(E1, "AAA", "AAA", "USD", date(2000, 1, 3), date(2026, 1, 9), 1)]


def test_first_trade_date_is_a_backfilled_listing_for_assets_without_one(w):
    seeded = seed(w, "BBB", "Beta Inc")
    ids = listings(w, [A], [A, ("CCC", "Gamma Inc")])
    answers = [(s, i, chart(s, WEEK)) for s, i in (("AAA", ids["AAA"]), ("BBB", seeded), ("CCC", ids["CCC"]))]
    w.put_bars("2026-03-09", *answers)
    w.load()
    w.put_bars("2026-03-10", *answers)
    w.load()
    assert w.cat("SELECT entity_id, value, valid_from, known_at, src_seq FROM entity_attrs "
                 "WHERE known_basis = 'backfilled' AND src_seq IS NOT NULL") == [
        (ids["AAA"], "2000-01-03", date(2000, 1, 3), None, 3)
    ]  # fmt: skip
    assert visible(w, ids["CCC"], "2026-03-10")["listed"] == DAYS[1]


def test_corrections_are_revisions_known_on_the_download_day(w):
    put(w, "2026-01-09", WEEK)
    again = [WEEK[0], ("2026-01-06", 101.005, 1104), ("2026-01-07", 102.5, 1200), ("2026-01-08", 103.0, 1400)]
    result = put(w, "2026-01-12", [*again, ("2026-01-09", 104.0, 900)])
    assert result.status == "loaded"
    assert closes(w) == [*((d, c) for d, c, _ in WEEK), ("2026-01-09", 104.0)]
    rows = w.mkt("SELECT date, close, volume, known_on, src_seq FROM bar_revisions ORDER BY date")
    known = date(2026, 1, 12)
    # the 6th is within the tolerances, and only what differs is revised
    assert rows == [(date(2026, 1, 7), 102.5, 1200, known, 2), (date(2026, 1, 8), 103.0, 1400, known, 2)]
    put(w, "2026-01-13", [*again, ("2026-01-09", 104.0, 900)])  # compared with the latest version
    assert w.mkt("SELECT count(*) FROM bar_revisions") == [(2,)]
    put(w, "2026-01-14", WEEK)
    assert w.mkt("SELECT close, known_on FROM bar_revisions WHERE date = DATE '2026-01-07' ORDER BY known_on") == [
        (102.5, known), (102.0, date(2026, 1, 14))
    ]  # fmt: skip


def test_a_value_the_source_dropped_is_not_a_correction(w):
    put(w, "2026-01-09", [(*WEEK[0][:2], None), *WEEK[1:]])
    put(w, "2026-01-12", [WEEK[0], (*WEEK[1][:2], None), *WEEK[2:]])
    assert w.mkt("SELECT date, volume FROM bar_revisions") == [(date(2026, 1, 5), 1000)]


def test_a_split_between_two_downloads_changes_no_stored_bar(w):
    put(w, "2026-01-07", WEEK[:2], dividends=[("2026-01-06", 0.82)])
    later = [*WEEK[:2], ("2026-01-07", 25.5, 4800), ("2026-01-08", 25.75, 5200)]
    result = put(w, "2026-01-09", later, splits=[("2026-01-07", 4, 1)], dividends=[("2026-01-06", 0.82)])
    assert (result.status, result.rows) == ("loaded", 3)
    assert w.mkt("SELECT count(*) FROM bar_revisions") == [(0,)]
    assert actions(w)[1:] == [("2026-01-07", "split", 4.0, False, "2026-01-07")]


def test_the_rounding_of_a_reverse_split_is_not_a_correction(w):
    thin = [("2026-01-05", 0.1234, 149), ("2026-01-06", 0.1235, 12351)]
    put(w, "2026-01-07", thin, dividends=[("2026-01-06", 0.001)])
    put(w, "2026-01-08", [*thin, ("2026-01-07", 12.4, 100)], splits=[("2026-01-07", 1, 100)],
        dividends=[("2026-01-06", 0.001)])  # fmt: skip
    assert w.mkt("SELECT count(*) FROM bar_revisions") == [(0,)]
    assert [a[1] for a in actions(w)] == ["dividend", "split"]


def scaled(bars, ratio, until="9999"):
    return [(d, c * ratio if d < until else c, v) for d, c, v in bars]


@pytest.mark.parametrize(
    "answer",
    [
        scaled(WEEK, 0.25),  # a split only they know of
        scaled(WEEK, 1.03),
        scaled(WEEK, 0.25, until="2026-01-06"),  # the split falls inside the overlap: its first day
        scaled(WEEK, 1.05, until="2026-01-08"),
        scaled(WEEK[-1:], 2.0),  # one common day, and the size of a split
        [("2026-01-12", 100.0, 1)],  # no common day
    ],
)
def test_an_answer_that_does_not_continue_the_history_is_rejected(w, answer):
    put(w, "2026-01-09", WEEK)
    before = w.dump()[1]
    w.put_bars("2026-01-13", ("AAA", E1, chart("AAA", [*answer, ("2026-01-13", 99.0, 1)], dividends=[(WEEK[2][0], 9)])),
               ("BBB", E2, chart("BBB", WEEK)))  # fmt: skip
    (result,) = w.load()
    assert result.status == "partial"
    assert [(r.symbol, r.entity_id) for r in result.rejected] == [("AAA", E1)]
    assert result.error == f"AAA: {result.rejected[0].reason}"
    for table in ("bars", "bar_revisions", "corporate_actions", "series"):
        assert w.mkt(f"SELECT * FROM {table} WHERE entity_id = ? ORDER BY ALL", E1) == before[table]
    assert w.mkt("SELECT count(*) FROM bars WHERE entity_id = ?", E2) == [(4,)]


@pytest.mark.parametrize(
    "answer",
    [
        [WEEK[0], ("2026-01-06", 25.0, 1100), *WEEK[2:]],  # one day, whatever its size
        [("2026-01-05", 103.0, 1000), ("2026-01-06", 99.0, 1100), *WEEK[2:]],  # two days, not by one ratio
        [("2026-01-08", 105.0, 1300)],  # the only common day
    ],
)
def test_corrections_are_not_taken_for_a_split(w, answer):
    put(w, "2026-01-09", WEEK)
    assert put(w, "2026-01-12", [*answer, ("2026-01-09", 104.0, 1)]).status == "loaded"
    assert w.mkt("SELECT count(*) > 0 FROM bar_revisions") == [(True,)]


def test_actions_changed_gone_and_back(w):
    put(w, "2026-01-09", WEEK, dividends=[("2026-01-05", 0.1), ("2026-01-06", 0.5), ("2026-01-07", 0.2)])
    first = actions(w)
    put(w, "2026-01-12", WEEK, dividends=[("2026-01-06", 0.6)])
    # The answer begins on the 5th, so it may leave that day's dividend out.
    assert actions(w)[3:] == [("2026-01-06", "dividend", 0.6, False, "2026-01-12")]
    put(w, "2026-01-19", WEEK, dividends=[("2026-01-06", 0.6)])
    assert actions(w)[4:] == [("2026-01-07", "dividend", 0.2, True, "2026-01-19")]
    put(w, "2026-01-20", WEEK, dividends=[("2026-01-06", 0.6)])
    assert len(actions(w)) == 5
    put(w, "2026-01-21", WEEK, dividends=[("2026-01-06", 0.6), ("2026-01-07", 0.2)])
    assert actions(w)[5:] == [("2026-01-07", "dividend", 0.2, False, "2026-01-21")]
    assert actions(w)[:3] == first


@pytest.mark.parametrize("event", ["split", "dividend"])
def test_an_action_that_moves_to_another_day_is_learned_on_the_download_day(w, event):
    """A past day keeps the one version it had: not both, and not the one nobody knew yet."""
    key = {"split": "splits", "dividend": "dividends"}[event]
    what = {"split": (2, 1), "dividend": (0.5,)}[event]
    before = [(d, 100.0 if event == "dividend" or d < "2026-01-06" else 50.0, v) for d, _, v in WEEK]
    after = [(d, 100.0 if event == "dividend" or d < "2026-01-07" else 50.0, v) for d, _, v in WEEK]
    put(w, "2026-01-09", before, **{key: [("2026-01-06", *what)]})
    assert put(w, "2026-01-12", after, **{key: [("2026-01-07", *what)]}).status == "loaded"
    value = 2.0 if event == "split" else 0.5
    assert actions(w) == [
        ("2026-01-06", event, value, False, "2026-01-06"),
        ("2026-01-06", event, value, True, "2026-01-12"),
        ("2026-01-07", event, value, False, "2026-01-12"),
    ]


def test_actions_outside_the_stored_days_are_known_on_their_ex_date(w):
    put(w, "2026-01-08", WEEK[1:3])
    put(w, "2026-01-09", WEEK, dividends=[("2026-01-06", 0.1), ("2026-01-07", 0.2), ("2026-01-08", 0.3)])
    # The stored days began on the 6th, perhaps during it; the 7th was covered, the 8th was not.
    assert [(a[0], a[4]) for a in actions(w)] == [
        ("2026-01-06", "2026-01-06"),
        ("2026-01-07", "2026-01-09"),
        ("2026-01-08", "2026-01-08"),
    ]


def doubts(w):
    return [(str(d), m, str(o)) for d, m, o in w.mkt("SELECT ex_date, missing, known_on FROM action_doubts")]


@pytest.mark.parametrize("event", [{"dividends": [("2026-01-07", 0.5)]}, {"splits": [("2026-01-07", 5, 4)]}])
def test_a_missing_action_is_in_doubt_until_a_later_answer_settles_it(w, event):
    """The source leaves events out now and then: one answer takes nothing back, a second one a week later does."""
    put(w, "2026-01-09", WEEK, **event)
    for day in ("2026-01-12", "2026-01-18"):
        assert put(w, day, WEEK).status == "loaded"
    assert len(actions(w)) == 1 and doubts(w) == [("2026-01-07", True, "2026-01-12")]
    put(w, "2026-01-19", WEEK)
    assert [a[3:] for a in actions(w)] == [(False, "2026-01-07"), (True, "2026-01-19")]
    put(w, "2026-01-30", WEEK)
    assert len(actions(w)) == 2 and len(doubts(w)) == 1


@pytest.mark.parametrize("event", [{"dividends": [("2026-01-07", 0.5)]}, {"splits": [("2026-01-07", 5, 4)]}])
def test_an_action_that_is_back_is_in_doubt_no_more(w, event):
    put(w, "2026-01-09", WEEK, **event)
    put(w, "2026-01-12", WEEK)
    put(w, "2026-01-19", WEEK, **event)
    put(w, "2026-01-20", WEEK)
    assert len(actions(w)) == 1
    assert [d[1:] for d in doubts(w)] == [(True, "2026-01-12"), (False, "2026-01-19"), (True, "2026-01-20")]


def every(days, n, last):
    return [(str(D(last) - timedelta(days=days * i)), 0.5) for i in reversed(range(n))]


def valid_dividends(w):
    rows = w.mkt(
        "SELECT ex_date, voided FROM corporate_actions WHERE kind = 'dividend' "
        "QUALIFY row_number() OVER (PARTITION BY ex_date ORDER BY src_seq DESC) = 1 ORDER BY 1"
    )
    return [str(d) for d, voided in rows if not voided]


YEAR = [(str(d), 100.0, 1000) for d in (D("2026-01-05") + timedelta(days=i) for i in range(361)) if d.weekday() < 5]


UNTIL_14 = [b for b in YEAR if b[0] <= "2026-12-14"]


@pytest.mark.parametrize("days", [7, 28, 91])
def test_a_dividend_that_one_answer_leaves_out_stays(w, days):
    """The answer lists the others, all of the same amount. It comes back, or it never does and is settled later."""
    paid = every(days, 4, "2026-12-10")
    for i, left_out in enumerate((None, paid[1], None, paid[-1], None, paid[0])):
        put(w, f"2026-12-{15 + i}", UNTIL_14, dividends=[p for p in paid if p != left_out])
        assert valid_dividends(w) == [d for d, _ in paid]
    assert len(actions(w)) == 4
    put(w, "2026-12-27", UNTIL_14, dividends=paid[1:])
    assert valid_dividends(w) == [d for d, _ in paid[1:]]


@pytest.mark.parametrize("known", [1, 4])  # the first one of an asset has no others to compare with
@pytest.mark.parametrize("days", [7, 28, 91])
def test_the_next_regular_dividend_is_not_the_last_one_postponed(w, days, known):
    paid = every(days, known + 1, "2026-12-10")
    put(w, "2026-12-09", [b for b in YEAR if b[0] < "2026-12-09"], dividends=paid[:-1])
    put(w, "2026-12-11", [b for b in YEAR if b[0] < "2026-12-11"], dividends=[*paid[:-2], paid[-1]])
    assert valid_dividends(w) == [d for d, _ in paid]
    assert actions(w)[-1][-1] == "2026-12-10"


@pytest.mark.parametrize("known", [1, 4])
def test_a_dividend_on_a_day_nearby_has_moved(w, known):
    paid = every(91, known, "2026-12-08")
    put(w, "2026-12-09", [b for b in YEAR if b[0] < "2026-12-09"], dividends=paid)
    put(w, "2026-12-11", [b for b in YEAR if b[0] < "2026-12-11"], dividends=[*paid[:-1], ("2026-12-10", 0.5)])
    assert valid_dividends(w) == [*(d for d, _ in paid[:-1]), "2026-12-10"]
    assert [a[-1] for a in actions(w)[-2:]] == ["2026-12-11"] * 2


def test_a_later_split_changes_no_dividend(w):
    """Its rounding at the source can tip the last decimal that we keep. A real change still shows."""
    before, paid = [b for b in YEAR if b[0] < "2026-12-09"], [("2026-11-09", 0.123449), ("2026-12-01", 0.5)]
    put(w, "2026-12-09", before, dividends=paid)
    split = {"splits": [("2026-12-09", 7, 1)]}
    after = [*before, ("2026-12-09", 100.0, 1000)]
    answer = json.loads(chart("AAA", after, dividends=paid, **split))
    dividends = answer["chart"]["result"][0]["events"]["dividends"]
    dividends["2026-11-09"]["amount"] = 0.017636  # times 7: 0.123452
    w.put_bars("2026-12-10", ("AAA", E1, json.dumps(answer).encode()))
    assert [r.status for r in w.load()] == ["loaded"]
    assert [a[1] for a in actions(w)] == ["dividend", "dividend", "split"]
    put(w, "2026-12-11", after, dividends=[paid[0], ("2026-12-01", 0.51)], **split)
    assert actions(w)[3:] == [("2026-12-01", "dividend", 0.51, False, "2026-12-11")]


def test_a_tiny_dividend_is_there(w):
    put(w, "2026-01-09", WEEK, dividends=[("2026-01-07", 0.00002)])
    assert actions(w) == [("2026-01-07", "dividend", 0.0001, False, "2026-01-07")]


def test_another_amount_nearby_is_another_dividend(w):
    put(w, "2026-12-09", [b for b in YEAR if b[0] < "2026-12-09"], dividends=[("2026-12-08", 0.5)])
    put(w, "2026-12-11", [b for b in YEAR if b[0] < "2026-12-11"], dividends=[("2026-12-10", 0.7)])
    assert valid_dividends(w) == ["2026-12-08", "2026-12-10"]


def test_an_answer_that_does_not_cover_the_day_settles_nothing(w):
    put(w, "2026-01-09", WEEK, dividends=[("2026-01-06", 0.5)])
    put(w, "2026-01-12", WEEK)
    put(w, "2026-01-30", WEEK[2:])
    assert len(actions(w)) == 1 and len(doubts(w)) == 1


def test_an_answer_that_applies_a_split_it_does_not_list_is_refused(w):
    bars = [(d, 100.0 if d < "2026-01-07" else 80.0, 1000) for d, _, _ in WEEK]
    put(w, "2026-01-09", bars, splits=[("2026-01-07", 5, 4)])
    result = put(w, "2026-01-12", [(d, 80.0, 1000) for d, _, _ in WEEK])
    assert (result.status, "split of 2026-01-07 is missing" in result.error) == ("failed", True)
    assert len(actions(w)) == 1 and w.mkt("SELECT * FROM bar_revisions") == [] and doubts(w) == []


@pytest.mark.parametrize("late", ["volume", "dividends"])
def test_a_split_that_is_only_applied_to_the_closes_waits(w, late):
    """On the day of a split the source can adjust the prices first. Taken as it is, every volume before it would load
    as a correction, and every dividend."""
    bars = [(d, 400.0 if d < "2026-01-08" else 100.0, 1000 + i) for i, (d, _, _) in enumerate(WEEK)]
    put(w, "2026-01-08", bars[:3], dividends=[("2026-01-06", 1.0)])
    split = {"splits": [("2026-01-08", 4, 1)], "dividends": [("2026-01-06", 1.0)]}
    answer = json.loads(chart("AAA", bars, **split))
    result = answer["chart"]["result"][0]
    if late == "volume":
        result["indicators"]["quote"][0]["volume"] = [v for _, _, v in bars]
    else:
        result["events"]["dividends"]["2026-01-06"]["amount"] = 1.0
    w.put_bars("2026-01-09", ("AAA", E1, json.dumps(answer).encode()))
    (refused,) = w.load()
    assert refused.status == "failed" and "split of 2026-01-08" in refused.error and late in refused.error
    assert put(w, "2026-01-12", bars, **split).status == "loaded"
    assert w.mkt("SELECT * FROM bar_revisions") == [] and len(actions(w)) == 2


def test_a_split_of_the_day_after_the_listings_is_checked_too(w):
    """It is not taken yet, but the source has put it into the closes of the days before and not into the volumes."""
    days = [(d, 400.0, 1000 + i) for i, (d, _, _) in enumerate(YEAR[:20])]
    put(w, days[-1][0], days)
    ex, after = YEAR[20][0], YEAR[21][0]
    answer = json.loads(chart("AAA", [*days, (ex, 100.0, 1000)], splits=[(ex, 4, 1)]))
    answer["chart"]["result"][0]["indicators"]["quote"][0]["volume"] = [*(v for _, _, v in days), 1000]
    item = [("AAA", E1, Answer(200, json.dumps(answer).encode(), "y", noon(after)))]
    yahoo.archive_bars(w.archive, item, {"handovers": {}, "listedOn": days[-1][0]})
    (result,) = w.load()
    assert result.status == "failed" and f"volumes do not carry the split of {ex}" in result.error
    assert w.mkt("SELECT count(*) FROM bar_revisions") == [(0,)]


def sessions(n, start="2026-03-02"):
    return [str(D(start) + timedelta(days=7 * (i // 5) + i % 5)) for i in range(n)]


def stored(w, id):
    return [(str(d), c) for d, c in w.mkt("SELECT date, close FROM bars WHERE entity_id = ? ORDER BY date", id)]


OLD = [(d, 100.0 + i, 1000) for i, d in enumerate(sessions(40, "2026-02-02"))]  # as many days before DAYS[0] as after
NEW = [(d, 7.0 + i / 100, 5) for i, (d, _, _) in enumerate(OLD)]
TAKEN = 25  # the place of DAYS[5], the first file day on which the symbol is the new company's


@pytest.fixture(params=["delisted", "moved"])
def passed_on(w, request):
    """AAA passes from Alpha to Beta on DAYS[5]; Alpha is gone or trades on as ALPH. Returns both ids."""
    listings(w, [A], [A], [A], [A], [A])
    ids = [w.ids()["AAA"]]
    after = [("AAA", "Beta Corp")] + ([("ALPH", "Alpha Inc")] if request.param == "moved" else [])
    w.put_listings(DAYS[5], after)
    w.load()
    assert w.ids()["AAA"] != ids[0]
    return ids[0], w.ids()["AAA"]


SETTLED = 30  # the first session whose answer, of the UTC day after, comes more than a week after the change


def answer(n, full=False, late=0):
    """What the source gives for AAA after session ``n``: Alpha's old days, then Beta's. It may switch ``late``."""
    first, switched = 0 if full else max(0, n - 20), n >= TAKEN + late
    return (OLD[:TAKEN] + (NEW if switched else OLD)[TAKEN:])[first : n + 1]


@pytest.mark.parametrize(("alphas", "late"), [(0, 0), (10, 0), (25, 0), (0, 4), (25, 4)])
def test_a_former_holders_bars_never_reach_the_new_one(w, passed_on, alphas, late):
    """Whether none, some or all of the former holder's bars are stored, in the first answer and as the window moves."""
    alpha, beta = passed_on
    if alphas:
        put(w, OLD[alphas][0], OLD[:alphas], id=alpha)
    for n in range(TAKEN, 40):
        at = noon(OLD[n][0]) + timedelta(hours=15)
        result = put(w, at, answer(n, n <= SETTLED, late), id=beta, dividends=[(OLD[TAKEN - 2][0], 0.5)])
        if n < SETTLED:
            assert result.status == "failed" and "another asset's until 2026-03-09" in result.error
        else:
            assert result.status == "loaded", result.error
    # From the day after the first file that shows the new holder: that day's bar could be either's.
    assert stored(w, beta) == [(d, c) for d, c, _ in NEW[TAKEN + 1 :]]
    assert {r[0] for r in w.mkt("SELECT entity_id FROM corporate_actions")} <= {alpha}
    assert len(stored(w, alpha)) == alphas
    before = w.dump()
    w.loader.rebuild()
    assert w.dump() == before


def test_repeated_closes_before_the_new_holders_first_trade_are_not_its_bars(w, passed_on):
    _, beta = passed_on
    repeated = [(d, OLD[TAKEN][1], 0) for d, _, _ in OLD[TAKEN + 1 : 35]]
    put(w, OLD[35][0], OLD[: TAKEN + 1] + repeated, id=beta)
    assert stored(w, beta) == []
    for n in (37, 39):  # nor in the next answer
        assert put(w, OLD[n][0], OLD[: TAKEN + 1] + repeated + NEW[35:n], id=beta).status == "loaded"
        assert stored(w, beta) == [(d, c) for d, c, _ in NEW[35:n]]


def test_a_late_first_download_after_a_takeover(w, passed_on):
    _, beta = passed_on
    put(w, OLD[39][0], answer(38, full=True), id=beta)
    assert stored(w, beta) == [(d, c) for d, c, _ in NEW[TAKEN + 1 : 39]]


@pytest.mark.parametrize("older", [NEW[:TAKEN], OLD[:12] + NEW[12:TAKEN], [(d, c / 4, v) for d, c, v in OLD[:TAKEN]]])
def test_bars_that_only_differ_from_the_former_holders_are_no_proof(w, passed_on, older):
    """They may be its own from another market, a mix, or the former holder's without a split that is gone."""
    alpha, beta = passed_on
    put(w, OLD[TAKEN][0], OLD[:TAKEN], id=alpha)
    put(w, OLD[39][0], older + NEW[TAKEN:39], id=beta, first="1985-01-02")
    assert stored(w, beta) == [(d, c) for d, c, _ in NEW[TAKEN + 1 : 39]]
    assert w.mkt("SELECT first_trade_date FROM series WHERE entity_id = ?", beta) == [(None,)]


@pytest.mark.parametrize("before", [0, 32])
def test_a_later_symbol_does_not_bring_the_former_holders_bars(w, passed_on, before):
    """The source moves the whole series of a symbol, also what the last company left in it."""
    alpha, beta = passed_on
    if before:
        put(w, OLD[before][0], answer(before - 1, full=True), id=beta)
    listings_from(w, 8, [("CCC", "Beta Corp")])
    assert w.ids()["CCC"] == beta
    assert put(w, OLD[39][0], answer(38, full=True), id=beta, symbol="CCC").status == "loaded"
    assert stored(w, beta) == [(d, c) for d, c, _ in NEW[TAKEN + 1 : 39]]


def test_an_asset_that_moves_to_a_used_symbol_keeps_its_history(w):
    """Its own stored bars say which ones are its own, and nothing older is taken in with them."""
    listings(w, [A, B], [A, B], [B], [B], [B])
    beta = w.ids()["BBB"]
    put(w, OLD[TAKEN][0], NEW[5:TAKEN], id=beta, symbol="BBB")
    listings_from(w, 5, [("AAA", "Beta Inc")])
    assert w.ids()["AAA"] == beta
    assert put(w, OLD[31][0], OLD[:5] + NEW[5:31], id=beta).status == "loaded"
    assert stored(w, beta) == [(d, c) for d, c, _ in NEW[5:31]]


def test_an_asset_that_moves_to_a_used_symbol_waits_for_its_own_bars(w):
    """While the source still gives the former holder's, at much the same price, they are no corrections of its own.
    Its first trade date is not taken from them either."""
    near = [(d, 100.3 + i, 1000) for i, (d, _, _) in enumerate(OLD)]
    listings(w, [A, B], [B], [B], [B], [B])
    beta = w.ids()["BBB"]
    put(w, OLD[TAKEN][0], near[:TAKEN], id=beta, symbol="BBB", first=None)
    listings_from(w, 5, [("AAA", "Beta Inc")])
    for n in (TAKEN + 1, 32, 38):
        result = put(w, OLD[n][0], OLD[:TAKEN] + near[TAKEN:n], id=beta, first="1985-01-02")
        assert result.status == "failed" and "another asset's until 2026-03-09" in result.error
    assert "listed" not in {f[0] for f in w.facts(beta)}
    # The last stored volume is corrected and one close too: the bars are its own all the same.
    own = [(d, c + (i == 20), v + 500 * (i == TAKEN - 1)) for i, (d, c, v) in enumerate(near)]
    assert put(w, OLD[39][0], own[:39], id=beta).status == "loaded"
    assert len(stored(w, beta)) == 39
    assert w.mkt("SELECT count(*) FROM bar_revisions") == [(2,)]


@pytest.mark.parametrize(
    ("theirs", "status"),
    [
        ({"splits": [(OLD[12][0], 2, 1)]}, "failed"),
        ({"splits": [(OLD[12][0], 21, 20)]}, "failed"),
        ({"dividends": [(OLD[12][0], 0.9)]}, "loaded"),
    ],
)
def test_a_former_holders_action_among_the_assets_own_bars_is_not_taken(w, theirs, status):
    """A split leaves no proof in the bars. A dividend is left out; nor does it take back the asset's own."""
    own = [(d, 50.0 + i / 10, 900 + i) for i, (d, _, _) in enumerate(OLD)]
    listings(w, [A, B], [B], [B], [B], [B])
    beta = w.ids()["BBB"]
    put(w, OLD[TAKEN][0], own[:TAKEN], id=beta, symbol="BBB", dividends=[(OLD[8][0], 0.2)])
    listings_from(w, 5, [("AAA", "Beta Inc")])
    # The source's adjusted closes are still those of the asset alone: chart() would adjust them for the split.
    ratio = next((n / m for _, n, m in theirs.get("splits", ())), 1)
    given = [(d, c * ratio, v / ratio) if i < 12 else (d, c, v) for i, (d, c, v) in enumerate(own[:30])]
    result = put(w, OLD[30][0], given, id=beta, **theirs)
    assert result.status == status, result.error
    assert len(actions(w)) == 1
    assert put(w, OLD[31][0], own[:31], id=beta, dividends=[(OLD[8][0], 0.2)]).status == "loaded"
    assert len(stored(w, beta)) == 31 and len(actions(w)) == 1


def test_a_split_on_the_day_of_the_move_that_the_source_names_later(w):
    """Both sides of it are the asset's own bars, so it is too."""
    own = [(d, 7.0 if i < TAKEN else 70.0, 900 + i) for i, (d, _, _) in enumerate(OLD)]
    listings(w, [A, B], [B], [B], [B], [B])
    beta = w.ids()["BBB"]
    put(w, OLD[TAKEN][0], own[:TAKEN], id=beta, symbol="BBB")
    listings_from(w, 5, [("AAA", "Beta Inc")])
    assert put(w, OLD[28][0], own[:28], id=beta).status == "loaded"
    assert put(w, OLD[30][0], own[:30], id=beta, splits=[(OLD[TAKEN][0], 1, 10)]).status == "loaded"
    assert [(a[0], a[4]) for a in actions(w)] == [(OLD[TAKEN][0], OLD[30][0])]


def holders(w, day):
    sql = f"SELECT entity_id, since, former_id, taken, seen FROM ({handovers_sql(D(day))})"
    return {r[0]: (str(r[1]), r[2], {t["id"]: str(t["since"]) for t in r[3]}, r[4]) for r in w.cat(sql)}


def test_who_took_which_symbol_when(w):
    """Alpha's symbol goes to Beta and then to Delta; Beta goes on to one that Gamma had."""
    ids = listings(w, [A, ("CCC", "Gamma Inc")])
    alpha, gamma = ids["AAA"], ids["CCC"]
    beta = listings_from(w, 1, [("AAA", "Beta Corp"), ("CCC", "Gamma Inc")])["AAA"]
    delta = listings_from(w, 2, [("AAA", "Delta Corp"), ("BBB", "Beta Corp")])["AAA"]
    listings_from(w, 3, [("AAA", "Delta Corp"), ("CCC", "Beta Corp")])
    assert holders(w, next_day(DAYS[3])) == {
        beta: (DAYS[3], gamma, {alpha: DAYS[1], gamma: DAYS[3]}, True),
        delta: (DAYS[2], beta, {alpha: DAYS[2], beta: DAYS[2]}, True),
    }


def test_a_delisting_taken_back_is_no_new_handover(w):
    listings(w, [A], [("AAA", "Beta Corp")], [], [], [], [], [])
    beta = listings_from(w, 7, [("AAA", "Beta Corp")])["AAA"]
    assert holders(w, next_day(DAYS[7]))[beta][0] == DAYS[1]


@pytest.mark.parametrize("gap", [0, 5])
def test_a_seed_takes_over_a_symbol_it_had_before_the_files(w, gap):
    """Its ticker is from long before, yet the symbol is its own only from the file that shows it. A seed that no
    file shows takes nothing."""
    alpha = listings(w, [A])["AAA"]
    listings_from(w, 1, *[[]] * gap)

    def seed(name):
        facts = (("ticker", "AAA"), ("name", name))
        return w.catalog.add_entity("asset", [{"attr": a, "value": v, "valid_from": "2000-01-01"} for a, v in facts])

    seed("Oldco Inc")
    beta = seed("Beta Inc")
    assert listings_from(w, gap + 1, [("AAA", "Beta Inc")])["AAA"] == beta
    day = DAYS[gap + 1]
    assert holders(w, next_day(day)) == {beta: (day, alpha, {alpha: day}, True)}


def test_two_ids_with_one_symbol_and_one_history(w):
    """Without a takeover in the files neither is the former holder, and neither loses its bars."""
    put(w, "2026-01-09", WEEK)
    put(w, "2026-01-12", WEEK, id=E2)
    assert len(stored(w, E1)) == len(stored(w, E2)) == 4


def test_an_action_that_moves_past_the_stored_days_is_not_there_twice(w):
    put(
        w,
        "2026-01-08",
        [(d, 50.0 if d >= "2026-01-07" else 100.0, v) for d, _, v in WEEK[:3]],
        splits=[("2026-01-07", 2, 1)],
    )
    bars = [(d, 50.0 if d >= "2026-01-08" else 100.0, v) for d, _, v in WEEK]
    assert put(w, "2026-01-12", bars, splits=[("2026-01-08", 2, 1)]).status == "loaded"
    assert [(a[0], a[3], a[4]) for a in actions(w)[1:]] == [
        ("2026-01-07", True, "2026-01-12"),
        ("2026-01-08", False, "2026-01-12"),
    ]


def test_a_shorter_window_voids_nothing_before_it(w):
    put(w, "2026-01-09", WEEK, dividends=[("2026-01-06", 0.5)])
    put(w, "2026-01-12", WEEK[2:])
    assert len(actions(w)) == 1


def test_a_bad_answer_leaves_the_rest_of_the_pack(w):
    no_split = chart("CCC", [("2026-01-05", 25.0, 1), ("2026-01-06", 25.0, 1)], splits=[("2026-01-06", 4, 1)])
    # What chart() adjusts away is put back: the source names the split and its bars do not carry it.
    no_split = no_split.replace(b"6.25", b"100.0")
    w.put_bars(
        "2026-01-09",
        ("AAA", E1, b"<html>"),
        ("BBB", E2, chart("BBB", WEEK)),
        ("CCC", "e_" + "c" * 16, no_split),
        ("DDD", "e_" + "d" * 16, chart("EEE", WEEK)),
    )
    (result,) = w.load()
    assert result.status == "partial"
    assert [r.symbol for r in result.rejected] == ["AAA", "CCC", "DDD"]
    assert "not applied" in result.rejected[1].reason
    assert "is about EEE" in result.rejected[2].reason
    assert w.mkt("SELECT DISTINCT entity_id FROM bars") == [(E2,)]
    assert w.cat("SELECT id FROM entities") == [(E2,)]


def test_series_gets_a_row_when_it_changes(w):
    put(w, "2026-01-09", WEEK)
    put(w, "2026-01-12", WEEK)
    put(w, "2026-01-13", WEEK, symbol="XYZ")
    assert w.mkt("SELECT symbol, src_seq FROM series ORDER BY src_seq") == [("AAA", 1), ("XYZ", 3)]


# -- drivers ---------------------------------------------------------------------------------

MONTHS = [("31-Jan-2024", -0.25), ("29-Feb-2024", 0.1)]


def test_gscpi_vintages(w):
    w.put_gscpi("2026-01-09", MONTHS)
    w.put_gscpi("2026-01-10", MONTHS)
    revised = [("31-Jan-2024", -0.2), MONTHS[1], ("31-Mar-2024", 0.5)]
    w.put_gscpi("2026-02-09", revised)
    assert [(r.status, r.rows) for r in w.load()] == [("loaded", 3), ("loaded", 0), ("loaded", 3)]
    assert w.cat("SELECT id, kind, created_at FROM entities") == [(GSCPI_ID, "driver", datetime(2026, 1, 9, 12))]
    assert w.facts(GSCPI_ID) == [
        ("name", "NY Fed Global Supply Chain Pressure Index (GSCPI)", "2026-01-09", "2026-01-09")
    ]
    assert visible(w, GSCPI_ID, "2026-01-08") == {}
    rows = w.mkt("SELECT known_on, date, value, known_basis, src_seq FROM driver_values ORDER BY src_seq, date")
    assert [(str(k), str(d), v) for k, d, v, _, _ in rows] == [
        ("2026-01-09", "2024-01-31", -0.25),
        ("2026-01-09", "2024-02-29", 0.1),
        ("2026-02-09", "2024-01-31", -0.2),
        ("2026-02-09", "2024-02-29", 0.1),
        ("2026-02-09", "2024-03-31", 0.5),
    ]
    assert {r[3:] for r in rows} == {("observed", 1), ("observed", 3)}


# -- the loader ------------------------------------------------------------------------------


def fill(w):
    """Items of every source, with a seed, a bad one, corrections and a delisting."""
    apple = seed(w, "AAPL", "Apple Inc.")
    w.put_gscpi("2026-03-01", MONTHS)
    w.archive.put("stooq", D("2026-03-01"), "daily.zip", b"zip", kind="prices")
    moved = ("XYZ", "Alpha Inc")
    for day, rows in zip(DAYS[:6], ([A, B], [A], [A], [A], [moved], [moved]), strict=True):
        w.put_listings(day, rows)
        w.load()
    w.put_listings(DAYS[6], [moved], nasdaq_rows=[])
    alpha = w.ids()["XYZ"]
    w.put_bars(
        "2026-03-11", ("AAPL", apple, chart("AAPL", WEEK)), ("XYZ", alpha, chart("XYZ", WEEK, first="1999-01-04"))
    )
    w.put_bars("2026-03-12", ("AAPL", apple, b"?"), ("XYZ", alpha, chart("XYZ", [*WEEK[:3], ("2026-01-08", 104.0, 7)])))
    w.put_gscpi("2026-03-12", MONTHS[:1])
    w.load()
    return apple


def test_loading_twice_changes_nothing(w):
    fill(w)
    before, generation = w.dump(), w.market.current()
    content = generation.path.read_bytes()
    assert w.load() == []
    assert w.dump() == before
    assert w.market.current() == generation
    assert generation.path.read_bytes() == content
    last = w.archive.items()[-1].seq
    assert generation.seq == last
    for ledger in (w.cat("SELECT seq FROM catalog_loads ORDER BY seq"), w.mkt("SELECT seq FROM loads ORDER BY seq")):
        assert ledger == [(i,) for i in range(1, last + 1)]


def test_other_sources_count_as_seen(w):
    w.archive.put("stooq", D("2026-03-01"), "daily.zip", b"zip", kind="prices")
    (result,) = w.load()
    assert (result.status, result.error, result.rows) == ("skipped", None, 0)
    assert w.mkt("SELECT * FROM loads") == w.cat("SELECT * FROM catalog_loads") == [(1, "skipped", None, 0)]


def test_seq_limit(w):
    fill(w)
    shutil.rmtree(w.market.directory)
    assert [r.seq for r in w.load(seq_limit=3)] == [1, 2, 3]
    assert w.market.current().seq == 3
    assert w.load(seq_limit=3) == []
    assert w.load()[0].seq == 4


def test_rebuild_gives_the_same_rows_and_ids(w):
    fill(w)
    before = w.dump()
    w.loader.rebuild()
    assert w.dump() == before


@pytest.mark.parametrize("store", ["market", "catalog"])
def test_each_store_catches_up_by_itself(w, store):
    fill(w)
    before = w.dump()
    if store == "market":
        shutil.rmtree(w.root / "market")
    else:
        for table in ("entity_attrs WHERE src_seq IS NOT NULL", "listing_state", "catalog_loads"):
            w.catalog.cursor().execute(f"DELETE FROM {table}")
    w.load()
    assert w.dump() == before


def test_rebuild_from_raw_alone(w, tmp_path_factory):
    apple = fill(w)
    root = tmp_path_factory.mktemp("restored")
    shutil.copytree(w.root / "raw", root / "raw")
    restored = World(root)
    restored.load()
    (old, old_market), (new, new_market) = w.dump(), restored.dump()
    assert new_market == old_market
    assert new["listing_state"] == old["listing_state"]
    assert [r[:2] for r in new["entities"]] == [r[:2] for r in old["entities"]]
    ours = [r for r in old["entity_attrs"] if r[8] is not None]
    # Without the seed's own facts, the adopted asset gets its listing date from its bars.
    extra = [r for r in new["entity_attrs"] if r not in ours]
    assert [r for r in ours if r not in new["entity_attrs"]] == []
    assert [(r[0], r[1], r[6]) for r in extra] == [(apple, "listed", "backfilled")]
    restored.catalog.close()


def test_a_damaged_item_fails_and_the_rest_goes_on(w):
    item = w.put_gscpi("2026-01-09", MONTHS)
    w.put_gscpi("2026-01-10", MONTHS)
    path = w.archive.path(item)
    path.write_bytes(bytes(len(path.read_bytes())))
    first, second = w.load()
    assert first.status == "failed" and "not the ones recorded" in first.error
    assert (second.status, second.rows) == ("loaded", 3)


def mutated(change):
    """A good answer with one thing changed in its JSON."""
    answer = json.loads(chart("BAD", WEEK))
    change(answer["chart"]["result"][0])
    return json.dumps(answer).encode()


def volumes(value):
    return lambda r: r["indicators"]["quote"][0].update(volume=[1000, value, 1200, 1300])


@pytest.mark.parametrize(
    "body",
    [
        b'{"chart":' + b"[" * 200_000,
        b'{"chart":{"result":null,"error":{"code":"Not Found","description":"\\ud800"}}}',
        b'{"chart":{"result":null,"error":"\\ud800"}}',
        mutated(lambda r: r["meta"].update(currency="\ud800")),
        mutated(volumes(-1e60)),
        mutated(volumes(-5)),
        chart("BAD", [(d, 1e308, 1) for d, _, _ in WEEK]).replace(
            b'"splits": {}', b'"splits": {"a": {"date": 1767800000, "numerator": 9, "denominator": 1}}'
        ),
        mutated(lambda r: r["events"].update(splits={"a": {"date": 1, "numerator": 1e308, "denominator": 1e-308}})),
    ],
)
def test_a_malformed_answer_fails_alone(w, body):
    w.put_bars("2026-01-09", ("BAD", E2, body), ("AAA", E1, chart("AAA", WEEK)))
    w.put_bars("2026-01-12", ("AAA", E1, chart("AAA", [*WEEK, ("2026-01-09", 104.0, 5)])))
    first, second = w.load()
    assert [first.status, second.status] == ["partial", "loaded"]
    assert [r.symbol for r in first.rejected] == ["BAD"]
    assert len(first.error) < 400 and first.error.encode()
    assert len(closes(w)) == 5


@pytest.mark.parametrize("currency", ["CAD", "GBp", None])
def test_only_prices_in_dollars_are_loaded(w, currency):
    w.put_bars("2026-01-09", ("BAD", E1, mutated(lambda r: r["meta"].update(currency=currency))))
    (result,) = w.load()
    assert result.status == "failed" and "not USD" in result.error
    assert closes(w) == []


def test_any_failure_of_a_parse_is_the_items_but_not_running_out_of_memory(w, monkeypatch):
    from analysis.ingest import gscpi

    def fails(error):
        def parse(_):
            raise error

        return parse

    w.put_gscpi("2026-01-09", MONTHS)
    with monkeypatch.context() as m:
        m.setattr(gscpi, "parse_gscpi", fails(MemoryError()))
        with pytest.raises(MemoryError):
            w.load()
        m.setattr(gscpi, "parse_gscpi", fails(AssertionError("odd \ud800")))
        (result,) = w.load()
    assert result.status == "failed" and "AssertionError" in result.error


def test_an_unreadable_item_waits_for_the_next_load(w):
    """A disk that is away for a while must not cost the item: a rebuild would have it."""
    put(w, "2026-01-09", WEEK)
    item = w.put_bars("2026-01-12", ("AAA", E1, chart("AAA", [*WEEK, ("2026-01-09", 104.0, 5)])))
    path = w.archive.path(item)
    path.rename(path.with_suffix(".away"))
    with pytest.raises(OSError, match="bars.zip"):
        w.load()
    assert w.market.current().seq == 1
    path.with_suffix(".away").rename(path)
    assert [r.status for r in w.load()] == ["loaded"]
    before = w.dump()
    w.loader.rebuild()
    assert w.dump() == before


def test_a_truncated_item_waits_for_the_next_load(w):
    """A restore that is under way. A rebuild gives it up, as it does one that is gone."""
    item = w.put_bars("2026-01-09", ("AAA", E1, chart("AAA", WEEK)))
    path = w.archive.path(item)
    whole = path.read_bytes()
    path.chmod(0o644)
    path.write_bytes(whole[:100])
    with pytest.raises(OSError, match="has 100 of"):
        w.load()
    assert w.market.current() is None
    path.write_bytes(whole)
    assert [r.status for r in w.load()] == ["loaded"]
    path.write_bytes(whole[:100])
    (result,) = w.loader.rebuild()
    assert result.status == "failed" and "are gone" in result.error


@pytest.mark.parametrize("name", ["g0000000002.duckdb", "g0000000002-v0.duckdb"])
def test_a_store_of_another_version_is_built_again(w, name):
    """One of an earlier commit has no version, and lacks a table."""
    put(w, "2026-01-09", WEEK, dividends=[("2026-01-07", 0.5)])
    put(w, "2026-01-12", [*WEEK, ("2026-01-09", 104.0, 5)], dividends=[("2026-01-07", 0.5)])
    before = w.dump()
    current = w.market.current().path
    for old in w.market.directory.glob("g*"):
        if old != current:
            old.unlink()
    current.chmod(0o644)
    with duckdb.connect(str(current)) as con:
        con.execute("DROP TABLE action_doubts")
    current.rename(w.market.directory / name)
    assert w.market.current() is None
    assert [r.status for r in w.load()] == ["loaded", "loaded"]
    assert w.dump() == before and not (w.market.directory / name).exists()
    assert put(w, "2026-01-13", WEEK).status == "loaded"


def test_a_rebuild_gives_up_an_item_that_is_gone(w):
    item = w.put_gscpi("2026-01-09", MONTHS)
    w.put_gscpi("2026-01-10", MONTHS)
    w.archive.path(item).unlink()
    first, second = w.loader.rebuild()
    assert first.status == "failed" and "are gone" in first.error
    assert second.status == "loaded"


def test_a_rebuild_that_fails_changes_nothing(w, monkeypatch):
    from analysis.ingest import load

    fill(w)
    before, real = w.dump(), load._write_bars

    def full(con, seq):
        if seq == w.archive.items()[-2].seq:
            raise duckdb.IOException("disk full")
        return real(con, seq)

    with monkeypatch.context() as m:
        m.setattr(load, "_write_bars", full)
        with pytest.raises(duckdb.IOException):
            w.loader.rebuild()
    assert w.dump() == before
    w.loader.rebuild()
    assert w.dump() == before
    assert not (w.root / ".rebuild").exists()
    assert len(list((w.root / "market").iterdir())) == 1


def restore(w, keep):
    """The archive as a backup of after item ``keep`` has it."""
    for item in w.archive.items(keep):
        w.archive.path(item).unlink()
        (w.root / "raw" / "_index" / f"{item.seq:010d}.json").unlink()


def test_an_archive_older_than_the_market_store_rebuilds_the_store(w):
    put(w, "2026-01-09", WEEK[:2])
    backup = w.root / "backup.duckdb"
    w.catalog.cursor().execute("CHECKPOINT")
    shutil.copy(w.root / "catalog.duckdb", backup)
    for day in ("2026-01-12", "2026-01-13"):
        put(w, day, WEEK)
    restore(w, 1)
    w.catalog.close()
    backup.rename(w.root / "catalog.duckdb")
    restored = World(w.root)
    restored.load()
    assert len(closes(restored)) == 2
    assert put(restored, "2026-01-14", WEEK[:3]).status == "loaded"
    assert len(closes(restored)) == 3
    restored.catalog.close()


def test_an_archive_older_than_the_catalog_is_refused(w):
    put(w, "2026-01-09", WEEK)
    put(w, "2026-01-12", WEEK)
    restore(w, 1)
    with pytest.raises(ArchiveBehind, match="rebuild"):
        w.load()
    w.loader.rebuild()
    assert put(w, "2026-01-13", WEEK).status == "loaded"


def test_trouble_of_our_own_is_not_the_items_fault(w, monkeypatch):
    put(w, "2026-01-09", WEEK)
    generation = w.market.current()
    from analysis.ingest import load

    def full(*_):
        raise duckdb.IOException("disk full")

    w.put_bars("2026-01-12", ("AAA", E1, chart("AAA", WEEK)))
    with monkeypatch.context() as m:
        m.setattr(load, "_write_actions", full)
        with pytest.raises(duckdb.IOException):
            w.load()
    assert w.market.current() == generation
    (result,) = w.load()
    assert (result.seq, result.status) == (2, "loaded")


def test_an_error_of_the_data_in_the_database_is_the_items(w, monkeypatch):
    from analysis.ingest import load

    real, calls = load._write_actions, []

    def once(con, seq):
        calls.append(seq)
        if len(calls) == 1:
            con.execute("SELECT CAST('x' AS BIGINT)")
        return real(con, seq)

    monkeypatch.setattr(load, "_write_actions", once)
    w.put_bars("2026-01-09", ("AAA", E1, chart("AAA", WEEK)))
    w.put_bars("2026-01-12", ("AAA", E1, chart("AAA", WEEK)))
    first, second = w.load()
    assert first.status == "failed" and "Conversion" in first.error
    assert second.status == "loaded"
    assert w.mkt("SELECT DISTINCT src_seq FROM bars") == [(2,)]


def test_names_start_with_the_utc_time(w):
    item = w.put_gscpi("2026-01-09", MONTHS)
    assert (item.name, item.day) == ("120000000Z-gscpi.xls", D("2026-01-09"))
    at = datetime(2026, 1, 9, 21, 33, 5, 123456, UTC)
    assert w.put_bars(at, ("AAA", E1, b"x")).name == "213305123Z-bars.zip"
    assert w.put_listings(DAYS[0], [A]).name == "030000000Z-listings.zip"
    assert len(FILLER) == 6
