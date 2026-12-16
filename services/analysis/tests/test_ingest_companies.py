"""The ``companies`` source of an ingest, on a fake SEC."""

import json
import logging
from datetime import timedelta

import httpx
import pytest
from fake_sources import Service
from sec_items import accession, cik, header_body, page_body, page_name, submissions_body, tickers_body

from analysis.ingest import companies, companies_job, sec
from analysis.store.decisions import confirm, reject, undo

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
    # What was refused comes last.
    assert desk.sec.asked[1:] == [f"{accession(ZIM, y)}.txt" for y in (2011, 2012)]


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


# -- answers that do not come ----------------------------------------------------------------


def header_name(y):
    return f"{accession(ZIM, y)}.txt"


def test_addresses_that_never_answer_do_not_hold_the_others_up(desk, monkeypatch):
    """Three of them come first in the queue, every night."""
    monkeypatch.setattr(companies_job, "NIGHTLY", 30)
    years = range(2000, 2012)
    broken = [header_name(y) for y in (2025, 2011, 2010)]
    filings = [(accession(ZIM, y), "20-F", f"{y}-03-01") for y in (2025, *years)]
    desk.sec.files[f"CIK{cik(ZIM)}.json"] = submissions_body(ZIM, "ZIM Integrated Shipping", filings=filings)
    for y in years:
        body = header_body(ZIM, accession(ZIM, y), "ZIM LTD", "4412", f"{y}0301120000", f"{y}0301")
        desk.sec.files[header_name(y)] = body
    desk.sec.instead |= dict.fromkeys(broken, httpx.Response(503))
    _, source = desk.companies("one", symbols=["ZIM"])
    assert (source.status, source.failed) == ("done", 3) and "status 503" in source.message
    assert desk.cat("SELECT count(*) FROM company_filings WHERE state = 'loaded'") == [(10,)]
    assert sorted(desk.cat("SELECT tries, about FROM sec_misses")) == sorted((1, f[:-4]) for f in broken)
    # The next night they come last, and what answers again is forgotten.
    filings.append((accession(ZIM, 1999), "20-F", "1999-03-01"))
    desk.sec.files[f"CIK{cik(ZIM)}.json"] = submissions_body(ZIM, "ZIM Integrated Shipping", filings=filings)
    desk.sec.files[header_name(1999)] = header_body(
        ZIM, accession(ZIM, 1999), "ZIM LTD", "4412", "19990301120000", "19990301"
    )
    del desk.sec.instead[broken[1]]
    desk.sec.asked.clear()
    desk.now += timedelta(days=companies.AGAIN_DAYS)
    desk.companies("two", symbols=["ZIM"])
    headers = list(dict.fromkeys(f for f in desk.sec.asked if f.endswith(".txt")))
    assert headers[0] == header_name(1999) and set(headers[1:]) == set(broken)
    assert len(desk.cat("SELECT * FROM sec_misses")) == 2
    # After three nights they wait for four weeks.
    for n in range(3):
        desk.sec.asked.clear()
        desk.now += timedelta(days=1)
        desk.companies(f"more{n}")
    assert not any(f.endswith(".txt") for f in desk.sec.asked)
    desk.now += timedelta(days=companies.AGAIN_DAYS)
    desk.companies("later")
    assert {f for f in desk.sec.asked if f.endswith(".txt")} == {broken[0], broken[2]}


def test_a_source_that_is_down_is_given_up_soon(desk):
    desk.companies("one", symbols=["BRK.B"])
    desk.sec.files[f"CIK{cik(ZIM)}.json"] = submissions_body(
        ZIM, "ZIM", filings=[(accession(ZIM, y), "20-F", f"{y}-03-01") for y in range(2000, 2020)]
    )
    down = lambda: httpx.Response(503) if any(a.endswith(".txt") for a in desk.sec.asked) else None  # noqa: E731
    answer = desk.sec.answer
    desk.sec.answer = lambda request: (answer(request), down())[1] or answer(request)
    ingest, source = desk.companies("two", symbols=["ZIM"])
    assert source.status == "failed" and "Gave up after 3 answers in a row" in source.message
    assert source.failed == 3


