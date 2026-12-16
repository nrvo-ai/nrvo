"""What the SEC's answers become in the catalog: links, names, industry codes and proposals of joins."""

from datetime import date, timedelta

import pytest
from market_items import World, chart
from sec_items import (
    accession,
    cik,
    header_body,
    page_body,
    put_headers,
    put_pages,
    put_submissions,
    put_tickers,
    submissions_body,
)

from analysis.ingest import sec
from analysis.ingest.companies import company_id, name_history, wanted
from analysis.ingest.sec import FormerName
from analysis.store.catalog import known_attrs_sql, visible_attrs_sql

FB, META = "Facebook, Inc. - Class A Common Stock", "Meta Platforms, Inc. - Class A Common Stock"
C = company_id(cik(42))
DAYS = ["2026-03-02", "2026-03-03", "2026-03-04", "2026-03-05", "2026-03-06", "2026-03-09", "2026-03-10", "2026-03-11"]


@pytest.fixture(autouse=True)
def short_lists(monkeypatch):
    monkeypatch.setattr(sec, "MIN_TICKERS", 1)


@pytest.fixture
def world(tmp_path):
    w = World(tmp_path)
    yield w
    w.catalog.close()


def listings(world, *days):
    """``days``: (day, the rows of that day's file besides the usual ones)."""
    for day, rows in days:
        world.put_listings(day, rows)
        world.load()


def load(world):
    (result,) = world.load()
    return result


def seen(world, id, day, masked=False):
    sql = visible_attrs_sql(date.fromisoformat(day), masked)
    return dict(world.cat(f"SELECT attr, value FROM ({sql}) WHERE entity_id = ?", id))


def joins(world):
    return world.cat("SELECT verdict, reason FROM join_proposals ORDER BY src_seq, old_id, new_id")


def rename(
    world,
    before=((42, "Facebook Inc", "FBK"),),
    after=((42, "Meta Platforms, Inc.", "META"),),
    old=FB,
    new=META,
    others=(),
    others_after=None,
    prices=(100.0, 103.0),
    split=None,
):
    """FB leaves the files on the third day and META comes; the SEC's list is read every evening."""
    others_after = others if others_after is None else others_after
    ids = {}
    for i, day in enumerate(DAYS):
        rows = [("FBK", old), *others] if i < 2 else [("META", new), *others_after]
        listings(world, (day, rows))
        ids |= world.ids()
        if i == 2 and prices:
            world.put_bars(day, ("FBK", ids["FBK"], chart("FBK", [(d, prices[0], 900) for d in DAYS[:2]])))
            splits = [(day, *split)] if split else []
            world.put_bars(DAYS[3], ("META", ids["META"], chart("META", [(day, prices[1], 900)], splits=splits)))
            world.load()
        if rows_of := before if i < 2 else after:
            put_tickers(world, day, *rows_of)
            world.load()
    return ids["FBK"], ids["META"]


# -- links -----------------------------------------------------------------------------------


def test_a_listed_asset_gets_its_company(world):
    listings(world, (DAYS[0], [("BRK.B", "Berkshire Hathaway Inc. Class B"), ("ZZZ", "Nobody Corp")]))
    put_tickers(world, DAYS[0], (42, "BERKSHIRE HATHAWAY INC", "BRK-B"), (43, "Unlisted Inc", "UNL"))
    load(world)
    brk = world.ids()["BRK.B"]
    c = company_id(cik(42))
    assert world.facts(brk)[-1] == ("company", c, DAYS[0], DAYS[0])
    assert world.facts(c) == [("cik", cik(42), DAYS[0], DAYS[0]), ("name", "BERKSHIRE HATHAWAY INC", DAYS[0], DAYS[0])]
    assert world.cat("SELECT kind FROM entities WHERE id = ?", c) == [("company",)]
    assert world.cat("SELECT count(*) FROM entities WHERE kind = 'company'") == [(1,)]
    # Nothing new in the next list: no fact.
    put_tickers(world, DAYS[1], (42, "BERKSHIRE HATHAWAY INC", "BRK-B"))
    assert load(world).rows == 0


def test_a_list_that_still_names_the_former_holder_links_nothing(world):
    """AAA passes from Alpha to Beta, and the SEC's list says Alpha for some days more."""
    listings(world, (DAYS[0], [("AAA", "Alpha Inc Common Stock")]), (DAYS[1], [("AAA", "Beta Corp Common Stock")]))
    put_tickers(world, DAYS[1], (42, "Alpha Inc", "AAA"))
    load(world)
    assert "company" not in seen(world, world.ids()["AAA"], DAYS[1])
    put_tickers(world, DAYS[2], (43, "Beta Corp", "AAA"))
    load(world)
    assert seen(world, world.ids()["AAA"], DAYS[2])["company"] == company_id(cik(43))


