"""The ``companies`` source of an ingest, on a fake SEC."""

import json
import logging
from datetime import timedelta

import httpx
import pytest
from fake_sources import Service
from sec_items import accession, cik, header_body, page_body, page_name, submissions_body, tickers_body

from analysis.ingest import companies, companies_job, sec

CONTACT = "Test Desk test-contact"
# The SEC's number of each listed asset of the fake exchange files.
ZIM, BRK = 1, 2


class Sec:
    """Answers for sec.gov: two companies, ZIM with two reports on an older page."""

    def __init__(self):
        self.asked: list[str] = []
        self.agents: set[str] = set()
        self.instead: dict[str, httpx.Response] = {}
        self.files = {
            "company_tickers_exchange.json": tickers_body(
                (ZIM, "ZIM Integrated Shipping", "ZIM"), (BRK, "BERKSHIRE HATHAWAY INC", "BRK-B")
            ),
            f"CIK{cik(ZIM)}.json": submissions_body(
                ZIM,
                "ZIM Integrated Shipping",
                filings=[(accession(ZIM, 2025), "20-F", "2025-03-12")],
                pages=[(1, 2, "2010-01-04", "2012-03-01")],
                sic="4412",
            ),
            f"CIK{cik(BRK)}.json": submissions_body(BRK, "BERKSHIRE HATHAWAY INC", sic="6331"),
            page_name(ZIM, 1): page_body([(accession(ZIM, y), "20-F", f"{y}-03-01") for y in (2012, 2011)]),
            **{
                f"{accession(ZIM, y)}.txt": header_body(
                    ZIM, accession(ZIM, y), "ZIM LTD", code, f"{y}0301120000", f"{y}0301"
                )
                for y, code in ((2011, "4400"), (2012, "4412"), (2025, "4412"))
            },
        }

    def answer(self, request):
        what = request.url.path.rpartition("/")[2]
        self.asked.append(what)
        self.agents.add(request.headers["user-agent"])
        if what in self.instead:
            return self.instead[what]
        return httpx.Response(200, content=self.files[what]) if what in self.files else httpx.Response(404)


class Desk(Service):
    def __init__(self, root, contact=CONTACT):
        self.sec = Sec()
        super().__init__(root, sec_contact=contact)

    def _answer(self, request):
        if request.url.host.endswith("sec.gov"):
            self.requests.append(request.url)
            return self.sec.answer(request)
        assert CONTACT not in str(request.headers)
        return super()._answer(request)

    def companies(self, key, **more):
        ingest, sources = self.ingest(key, sources=["listings", "companies"], **more)
        return ingest, sources["companies"]


@pytest.fixture(autouse=True)
def short_lists(monkeypatch):
    monkeypatch.setattr(sec, "MIN_TICKERS", 1)


@pytest.fixture
def desk(tmp_path):
    d = Desk(tmp_path)
    yield d
    d.close()


def test_without_a_contact_the_sec_is_not_asked(tmp_path):
    desk = Desk(tmp_path, contact=None)
    ingest, sources = desk.ingest("one", symbols=["ZIM"])
    assert ingest.status == "done" and sources["bars"].status == "done"
    assert sources["companies"].status == "unconfigured" and "SEC_CONTACT" in sources["companies"].message
    assert desk.sec.asked == []
    alone, _ = desk.ingest("two", sources=["companies"])
    assert alone.status == "failed" and desk.sec.asked == []
    desk.close()


def test_a_first_ingest_reads_all_of_the_companies_asked_for(desk):
    ingest, source = desk.companies("one", symbols=["ZIM"])
    assert (ingest.status, source.status, source.message) == ("done", "done", None)
    assert desk.sec.asked == [
        "company_tickers_exchange.json",
        f"CIK{cik(ZIM)}.json",
        page_name(ZIM, 1),
        *(f"{accession(ZIM, y)}.txt" for y in (2025, 2012, 2011)),
    ]
    assert (source.requested, source.fetched, source.failed) == (6, 6, 0) and source.rows > 0
    assert desk.sec.agents == {f"nrvo-markets/0.1 {CONTACT}"}
    # The next night asks for the list only, also for a company that no price was downloaded for.
    desk.sec.asked.clear()
    desk.now += timedelta(days=1)
    desk.companies("two")
    assert desk.sec.asked == ["company_tickers_exchange.json"]
    desk.sec.asked.clear()
    desk.now += timedelta(days=companies.AGAIN_DAYS)
    desk.companies("three")
    assert desk.sec.asked == ["company_tickers_exchange.json", f"CIK{cik(ZIM)}.json"]