def test_a_night_counts_every_request_and_the_time(desk, monkeypatch):
    desk.ingest("bars", symbols=["ZIM"], sources=["listings", "bars"])
    with monkeypatch.context() as m:
        m.setattr(companies_job, "NIGHTLY", 5)
        desk.sec.instead[page_name(ZIM, 1)] = httpx.Response(503)  # sent four times
        _, source = desk.companies("one")
        assert source.status == "done" and len(desk.sec.asked) == 6 and "more answers are wanted" in source.message
    del desk.sec.instead[page_name(ZIM, 1)]
    desk.sec.asked.clear()
    desk.now += timedelta(days=1)
    monkeypatch.setattr(companies_job, "NIGHTLY_MINUTES", 1 / 60)  # one wait between two requests
    _, source = desk.companies("two")
    # The page of older reports waits since the night before.
    assert source.status == "done" and "to be asked again later: 1." in source.message
    assert desk.sec.asked == ["company_tickers_exchange.json", header_name(2025)]


def test_a_list_of_tickers_that_cannot_be_used_fails_the_source(desk):
    desk.sec.files["company_tickers_exchange.json"] = b"<html>Something else</html>"
    ingest, source = desk.companies("one", symbols=["ZIM"])
    assert (ingest.status, source.status) == ("partial", "failed")
    assert (source.requested, source.fetched, source.failed) == (1, 0, 1)
    assert "list of tickers cannot be used" in source.message and len(desk.sec.asked) == 1


def test_nothing_is_asked_twice_when_another_ingest_goes_first(desk, monkeypatch):
    """A nightly waits while a first fill runs, and reads what that one was going to ask for."""
    desk.ingest("bars", symbols=["ZIM"], sources=["listings", "bars"])
    desk.sec.asked.clear()
    answer, posted = desk.sec.answer, []

    def during(request):
        if request.url.path.endswith(".txt") and not posted:
            posted.append(desk.post("night", sources=["companies"]))
        return answer(request)

    monkeypatch.setattr(sec, "PACK", 10)
    years = range(1990, 2020)
    filings = [(accession(ZIM, y), "20-F", f"{y}-03-01") for y in years]
    desk.sec.files[f"CIK{cik(ZIM)}.json"] = submissions_body(ZIM, "ZIM Integrated Shipping", filings=filings)
    for y in years:
        body = header_body(ZIM, accession(ZIM, y), "ZIM LTD", "4412", f"{y}0301120000", f"{y}0301")
        desk.sec.files[header_name(y)] = body
    desk.sec.answer = during
    _, source = desk.companies("fill", all=True)
    assert desk.ingests.wait_idle(20) and posted and source.status == "done"
    headers = [f for f in desk.sec.asked if f.endswith(".txt")]
    assert len(headers) == len(set(headers)) == len(years)


@pytest.mark.parametrize("status", [403, 429])
def test_an_address_that_is_always_refused_stops_one_night_not_all(desk, status):
    years = range(2000, 2012)
    filings = [(accession(ZIM, y), "20-F", f"{y}-03-01") for y in (2025, *years)]
    desk.sec.files[f"CIK{cik(ZIM)}.json"] = submissions_body(ZIM, "ZIM Integrated Shipping", filings=filings)
    for y in years:
        body = header_body(ZIM, accession(ZIM, y), "ZIM LTD", "4412", f"{y}0301120000", f"{y}0301")
        desk.sec.files[header_name(y)] = body
    desk.sec.instead[header_name(2025)] = httpx.Response(status)
    _, source = desk.companies("one", symbols=["ZIM"])
    # It comes first, and the source stops there.
    assert source.status == "failed" and desk.sec.asked[-1] == header_name(2025)
    assert {f for f in desk.sec.asked if f.endswith(".txt")} == {header_name(2025)}
    desk.sec.asked.clear()
    desk.now += timedelta(days=1)
    desk.companies("two", all=True)
    assert desk.cat("SELECT count(*) FROM company_filings WHERE state = 'loaded'") == [(len(years),)]
    assert desk.sec.asked[-1] == header_name(2025)
    # After three refusals it is left alone for four weeks.
    desk.now += timedelta(days=1)
    desk.companies("three")
    desk.sec.asked.clear()
    desk.now += timedelta(days=1)
    _, source = desk.companies("four")
    assert source.status == "done" and "to be asked again later: 1." in source.message
    assert header_name(2025) not in desk.sec.asked


def test_a_company_that_did_not_answer_once_comes_before_the_reports(desk, monkeypatch):
    desk.sec.instead[f"CIK{cik(BRK)}.json"] = httpx.Response(503)
    _, source = desk.companies("one", symbols=["BRK.B"])
    assert "to be asked again later: 1." in source.message
    del desk.sec.instead[f"CIK{cik(BRK)}.json"]
    desk.sec.asked.clear()
    desk.now += timedelta(days=1)
    desk.companies("two", symbols=["ZIM", "BRK.B"])
    reports = [i for i, f in enumerate(desk.sec.asked) if f.endswith(".txt")]
    assert reports and desk.sec.asked.index(f"CIK{cik(BRK)}.json") < reports[0]