def test_a_link_reaches_back_to_the_first_filing_as_backfilled(world):
    listings(world, (DAYS[0], [("ALP", "Alpha Inc Common Stock")]))
    put_tickers(world, DAYS[0], (42, "Alpha Inc", "ALP"))
    put_submissions(
        world, DAYS[0], (42, submissions_body(42, "Alpha Inc", filings=[(accession(42, 2012), "10-K", "2012-02-01")]))
    )
    world.load()
    id = world.ids()["ALP"]
    assert seen(world, id, "2015-01-01")["company"] == C
    assert "company" not in seen(world, id, "2012-01-31")
    assert "company" not in seen(world, id, "2015-01-01", masked=True)
    assert seen(world, id, DAYS[0], masked=True)["company"] == C


# -- names and codes -------------------------------------------------------------------------


def test_names_between_filings_and_spellings_used_for_a_day():
    def f(name, a, b):
        return FormerName(name, date.fromisoformat(a), date.fromisoformat(b))

    s = sec.parse_submissions(
        submissions_body(42, "Apple Inc.", filings=[(accession(42, 2012), "10-K", "2012-02-01")]), cik(42)
    )
    assert name_history(s) == [("Apple Inc.", date(2012, 2, 1), None)]
    former = [f("APPLE INC", "2007-01-10", "2019-08-05"), f("APPLE COMPUTER INC", "1994-01-26", "2007-01-04"),
              f("APPLE COMPUTER INC/ FA", "1997-07-28", "1997-07-28")]  # fmt: skip
    s = sec.parse_submissions(
        submissions_body(42, "Apple Inc.", former=[(x.name, *map(str, (x.since, x.until))) for x in former]), cik(42)
    )
    assert name_history(s) == [
        ("APPLE COMPUTER INC", date(1994, 1, 26), date(2007, 1, 10)),
        ("APPLE COMPUTER INC/ FA", date(1997, 7, 28), date(1997, 7, 29)),
        ("APPLE INC", date(2007, 1, 10), date(2019, 8, 6)),
        ("Apple Inc.", date(2019, 8, 6), None),
    ]


def test_names_codes_and_filings_of_a_company(world):
    body = submissions_body(
        42,
        "Riot Platforms, Inc.",
        former=[("Bioptix, Inc.", "2016-12-01", "2017-09-29"), ("Riot Blockchain, Inc.", "2017-10-04", "2022-12-19")],
        filings=[(accession(42, 2026), "10-K", "2026-03-02"), (accession(42, 2026, 2), "10-Q", "2026-02-01")],
        pages=[(1, 599, "2002-02-07", "2013-03-24")],
        sic="6199",
    )
    put_submissions(world, DAYS[2], (42, body))
    assert load(world).status == "loaded"
    for day, name in (("2016-11-30", None), ("2017-01-01", "Bioptix, Inc."), ("2017-10-01", "Bioptix, Inc."),
                      ("2022-12-19", "Riot Blockchain, Inc."), ("2022-12-20", "Riot Platforms, Inc.")):  # fmt: skip
        assert seen(world, C, day).get("name") == name
        assert "name" not in seen(world, C, day, masked=True)
    assert "sic" not in seen(world, C, DAYS[1]) and seen(world, C, DAYS[2])["sic"] == "6199"
    today = date.fromisoformat(DAYS[2])
    assert [w.about for w in wanted(world.catalog.cursor(), "headers", [C], today)] == [accession(42, 2026)]
    (page,) = wanted(world.catalog.cursor(), "pages", None, today)
    old = [(accession(42, 2013), "10-K", "2013-03-20"), (accession(42, 2009), "10-K", "2009-03-16")]
    put_pages(world, DAYS[2], (42, 1, page_body(old)))
    load(world)
    assert not wanted(world.catalog.cursor(), "pages", None, today)
    assert [w.about[11:13] for w in wanted(world.catalog.cursor(), "headers", None, today)] == ["26", "13", "09"]
    # The same again writes no fact; a page that has grown is read again.
    put_submissions(world, DAYS[3], (42, body))
    assert load(world).rows == 0
    put_submissions(world, DAYS[4], (42, body.replace(b"599", b"600")))
    load(world)
    assert [w.about for w in wanted(world.catalog.cursor(), "pages", None, today)] == [page.about]


