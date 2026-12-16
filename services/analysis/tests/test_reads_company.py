"""The reads of companies, over stores loaded from synthetic answers of the SEC."""

import json

import pytest
from sec_items import accession, cik, header_body, put_headers, put_submissions, put_tickers, submissions_body
from test_companies import DAYS, FB, META, C, load, rename
from test_reads_market import Desk, evening

from analysis.ingest import sec
from analysis.reads import mask_id
from analysis.store.decisions import undo

PROFILE = {
    "companyId": C,
    "linkBasis": "observed",
    "cik": cik(42),
    "name": "Meta Platforms, Inc.",
    "sic": "7370",
    "sicBasis": "published",
    "division": "I",
    "divisionName": "Services",
    "majorGroup": "73",
    "majorGroupName": "Business Services",
    "industryGroup": "737",
}
OLD_FILING, NEW_FILING = accession(42, 2015), accession(42, 2026)


@pytest.fixture
def desk(tmp_path, monkeypatch):
    """Facebook's reports of 2015 (code 7372) and 2026 (7370), a change of name and ticker, and the join."""
    monkeypatch.setattr(sec, "MIN_TICKERS", 1)
    d = Desk(tmp_path / "desk")
    former = [("Facebook Inc", "2012-02-01", "2026-03-03")]
    put_submissions(d, "2026-03-01", (42, submissions_body(42, "Facebook Inc", sic="7372", filings=[
        (OLD_FILING, "10-K", "2015-01-29")])))  # fmt: skip
    put_headers(
        d,
        "2026-03-01",
        (42, OLD_FILING, header_body(42, OLD_FILING, "Facebook Inc", "7372", "20150129120000", "20150129")),
    )
    d.load()
    d.old, d.new = rename(d)
    d.confirm(d.old, d.new, now=evening("2026-03-11"))
    put_submissions(d, "2026-03-12", (42, submissions_body(42, "Meta Platforms, Inc.", former, sic="7370")))
    put_headers(
        d,
        "2026-03-12",
        (42, NEW_FILING, header_body(42, NEW_FILING, "Meta Platforms, Inc.", "7370", "20260312090000", "20260312")),
    )
    d.load()
    d.run()
    yield d
    d.close()


def test_profile(desk):
    rows = desk.read("company.profile", {"ids": [desk.new, C, desk.old, "e_nobody"]}, asOf="2026-03-12")
    known = {"sicKnownAt": "2026-03-12T13:00:00.000Z"}
    assert {r.pop("entityId"): r for r in rows} == {
        desk.new: PROFILE | known,
        desk.old: PROFILE | known,
        C: PROFILE | known | {"linkBasis": None},
    }
    # Before the join the old id is an asset of its own, with the same company.
    (old,) = desk.read("company.profile", {"ids": [desk.old]}, asOf="2026-03-03")
    assert (old["companyId"], old["name"], old["sic"]) == (C, "Facebook Inc", "7372")
    assert desk.read("company.profile", {"ids": [desk.new]}, asOf="2014-12-31") == []
    (back,) = desk.read("company.profile", {"ids": [C]}, asOf="2016-01-01")
    assert (back["sic"], back["sicBasis"], back["majorGroupName"]) == ("7372", "published", "Business Services")


def test_an_asset_without_a_company_says_so(desk):
    (row,) = desk.read("company.profile", {"ids": [desk.ids()["AAPL"]]})
    assert row.pop("entityId") == desk.ids()["AAPL"] and set(row.values()) == {None}


def test_masked_profile(desk):
    desk.run(at="2015-01-01T00:00:00.000Z")
    more = {"asOf": "2026-03-12", "mask": "w1"}
    (row,) = desk.read("company.profile", {"ids": [desk.new]}, **more)
    hidden = {"companyId": mask_id("mask-key", "w1", C), "cik": None, "name": None, "sicKnownAt": None}
    assert row == {"entityId": mask_id("mask-key", "w1", desk.new)} | PROFILE | hidden
    # The link was first seen in 2026, so before that only the company itself has its industry.
    (early,) = desk.read("company.profile", {"ids": [C]}, asOf="2016-01-01", mask="w1")
    assert early["sic"] == "7372"
    assert desk.read("company.profile", {"ids": [desk.old]}, asOf="2016-01-01", mask="w1") == []


def test_history(desk):
    rows = desk.read("company.history", {"ids": [desk.old], "attrs": ["ticker", "name", "sic"]}, asOf="2026-03-12")
    assert {r["entityId"] for r in rows} == {desk.old}
    told = [(r["sourceId"], r["value"], r["validFrom"], r["knownBasis"]) for r in rows if r["attr"] == "ticker"]
    assert (desk.old, "FBK", DAYS[0], "published") in told and (desk.new, "META", DAYS[2], "published") in told
    names = [(r["value"], r["validFrom"], r["validTo"]) for r in rows if r["sourceId"] == C and r["attr"] == "name"]
    assert ("Facebook Inc", "2012-02-01", "2026-03-04") in names
    codes = [(r["value"], r["validFrom"], r["knownBasis"]) for r in rows if r["attr"] == "sic"]
    assert codes[0] == ("7372", "2015-01-29", "published") and codes[-1] == ("7370", "2026-03-12", "published")
    # Nothing of what came later.
    early = desk.read("company.history", {"ids": [desk.old]}, asOf="2026-03-03")
    assert "META" not in json.dumps(early) and "2026-03-04" not in json.dumps([r["validFrom"] for r in early])