def test_companies_that_stay_useless_do_not_keep_the_reports_waiting(desk, monkeypatch):
    """They come due together, four weeks after they failed."""
    monkeypatch.setattr(companies_job, "USELESS", 2)
    useless = {s: f"Useless {w} Corp" for s, w in (("USA", "Alpha"), ("USB", "Beta"), ("USC", "Gamma"))}
    desk.listed = [*desk.listed, *useless.items()]
    desk.sec.files["company_tickers_exchange.json"] = tickers_body(
        (ZIM, "ZIM Integrated Shipping", "ZIM"), *((10 + i, n, s) for i, (s, n) in enumerate(useless.items()))
    )
    for symbol in useless:  # one at a time, so that none gives up
        desk.companies(f"fail_{symbol.lower()}", symbols=[symbol])
    assert desk.cat("SELECT count(*) FROM companies WHERE error IS NOT NULL") == [(3,)]
    desk.now += timedelta(days=companies.AGAIN_DAYS)
    desk.sec.asked.clear()
    _, source = desk.companies("later", symbols=["ZIM", *useless])
    assert desk.cat("SELECT count(*) FROM company_filings WHERE state = 'loaded'") == [(3,)]
    assert source.status == "done" and source.failed == 3
    first = min(desk.sec.asked.index(f"CIK{cik(10 + i)}.json") for i in range(3))
    assert first > max(i for i, f in enumerate(desk.sec.asked) if f.endswith(".txt"))


# -- a tracked asset under a new id ----------------------------------------------------------


def renamed(desk):
    """ZIM is tracked by three nights, then it is NEWZ in the files and at the SEC. Returns a night's run."""
    desk.listed = [(s, n + " Ordinary Shares" if s == "ZIM" else n) for s, n in desk.listed]
    count = iter(range(99))

    def night():
        desk.now += timedelta(days=3 if desk.now.weekday() == 4 else 1)
        desk.requests.clear()
        ingest, _ = desk.ingest(f"night{next(count)}")
        assert ingest.status == "done", ingest
        return desk.asked()

    desk.ingest("first", symbols=["ZIM"])
    night(), night()
    desk.listed = [("NEWZ", "Beta Lines Ltd. Ordinary Shares") if s == "ZIM" else (s, n) for s, n in desk.listed]
    desk.sec.files["company_tickers_exchange.json"] = tickers_body(
        (ZIM, "Beta Lines Ltd.", "NEWZ"), (BRK, "BERKSHIRE HATHAWAY INC", "BRK-B")
    )
    former = [("ZIM Integrated Shipping", "2010-01-04", str(desk.now.date()))]
    desk.sec.files[f"CIK{cik(ZIM)}.json"] = submissions_body(ZIM, "Beta Lines Ltd.", former, sic="4412")
    return night


def verdict(desk):
    rows = desk.cat("SELECT old_id, new_id, verdict FROM join_proposals ORDER BY src_seq DESC LIMIT 1")
    return rows[0] if rows else (None, None, None)


def test_nightlies_alone_find_a_rename(desk):
    """A proposal needs closes of the new id, which nobody tracks yet."""
    night = renamed(desk)
    for _ in range(12):
        night()
        if verdict(desk)[2] == "proposed":
            break
    assert verdict(desk)[2] == "proposed"
    assert "NEWZ" in night() and "BRK.B" not in desk.asked()


@pytest.mark.parametrize("fetched", [False, True])
def test_a_rejected_pair_is_fetched_only_when_it_was_before(desk, fetched):
    night = renamed(desk)
    while verdict(desk)[0] is None or (fetched and "NEWZ" not in desk.stored()):
        night()
    reject(desk.app.state.catalog, *verdict(desk)[:2], now=desk.now)
    assert ("NEWZ" in night()) == fetched


def test_after_an_undone_join_both_ids_stay_tracked(desk):
    night = renamed(desk)
    while verdict(desk)[2] != "proposed":
        night()
    catalog, (old, new, _) = desk.app.state.catalog, verdict(desk)
    # The source went on to answer for the old symbol until the files had left it out for five days.
    confirm(catalog, old, new, bar_days=desk.ingests._market.bar_days, hide_bars=True, now=desk.now)
    assert "NEWZ" in night()
    undo(catalog, old, new, now=desk.now)
    assert "NEWZ" in night()