def test_a_code_is_known_from_the_acceptance_of_the_report(world):
    """Accepted at 20:00 in New York, the next day in UTC; a report without a time counts from the day after."""
    old, new, oldest = accession(42, 2017), accession(42, 2025), accession(42, 1996)
    put_headers(
        world,
        DAYS[0],
        (42, new, header_body(42, new, "Riot Platforms, Inc.", "6199", "20250129200050", "20250130")),
        (42, old, header_body(42, old, "Bioptix, Inc.", "2835", "20170331163427", "20170331")),
        (42, oldest, header_body(42, oldest, "BIOPTIX INC", None, None, "19961219")),
    )
    assert load(world).rows == 5
    for masked in (False, True):
        for day, code in (("2017-03-30", None), ("2017-03-31", "2835"), ("2025-01-29", "2835"), ("2025-01-30", "6199")):
            assert seen(world, C, day, masked).get("sic") == code
        assert "name" not in seen(world, C, "1996-12-19", masked)
        assert seen(world, C, "1996-12-20", masked)["name"] == "BIOPTIX INC"


def test_reports_in_any_order_give_the_same_history(tmp_path):
    reports = [(y, code) for y, code in ((2010, "1000"), (2015, "2000"), (2020, "1000"))]
    histories = []
    for k, order in enumerate((reports, reports[::-1], [reports[0], reports[2], reports[1]])):
        world = World(tmp_path / str(k))
        for day, (y, code) in zip(DAYS, order, strict=False):
            a = accession(42, y)
            put_headers(world, day, (42, a, header_body(42, a, "A Inc", code, f"{y}0601120000", f"{y}0601")))
            world.load()
        histories.append([seen(world, C, f"{y}-12-31")["sic"] for y in range(2010, 2022)])
        world.catalog.close()
    assert histories[0] == histories[1] == histories[2] == ["1000"] * 5 + ["2000"] * 5 + ["1000"] * 2


def test_a_bad_answer_fails_alone_and_waits(world):
    good, bad = accession(42, 2025), accession(42, 2024)
    filings = [(good, "10-K", "2025-01-30"), (bad, "10-K", "2024-01-30")]
    put_submissions(world, DAYS[0], (42, submissions_body(42, "Alpha Inc", filings=filings)), (43, b"<html>"))
    result = load(world)
    assert result.status == "partial" and [r.symbol for r in result.rejected] == [cik(43)]
    put_headers(world, DAYS[0], (42, good, header_body(42, good, "Alpha Inc")), (42, bad, b"<Error>"))
    assert load(world).status == "partial"
    day = date.fromisoformat(DAYS[0])
    for days, left in ((0, []), (27, []), (28, [bad])):
        assert [w.about for w in wanted(world.catalog.cursor(), "headers", None, day + timedelta(days=days))] == left


# -- proposals of joins ----------------------------------------------------------------------


def test_a_change_of_name_and_ticker_is_proposed_and_changes_nothing(world):
    old, new = rename(world)
    assert old != new and joins(world) == [("proposed", None)]
    assert world.cat("SELECT * FROM aliases") == [] and world.catalog.live_ids(date.max) == {}
    ((*ids, company, at),) = world.cat("SELECT old_id, new_id, company_id, CAST(found_at AS DATE) FROM join_proposals")
    assert (ids, company, str(at)) == ([old, new], C, "2026-03-10")  # the fifth file day without FB
    evidence = world.cat(
        "SELECT old_symbol, old_name, new_symbol, new_name, CAST(left_on AS VARCHAR), CAST(came_on AS VARCHAR), "
        "old_close, CAST(old_close_on AS VARCHAR), new_close, CAST(new_close_on AS VARCHAR), split FROM join_proposals"
    )
    assert evidence == [
        ("FBK", FB, "META", META, DAYS[2], DAYS[2], 100.0, DAYS[1], 103.0, DAYS[2], 1.0),
    ]  # fmt: skip
    before = world.dump()
    world.loader.rebuild()
    assert world.dump() == before