def test_an_end_that_was_still_to_come_is_not_told(desk):
    """On the last day of a name nobody knew that it was the last one."""

    def names(day):
        rows = desk.read("company.history", {"ids": [C], "attrs": ["name"]}, asOf=day)
        return [r["validTo"] for r in rows if r["value"] == "Facebook Inc" and r["validFrom"] == "2012-02-01"]

    assert (names("2026-03-03"), names("2026-03-04")) == ([None], ["2026-03-04"])


def test_masked_history_has_codes_only(desk):
    again = accession(42, 2026, 2)
    put_headers(
        desk, "2026-03-13", (42, again, header_body(42, again, "Meta Platforms", "7370", "20260312100000", "20260312"))
    )
    desk.load()
    desk.run(at="2015-01-01T00:00:00.000Z")
    rows = desk.read("company.history", {"ids": [desk.new, C]}, asOf="2026-03-12", mask="w1")
    assert rows and {(r["attr"], r["knownAt"]) for r in rows} == {("sic", None)}
    assert "backfilled" not in {r["knownBasis"] for r in rows}
    # Two reports with two codes; another with the same code leaves no trace, and no day says when they were filed.
    asset = mask_id("mask-key", "w1", desk.new)
    told = [(r["value"], r["validFrom"], r["validTo"]) for r in rows if r["entityId"] == asset]
    assert told == [("7372", None, None), ("7370", None, None)]
    assert {r["sourceId"] for r in rows} == {mask_id("mask-key", "w1", C)}
    assert desk.read("company.history", {"ids": [C], "attrs": ["name"]}, asOf="2026-03-12", mask="w1") == []


def test_a_day_is_answered_alike_before_and_after_later_items(desk):
    """Every day of the change, from the last run and from one whose frozen catalog ended there."""

    def answers(day, **more):
        return [
            desk.read(name, {"ids": [desk.old, desk.new, C]}, asOf=day, **more)
            for name in ("company.profile", "company.history", "entity.attrs", "bars.series")
            if name != "bars.series" or desk.market.current()
        ]

    desk.run(at="2015-01-01T00:00:00.000Z")
    days = DAYS[1:]
    before = {d: answers(d, mask="w1") for d in days}, {d: answers(d) for d in days}
    later = accession(42, 2026, 9)
    put_tickers(desk, "2026-06-01", (42, "Other Name Corp", "META"))
    put_headers(
        desk, "2026-06-01", (42, later, header_body(42, later, "Other Name Corp", "1311", "20260601090000", "20260601"))
    )
    desk.load()
    desk.run(at="2015-01-01T00:00:00.000Z")
    assert ({d: answers(d, mask="w1") for d in days}, {d: answers(d) for d in days}) == before
    (now,) = desk.read("company.profile", {"ids": [desk.new]}, asOf="2026-06-01")
    assert (now["sic"], now["name"]) == ("1311", "Other Name Corp")


def test_coverage(desk):
    (row,) = desk.read("company.coverage")
    note = row.pop("note")
    assert "since 2026-03-02" in note and "another name" in note
    assert row == {
        "listed": 9, "listedEtfs": 1, "withCompany": 1, "etfsWithCompany": 0,
        "companies": 1, "companiesRead": 1, "companiesFailed": 0, "oldestRead": "2026-03-12",
        "companiesWithReportedSic": 1, "firstReportedSic": "2015-01-29",
        "reportsRead": 1, "reportsWaiting": 0, "reportsFailed": 0, "pagesWaiting": 0, "pagesFailed": 0,
        "joined": 1, "joinsProposed": 0, "joinsUnsure": 0, "joinsSetAside": 0, "linkedSince": "2026-03-02",
    }  # fmt: skip
    (join,) = desk.read("company.coverage", {"by": "joins"})
    assert join == {
        "oldId": desk.old, "newId": desk.new, "companyId": C, "status": "joined", "reason": None,
        "since": "2026-03-04", "decidedAt": "2026-03-11T22:00:00.000Z", "foundAt": "2026-03-10T12:00:00.000Z",
        "oldSymbol": "FBK", "oldName": FB, "newSymbol": "META", "newName": META,
        "leftOn": "2026-03-04", "cameOn": "2026-03-04", "oldClose": 100.0, "newClose": 103.0, "split": 1.0,
    }  # fmt: skip
    (join,) = desk.read("company.coverage", {"by": "joins"}, asOf="2026-03-10")
    assert (join["status"], join["since"], join["decidedAt"]) == ("proposed", None, None)
    undo(desk.catalog, desk.old, desk.new, now=evening("2026-03-12"))
    assert desk.read("company.coverage", {"by": "joins"}, asOf="2026-03-12")[0]["status"] == "undone"
    assert desk.read("company.coverage", {"by": "joins"}, asOf="2026-03-09") == []
    assert desk.refused("company.coverage", mask="w1", asOf="2026-03-12") == ("hindsight", True, 422)


def test_coverage_without_the_secs_list(tmp_path):
    desk = Desk(tmp_path)
    desk.put_listings(DAYS[0], [("META", META)])
    load(desk)
    desk.run()
    (row,) = desk.read("company.coverage")
    assert row["companies"] == row["withCompany"] == 0 and "no asset has a company" in row["note"]
    desk.close()


@pytest.mark.parametrize("table", ["companies", "company_filings", "company_pages", "join_proposals", "sec_misses"])
def test_the_bookkeeping_is_out_of_reach_of_a_query(desk, table):
    for name in (table, f"cat.{table}", f"main.{table}"):
        with pytest.raises(Exception, match="(?i)refused|not|only"):
            desk.query(f"SELECT * FROM {name}")