def test_a_changed_name_is_looked_up_at_once(desk):
    desk.companies("one", symbols=["ZIM"])
    desk.sec.asked.clear()
    desk.sec.files["company_tickers_exchange.json"] = tickers_body((ZIM, "ZIM Integrated Shipping Services", "ZIM"))
    desk.now += timedelta(days=1)
    desk.companies("two")
    assert desk.sec.asked[1:] == [f"CIK{cik(ZIM)}.json"]


def test_a_night_asks_for_so_much_and_the_next_goes_on(desk, monkeypatch):
    desk.ingest("bars", symbols=["ZIM"], sources=["listings", "bars"])
    monkeypatch.setattr(companies_job, "NIGHTLY", 4)
    _, source = desk.companies("one")
    assert source.status == "done" and "2 more answers are wanted" in source.message and len(desk.sec.asked) == 4
    desk.now += timedelta(days=1)
    _, source = desk.companies("two")
    assert source.message is None and desk.sec.asked[5:] == [f"{accession(ZIM, y)}.txt" for y in (2012, 2011)]


def test_a_refusal_stops_and_keeps_what_came(desk):
    refused = f"{accession(ZIM, 2012)}.txt"
    desk.sec.instead[refused] = httpx.Response(403, content=b"Request Rate Threshold Exceeded")
    ingest, source = desk.companies("one", symbols=["ZIM"])
    assert (ingest.status, source.status) == ("partial", "failed") and "403" in source.message
    assert desk.sec.asked[-1] == refused
    del desk.sec.instead[refused]
    desk.sec.asked.clear()
    desk.companies("two")
    assert desk.sec.asked[1:] == [f"{accession(ZIM, y)}.txt" for y in (2012, 2011)]


def test_a_bad_answer_fails_alone(desk):
    del desk.sec.files[f"{accession(ZIM, 2012)}.txt"]
    ingest, source = desk.companies("one", symbols=["ZIM"])
    assert ingest.status == "done" and (source.fetched, source.failed) == (5, 1)
    assert f"{accession(ZIM, 2012)} (status 404)" in source.message


def test_useless_answers_end_the_source(desk, monkeypatch):
    monkeypatch.setattr(companies_job, "USELESS", 2)
    for n in (ZIM, BRK):
        desk.sec.files[f"CIK{cik(n)}.json"] = b"<html>Something else</html>"
    _, source = desk.companies("one", symbols=["ZIM", "BRK.B"])
    assert source.status == "failed" and "2 companies in a row" in source.message


def test_a_restart_asks_for_nothing_twice(desk):
    desk.stop_after = 6
    desk.post("one", sources=["listings", "companies"], symbols=["ZIM"])
    desk.ingests._thread.join(20)
    first = list(desk.sec.asked)
    assert 1 < len(first) < 6
    desk.sec.asked.clear()
    desk.restart()
    assert desk.ingests.wait_idle(20)
    assert sorted(first + desk.sec.asked) == sorted(desk.sec.files.keys() - {f"CIK{cik(BRK)}.json"})


def test_the_contact_is_written_down_nowhere(desk, caplog, tmp_path):
    caplog.set_level(logging.DEBUG)
    desk.sec.instead[f"{accession(ZIM, 2011)}.txt"] = httpx.Response(403)
    ingest, _ = desk.companies("one", symbols=["ZIM"])
    secret = b"test-contact"
    assert secret.decode() not in caplog.text and secret.decode() not in json.dumps(ingest.model_dump())
    desk.close()
    for path in tmp_path.rglob("*"):
        assert not path.is_file() or secret not in path.read_bytes()