def test_a_new_name_on_the_same_ticker_is_proposed(world):
    ids = []
    for i, day in enumerate(DAYS):
        name, sec_name = ("Square Alpha Inc.", "Square Alpha, Inc.") if i < 2 else ("Block Corp", "Block Corp")
        listings(world, (day, [("SQ", f"{name} Common Stock")]))
        ids.append(world.ids()["SQ"])
        if i == 1:
            world.put_bars(day, ("SQ", ids[0], chart("SQ", [(d, 70.0, 900) for d in DAYS[:2]])))
        put_tickers(world, day, (42, sec_name, "SQ"))
        world.load()
    assert [v for v, _ in joins(world)] == ["unsure"]
    # For a week the source may still give the former holder's bars under the symbol.
    world.put_bars("2026-03-13", ("SQ", ids[2], chart("SQ", [(d, 70.0, 900) for d in DAYS[2:]])))
    world.load()
    put_tickers(world, "2026-03-13", (42, sec_name, "SQ"))
    world.load()
    assert world.cat("SELECT old_id, new_id, old_symbol, verdict FROM join_proposals ORDER BY src_seq") == [
        (ids[1], ids[2], "SQ", "unsure"),
        (ids[1], ids[2], "SQ", "proposed"),
    ]


ADS = "American Depositary Shares, each representing two Ordinary Shares"


@pytest.mark.parametrize(
    "changes",
    [
        {"others": [("FBK$A", "Facebook, Inc. Series A Preferred Stock")]},
        {"others": [("FBKW", "Facebook, Inc. - Warrants")], "others_after": [("METW", "Meta Platforms, Inc. Warrant")]},
        {"old": "Facebook, Inc. Common Stock, $0.001 par value", "new": "Meta Platforms, Inc. Common Stock"},
        {"old": f"Facebook Inc. {ADS}", "new": f"Meta Platforms, Inc. {ADS}"},
        {"prices": (100.0, 51.0), "split": (2, 1)},
        {"prices": (0.50, 9.0), "split": (1, 20)},
    ],
)
def test_what_is_plainly_the_same_share_is_proposed(world, changes):
    rename(world, **changes)
    assert joins(world) == [("proposed", None)]


def named(old, new):
    return {"old": f"Facebook, Inc. {old}", "new": f"Meta Platforms, Inc. {new}"}


NOT_PLAIN, NOT_ALIKE = "not plainly common stock", "describes them differently"


@pytest.mark.parametrize(
    ("changes", "reason"),
    [
        # The old asset was never linked: the list was first read after it had left.
        ({"before": ()}, "only the name connects them"),
        # The company became another one for the SEC.
        ({"before": ((41, "Facebook Inc", "FBK"),)}, "two company numbers"),
        # What the SEC's list calls the symbol is not what the exchange does.
        ({"after": ((42, "Wholly Other Corp", "META"),)}, "the exchange's name differs"),
        # The list goes on with the old ticker, and the former name is the SEC's.
        ({"after": ((42, "Meta Platforms, Inc.", "FBK"),)}, "the SEC's list does not give META"),
        (named("4.50% Notes due 2029", "5.25% Notes due 2033"), NOT_PLAIN),
        (named("Series A Preferred Stock", "Series B Preferred Stock"), NOT_PLAIN),
        (named("Series 2019A", "Series 2026B"), NOT_PLAIN),
        (named(ADS, "Depositary Shares, each representing 1/40th of a share of Preferred Stock"), NOT_PLAIN),
        (named(ADS, "American Depositary Shares, each representing one Preferred Share"), NOT_PLAIN),
        (named(ADS, "American Depositary Shares, each representing ten Ordinary Shares"), NOT_ALIKE),
        (named("Common Stock", "Common Stock Purchase Warrants"), NOT_PLAIN),
        (named("Common Stock", "6.5% Trust Capital Securities"), NOT_PLAIN),
        (named("Common Stock", "Class B Common Stock"), NOT_ALIKE),
        (named("Class A Common Stock", "Class B Common Stock"), NOT_ALIKE),
        (named("Common Stock", "Ordinary Shares"), NOT_ALIKE),
        (named("Voting Common Stock", "Non-Voting Common Stock"), NOT_PLAIN),
        (named("Ordinary Share", "Ordinary Share and Right Unit"), NOT_PLAIN),
        (named("Common Stock", "New Common Stock") | {"prices": (0.20, 25.0)}, NOT_PLAIN),
        (named("Common Stock", "Something Else"), NOT_PLAIN),
        (named("Common Stock", "Common Stock") | {"prices": (0.20, 25.0)}, "from 0.2 to 25 over the change"),
        ({"prices": (100.0, 50.0)}, "from 100 to 50 over the change"),
        ({"prices": (100.0, 100.0), "split": (2, 1)}, "with a split of 2:1"),
        ({"prices": None}, "no closes within 10 days"),
        ({"others_after": [("METB", "Meta Platforms, Inc. - Class B Common Stock")]}, "another share of the company"),
        (
            {"others": [("FBKB", "Facebook, Inc. - Class B Common Stock")], "others_after": []},
            "another share of the company",
        ),
    ],
)  # fmt: skip
def test_what_leaves_a_doubt_is_reported_with_it(world, changes, reason):
    former = [("Facebook Inc", "2005-05-06", "2026-03-03")]
    put_submissions(world, "2026-03-01", (42, submissions_body(42, "Meta Platforms, Inc.", former=former)))
    old, new = rename(world, **changes)
    found = dict(world.cat("SELECT old_id || new_id, verdict || ': ' || reason FROM join_proposals ORDER BY src_seq"))
    assert found[old + new].startswith("unsure: ") and reason in found[old + new]
    assert "proposed" not in {v for v, _ in joins(world)}


def test_another_company_under_a_like_name_is_no_pair(world):
    rename(world, after=((77, "Meta Platforms, Inc.", "META"),))
    assert joins(world) == []


def test_a_gap_between_the_two_is_not_certain(world):
    for i, day in enumerate(DAYS):
        rows = [("FBK", FB)] if i < 2 else [("META", META)] if i > 2 else []
        listings(world, (day, rows))
        put_tickers(world, day, (42, "Facebook Inc", "FBK") if i < 2 else (42, "Meta Platforms, Inc.", "META"))
        world.load()
    ((verdict, reason),) = joins(world)
    assert verdict == "unsure" and "came on 2026-03-05 and the old one left on 2026-03-04" in reason


def test_a_pair_is_withdrawn_when_the_old_one_is_listed_again(world):
    rename(world)
    listings(world, ("2026-03-12", [("FBK", FB)]))
    put_tickers(world, "2026-03-12", (42, "Facebook Inc", "FBK"))
    world.load()
    assert joins(world) == [("proposed", None), ("withdrawn", "the old one is listed again")]


def test_funds_are_never_a_pair(world):
    for i, day in enumerate(DAYS):
        name = ("Alpha Fund ETF", "OLDF") if i < 2 else ("Beta Fund ETF", "NEWF")
        listings(world, (day, [(name[1], name[0], True)]))
        put_tickers(world, day, (42, name[0], name[1]))
        world.load()
    assert joins(world) == []


# -- as of a day -----------------------------------------------------------------------------


def test_later_items_change_nothing_before_their_day(world):
    """What is known by the end of D is the same before and after everything that comes later, but for what is filled
    in afterwards and says so."""

    def facts(day):
        sql = known_attrs_sql(date.fromisoformat(day), masked=True)
        return world.cat(f"SELECT * FROM ({sql}) ORDER BY ALL")

    listings(world, (DAYS[0], [("FBK", FB)]), (DAYS[1], [("FBK", FB)]))
    put_tickers(world, DAYS[1], (42, "Facebook Inc", "FBK"))
    world.load()
    before = facts(DAYS[1])
    former = [("Facebook Inc", "2005-05-06", "2026-03-03")]
    for i, day in enumerate(DAYS[2:]):
        listings(world, (day, [("META", META)]))
        put_tickers(world, day, (42, "Meta Platforms, Inc.", "META"))
        filed = accession(42, 2026, i + 1)
        put_submissions(
            world,
            day,
            (42, submissions_body(42, "Meta Platforms, Inc.", former=former, filings=[(filed, "10-K", day)])),
        )
        stamp = day.replace("-", "")
        put_headers(
            world, day, (42, filed, header_body(42, filed, "Meta Platforms, Inc.", "7370", f"{stamp}110000", stamp))
        )
        world.load()
    assert [v for v, _ in joins(world)] == ["unsure"]  # no prices here
    assert facts(DAYS[1]) == before


def test_prices_do_not_depend_on_items_of_the_sec(tmp_path):
    """The market store of an archive with the SEC's items among the others has the same rows as of one without."""
    stores = []
    for k in (0, 1):
        world = World(tmp_path / str(k))
        listings(world, (DAYS[0], [("ALP", "Alpha Inc Common Stock")]))
        if k:
            put_tickers(world, DAYS[0], (42, "Alpha Inc", "ALP"))
        world.put_bars(DAYS[1], ("ALP", world.ids()["ALP"], chart("ALP", [(DAYS[0], 10.0, 500)])))
        world.load()
        stores.append(
            [world.mkt(f"SELECT * EXCLUDE (src_seq) FROM {t}") for t in ("bars", "corporate_actions", "series")]
        )
        assert world.market.current().seq == 2 + k
        world.catalog.close()
    assert stores[0] == stores[1] and stores[0][0]
