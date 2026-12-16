import json
import shutil
from datetime import date, timedelta
from pathlib import Path

import duckdb
import httpx
import pytest
from fake_sources import GSCPI, OTHER, Gate, Service, bars, not_found
from fastapi.testclient import TestClient
from market_items import chart, listing_files

from analysis.app import create_app
from analysis.config import Settings
from analysis.contract import Ingest, IngestRequest
from analysis.ingest import manager, yahoo
from analysis.ingest.fetch import Stopped

FIXTURES = Path(__file__).parent.parent / "contract-fixtures"
YAHOO, NASDAQ, NYFED = "query1.finance.yahoo.com", "www.nasdaqtrader.com", "www.newyorkfed.org"
MANY = [(f"S{c}", f"Company {c}") for c in "ABCDEFGH"]


@pytest.fixture
def s(tmp_path):
    service = Service(tmp_path)
    yield service
    service.close()


@pytest.fixture
def packs_of_two(monkeypatch):
    monkeypatch.setattr(yahoo, "PACK", 2)


def counts(source):
    return source.requested, source.fetched, source.failed


# -- the contract ----------------------------------------------------------------------------


def test_fixtures_and_bounds(s):
    request = json.loads((FIXTURES / "ingest-request.json").read_text())
    answer = json.loads((FIXTURES / "ingest.json").read_text())
    assert IngestRequest.model_validate(request).model_dump(by_alias=True) == request
    assert Ingest.model_validate(answer).model_dump(by_alias=True) == answer
    got = s.http("POST", "/ingests", request).json()
    assert set(got) == set(answer) and set(got["sources"][0]) == set(answer["sources"][0])
    assert [x["source"] for x in got["sources"]] == ["listings", "bars"]
    for bad in (
        {"sources": []},
        {"sources": ["news"]},
        {"symbols": []},
        {"symbols": ["A"] * 2001},
        {"symbols": ["A"], "allSymbols": True},
        {"key": "No"},
        {"more": 1},
    ):
        res = s.http("POST", "/ingests", {"key": "k", **bad})
        assert (res.status_code, res.json()["code"], res.json()["permanent"]) == (422, "invalid_request", True), bad


def test_routes_are_signed_and_unknown_ids_are_404(s):
    assert s.client.post("/ingests", json={"key": "k"}).json()["code"] == "bad_signature"
    assert s.client.get("/ingests/i_x").status_code == 401
    res = s.http("GET", "/ingests/i_x")
    assert (res.status_code, res.json()["code"], res.json()["permanent"]) == (404, "unknown_ingest", True)


def test_an_app_without_a_transport_downloads_nothing(tmp_path):
    with TestClient(create_app(Settings(secret="s", mask_key="m", data_dir=tmp_path))) as client:
        ingests = client.app.state.ingests
        started = ingests.start(IngestRequest(key="k"))
        assert ingests.wait_idle(10)
        done = ingests.get(started.ingest_id)
        assert done.status == "failed"  # without listings the bars are not asked for
        assert "this app has no network access" in done.sources[0].message
    assert not (tmp_path / "raw").exists()


def test_interval_setting():
    env = {"ANALYSIS_SECRET": "s", "ANALYSIS_MASK_KEY": "m"}
    assert Settings.from_env(env).ingest_interval_s == 1.0
    assert Settings.from_env({**env, "INGEST_INTERVAL_S": "0.5"}).ingest_interval_s == 0.5
    for bad in ("0.4", "0", "nan", "inf"):
        with pytest.raises(ValueError, match="INGEST_INTERVAL_S"):
            Settings.from_env({**env, "INGEST_INTERVAL_S": bad})


def test_optional_secrets_are_settings_that_nothing_shows():
    env = {"ANALYSIS_SECRET": "s", "ANALYSIS_MASK_KEY": "m"}
    for empty in ({}, {"SEC_CONTACT": "", "FRED_API_KEY": "  "}):
        settings = Settings.from_env({**env, **empty})
        assert settings.sec_contact is None and settings.fred_api_key is None
    settings = Settings.from_env({**env, "SEC_CONTACT": " Test Desk test-contact ", "FRED_API_KEY": "test-fred-key"})
    assert (settings.sec_contact, settings.fred_api_key) == ("Test Desk test-contact", "test-fred-key")
    assert "test-contact" not in repr(settings) and "test-fred-key" not in repr(settings)
    for name in ("SEC_CONTACT", "FRED_API_KEY"):
        for bad in ("test\nvalue", "t\u00e9st value", "test\x7fvalue"):
            with pytest.raises(ValueError, match=name) as e:
                Settings.from_env({**env, name: bad})
            assert "value" not in str(e.value)


# -- one ingest ------------------------------------------------------------------------------


def test_everything(s):
    done, by = s.ingest("k", symbols=["AAPL", "BRK.B"])
    assert done.status == "done" and done.started_at and done.finished_at
    assert [(x.source, x.status) for x in done.sources] == [
        ("listings", "done"),
        ("drivers", "done"),
        ("bars", "done"),
        ("companies", "unconfigured"),  # nobody told this service whom the SEC may write to
    ]
    assert [counts(x) for x in done.sources] == [(2, 2, 0), (1, 1, 0), (2, 2, 0), (0, 0, 0)]
    assert [x.message is None for x in done.sources] == [True, True, True, False]
    assert by["drivers"].rows == 1 + len(GSCPI)
    assert by["bars"].rows == 60 + 2  # the bars, and when each was listed
    assert s.stored() == {"AAPL": 30, "BRK.B": 30}
    assert s.asked() == ["AAPL", "BRK-B"] and set(s.ranges().values()) == {"full"}
    assert [(i.source, i.meta["ingest"]) for i in s.items()] == [
        (x, done.ingest_id) for x in ("nasdaq", "nyfed", "yahoo")
    ]


def test_the_same_key_starts_nothing(s):
    first, _ = s.ingest("k", ["drivers"])
    n = len(s.requests)
    again, _ = s.ingest("k", ["bars"], symbols=["AAPL"])
    assert again == first and len(s.requests) == n


def test_sources_are_isolated(s):
    s.instead[NYFED] = httpx.ConnectTimeout("slow")
    done, by = s.ingest("k", symbols=["AAPL"])
    assert done.status == "partial"
    assert [x.status for x in done.sources] == ["done", "failed", "done", "unconfigured"]
    assert counts(by["drivers"]) == (1, 0, 1) and "slow" in by["drivers"].message
    assert s.stored() == {"AAPL": 30}


def test_a_bug_in_one_source_does_not_stop_the_others(s, monkeypatch):
    monkeypatch.setitem(s.ingests._run_source, "listings", lambda job, resumed: 1 / 0)
    done, by = s.ingest("k", ["listings", "drivers"])
    assert (done.status, by["drivers"].status) == ("partial", "done")
    assert by["listings"].message == "internal error: ZeroDivisionError: division by zero"


def test_all_failed(s):
    s.instead[NYFED] = httpx.Response(403)
    done, by = s.ingest("k", ["drivers"])
    assert (done.status, by["drivers"].message) == ("failed", f"{NYFED} answered 403")
    assert s.ingest("next", ["listings"])[0].status == "done"


# -- listings and drivers --------------------------------------------------------------------


def test_one_listings_file_is_archived_and_not_loaded(s):
    s.instead["nasdaqlisted.txt"] = httpx.Response(404)
    _, by = s.ingest("k", ["listings"])
    assert by["listings"].status == "failed" and counts(by["listings"]) == (2, 1, 1)
    assert "nasdaqlisted.txt: status 404" in by["listings"].message
    (item,) = s.items()
    assert [m["name"] for m in item.meta["members"]] == ["otherlisted.txt"]
    assert s.cat("SELECT count(*) FROM listing_state") == [(0,)]


def test_a_refusal_stops_the_listings(s):
    s.instead[NASDAQ] = httpx.Response(403)
    _, by = s.ingest("k", ["listings"])
    assert counts(by["listings"]) == (2, 0, 2) and len(s.requests) == 1 and s.items() == []


def test_a_file_that_cannot_be_read_fails_its_source(s):
    s.instead["gscpi_data.xlsx"] = httpx.Response(200, content=b"<html>")
    _, by = s.ingest("k", ["drivers"])
    assert by["drivers"].status == "failed" and "not an .xls workbook" in by["drivers"].message
    assert len(s.items()) == 1


def test_a_seed_is_adopted(s):
    attrs = [{"attr": a, "value": v, "valid_from": "2020-01-01"} for a, v in (("ticker", "ZIM"), ("name", OTHER[1][1]))]
    seed = s.app.state.catalog.add_entity("asset", attrs)
    s.ingest("k", ["listings"])
    assert s.cat("SELECT entity_id FROM listing_state WHERE symbol = 'ZIM'") == [(seed,)]
    assert s.items()[0].meta["adopt"] == {"ZIM": seed}


# -- bars ------------------------------------------------------------------------------------


def test_which_symbols(s):
    s.ingest("l", ["listings"])
    _, by = s.ingest("none", ["bars"])
    assert (by["bars"].status, counts(by["bars"])) == ("done", (0, 0, 0))
    _, by = s.ingest("some", ["bars"], symbols=["ZIM", "AAPL", "ZIM", "NOPE"])
    assert (by["bars"].status, counts(by["bars"])) == ("done", (3, 2, 1))
    assert by["bars"].message == "1 symbol failed: NOPE (unknown symbol)."
    assert s.asked() == ["ZIM", "AAPL"]
    s.now += timedelta(days=1)
    _, by = s.ingest("tracked", ["listings", "bars"])
    assert counts(by["bars"]) == (2, 2, 0) and s.asked()[2:] == ["AAPL", "ZIM"]
    s.now += timedelta(days=1)
    _, by = s.ingest("all", ["listings", "bars"], all=True)
    assert counts(by["bars"]) == (11, 11, 0) and "ABR-PD" in s.asked()


@pytest.mark.parametrize("before", [True, False])
def test_a_symbol_that_passes_on_stays_tracked(s, before):
    """A company under a new name is a new asset to the files, whose bars are taken once the source has settled. The
    nightly must not lose it, whether its former holder was tracked or it was asked for itself."""
    s.listed = [*OTHER, ("MVRS", "Facebook, Inc.")]
    s.ingest("k", ["listings", "bars"] if before else ["listings"], symbols=["MVRS"])
    s.listed = [*OTHER, ("MVRS", "Meta Platforms, Inc.")]
    s.now += timedelta(days=1)
    _, by = s.ingest("then", symbols=None if before else ["MVRS"])
    assert by["bars"].rows == 0 and "MVRS (the symbol was another asset's until" in by["bars"].message
    for i in range(8):
        s.now += timedelta(days=1)
        _, by = s.ingest(f"n{i}")
    assert by["bars"].message is None
    assert len(s.mkt("SELECT DISTINCT entity_id FROM bars")) == 1 + before


def test_a_waiting_asset_hands_its_place_in_the_nightly_on(s):
    s.listed = [*OTHER, ("MVRS", "Facebook, Inc.")]
    s.ingest("k", ["listings"])
    for name in ("Meta Platforms, Inc.", "Zeta Corp"):
        s.now += timedelta(days=1)
        s.listed = [*OTHER, ("MVRS", name)]
        s.ingest(name[:4].lower(), symbols=["MVRS"] if name[0] == "M" else None)
    assert s.asked() == ["MVRS"] * 2


def test_a_new_listing_without_bars_yet_stays_tracked(s):
    s.instead["ZIM"] = httpx.Response(200, content=chart("ZIM", []))
    _, by = s.ingest("k", ["listings", "bars"], symbols=["ZIM"])
    assert counts(by["bars"]) == (1, 1, 0) and s.mkt("SELECT count(*) FROM bars") == [(0,)]
    del s.instead["ZIM"]
    s.now += timedelta(days=1)
    s.ingest("n")
    assert s.asked() == ["ZIM"] * 2 and s.mkt("SELECT count(*) > 0 FROM bars") == [(True,)]


def test_a_delisted_asset_is_not_fetched(s):
    s.ingest("k", ["listings", "bars"], symbols=["AAPL", "ZIM"])
    s.cat("UPDATE listing_state SET gone = true WHERE symbol = 'ZIM'")
    s.listed = [r for r in OTHER if r[0] != "ZIM"]
    s.now += timedelta(days=1)
    s.ingest("tracked", ["listings", "bars"])
    _, by = s.ingest("asked", ["bars"], symbols=["ZIM"])
    assert s.asked() == ["AAPL", "ZIM", "AAPL"]
    assert by["bars"].message == "1 symbol failed: ZIM (no longer listed)."


def test_window_and_one_fetch_per_close(s, monkeypatch):
    monkeypatch.setattr(manager, "_is_wide_due", lambda *_: False)
    s.ingest("first", ["listings", "bars"], symbols=["AAPL"])
    s.now += timedelta(hours=19)
    _, by = s.ingest("soon", ["bars"])
    assert len(s.asked()) == 1 and counts(by["bars"]) == (1, 1, 0)
    s.now += timedelta(hours=5)  # 22:30 the next day: that day's session has closed since
    s.ingest("nightly", ["listings", "bars"])
    assert len(s.asked()) == 2
    s.now += timedelta(days=3)  # Saturday night: nothing has traded since Friday's close, after the last fetch
    s.ingest("weekend", ["listings", "bars"])
    assert len(s.asked()) == 3
    s.now += timedelta(days=1)
    s.ingest("sunday", ["listings", "bars"])
    assert len(s.asked()) == 3
    for i, (days, window) in enumerate([(2, "1mo"), (30, "3mo"), (100, "1y"), (400, "full")]):
        s.now += timedelta(days=days)
        # Enough history that the answer overlaps the stored bars.
        s.instead["AAPL"] = httpx.Response(200, content=bars("AAPL", s.now.date(), 350))
        _, by = s.ingest(f"k{i}", ["listings", "bars"])
        assert (s.ranges()["AAPL"], by["bars"].message) == (window, None)


DAYS_BACK = {"1mo": 30, "3mo": 91, "1y": 365, "full": 99_999}


def sourced(s, symbol, events):
    """The source gives ``symbol`` the window asked for, with the events that ``events(day of the download)`` says."""
    days = [str(date(2025, 6, 2) + timedelta(days=i)) for i in range(500)]
    days = [(d, 50.0 + i % 7, 1000 + i) for i, d in enumerate(days) if date.fromisoformat(d).weekday() < 5]

    def answer():
        today = s.now.date()
        window = DAYS_BACK[s.requests[-1].params.get("range", "full")]
        rows = [b for b in days if str(today - timedelta(days=window)) <= b[0] <= str(today)]
        now = {kind: [e for e in es if rows[0][0] <= e[0] <= rows[-1][0]] for kind, es in events(str(today)).items()}
        return httpx.Response(200, content=chart(symbol, rows, **now))

    s.instead[symbol] = answer


def nightlies(s, until):
    """Every Monday and Thursday; returns the windows asked for ZIM."""
    windows = []
    while str(s.now.date()) < until:
        s.now += timedelta(days=1)
        if s.now.weekday() in (0, 3):
            _, by = s.ingest(f"n{s.now:%Y%m%d}", ["listings", "bars"])
            assert (by["bars"].status, by["bars"].message) == ("done", None), s.now
            windows.append(s.ranges()["ZIM"])
    return windows


def weekdays_between(day, last):
    return sum((last - timedelta(days=i)).weekday() < 5 for i in range((last - date.fromisoformat(day)).days))


def valid_actions(s):
    """{ex-date: value}"""
    rows = s.mkt(
        "SELECT ex_date, coalesce(ratio, amount), voided FROM corporate_actions "
        "QUALIFY row_number() OVER (PARTITION BY ex_date, kind ORDER BY src_seq DESC) = 1 ORDER BY 1"
    )
    return {str(d): v for d, v, voided in rows if not voided}


# On the last day that the monthly window shows it, and when it no longer does.
@pytest.mark.parametrize("withdrawn", ["2026-04-06", "2026-04-13"])
@pytest.mark.parametrize("event", [{"splits": [("2026-03-10", 4, 1)]}, {"dividends": [("2026-03-10", 2.0)]}])
def test_an_action_the_source_takes_back_is_noticed(s, withdrawn, event):
    sourced(s, "ZIM", lambda day: event if "2026-03-10" <= day < withdrawn else {})
    s.ingest("k", symbols=["ZIM"])
    nightlies(s, withdrawn)
    assert list(valid_actions(s)) == ["2026-03-10"]
    # A yearly window within four weeks, and a second look a week later.
    nightlies(s, str(date.fromisoformat(withdrawn) + timedelta(days=28 + 8 + 3)))
    assert valid_actions(s) == {}
    ((n, last),) = s.mkt("SELECT count(*), max(date) FROM bars WHERE date > '2026-03-03'")
    assert n == weekdays_between("2026-03-03", last) and str(last) > withdrawn


def test_a_postponed_dividend_is_not_paid_twice(s):
    before, after = {"dividends": [("2026-03-10", 2.0)]}, {"dividends": [("2026-04-21", 2.0)]}
    sourced(s, "ZIM", lambda day: before if day < "2026-03-16" else after)
    s.ingest("k", symbols=["ZIM"])
    nightlies(s, "2026-04-24")
    assert valid_actions(s) == {"2026-04-21": 2.0}


def test_windows_stay_short_without_doubt_and_reach_back_now_and_then(s):
    sourced(s, "ZIM", lambda day: {"dividends": [("2026-03-10", 2.0)]})
    s.ingest("k", symbols=["ZIM"])
    windows = nightlies(s, "2026-05-29")
    assert set(windows) == {"1mo", "1y"} and windows.count("1y") == 3
    assert valid_actions(s) == {"2026-03-10": 2.0}


def test_failed_symbols_do_not_fail_the_source(s):
    s.ingest("l", ["listings"])
    s.instead |= {"ZIM": not_found(), "BRK-B": httpx.Response(302), "AAPL": httpx.ConnectError("reset")}
    _, by = s.ingest("k", ["bars"], symbols=["AAPL", "ZIM", "BRK.B", "QQQ"])
    assert (by["bars"].status, counts(by["bars"])) == ("done", (4, 1, 3))
    for part in ("3 symbols failed", "AAPL (", "reset", "ZIM (No data found", "BRK.B (status 302)"):
        assert part in by["bars"].message
    assert s.cat("SELECT symbol, last_status, last_ok_at IS NULL FROM fetch_state ORDER BY symbol") == [
        ("AAPL", "failed", True),
        ("BRK.B", "failed", True),
        ("QQQ", "ok", False),
        ("ZIM", "failed", True),
    ]
    # What failed is asked for again at once; what came is not.
    s.instead.clear()
    _, by = s.ingest("again", ["bars"], symbols=["AAPL", "ZIM", "BRK.B", "QQQ"])
    assert counts(by["bars"]) == (4, 4, 0) and s.asked()[-3:] == ["AAPL", "ZIM", "BRK-B"]


def test_a_symbol_whose_window_was_refused_is_asked_for_again_by_the_next_backfill(s):
    s.ingest("l", ["listings"])
    error = {"code": "Unprocessable Entity", "description": "Only 100 years worth of day granularity data are allowed"}
    s.instead["ZIM"] = httpx.Response(422, json={"chart": {"result": None, "error": error}})
    _, by = s.ingest("a", ["bars"], all=True)
    assert by["bars"].status == "done" and by["bars"].failed == 1 and "ZIM (status 422: " in by["bars"].message
    del s.instead["ZIM"]
    before = len(s.asked())
    s.ingest("nightly", ["bars"])
    assert s.asked()[before:] == []  # without bars it is not tracked
    _, by = s.ingest("b", ["bars"], all=True)
    assert s.asked()[before:] == ["ZIM"] and s.ranges()["ZIM"] == "full" and by["bars"].failed == 0
    assert s.stored()["ZIM"] == 30


def test_many_failures_are_named_in_part(s):
    s.ingest("k", ["listings"])
    _, by = s.ingest("b", ["bars"], symbols=[f"NO{c}" for c in "ABCDEFG"])
    assert by["bars"].message.startswith("7 symbols failed: NOA (unknown symbol), ")
    assert by["bars"].message.endswith("NOE (unknown symbol) and 2 more.")


@pytest.mark.parametrize("status, requests, reason", [(403, 1, "answered 403"), (429, 3, "answered 429 3 times")])
def test_a_refusal_stops_the_bars_and_keeps_what_came(s, status, requests, reason):
    s.instead["ZIM"] = httpx.Response(status)
    _, by = s.ingest("k", ["listings", "bars"], symbols=["AAPL", "QQQ", "ZIM", "BRK.B"])
    assert by["bars"].status == "failed" and reason in by["bars"].message
    assert counts(by["bars"]) == (4, 2, 0)
    assert s.asked() == ["AAPL", "QQQ"] + ["ZIM"] * requests
    assert s.stored() == {"AAPL": 30, "QQQ": 30}


def test_an_unreachable_source_is_given_up(s):
    s.listed = OTHER + MANY
    s.ingest("l", ["listings"])
    down = httpx.ConnectError("no route")
    once = iter([httpx.Response(200, content=bars("SC", s.now.date()))])
    s.instead |= {YAHOO: down, "SC": lambda: next(once, down)}
    _, by = s.ingest("k", ["bars"], symbols=[m[0] for m in MANY])
    assert by["bars"].status == "failed" and "no route" in by["bars"].message
    assert list(dict.fromkeys(s.asked())) == ["SA", "SB", "SC", "SD", "SE", "SF"]  # SC answered: the count starts anew
    assert s.asked()[-1] == "SC"  # and at the end it does not answer either
    assert s.stored() == {"SC": 30}


def last_bars(s):
    """{symbol or id: last day}"""
    symbols = dict(s.cat("SELECT entity_id, symbol FROM listing_state WHERE symbol <> ''"))
    return {symbols.get(id, id): str(d) for id, d in s.mkt("SELECT entity_id, max(date) FROM bars GROUP BY ALL")}


def test_a_symbol_that_passes_on_while_the_listings_are_away(s):
    """The new company's bars must not go to the old one because nothing said that the symbol had changed hands."""
    s.ingest("k", symbols=["ZIM"])
    (old,) = s.mkt("SELECT DISTINCT entity_id FROM bars")[0]
    s.listed = [("ZIM", "Beta Corp") if r[0] == "ZIM" else r for r in OTHER]
    s.instead["otherlisted.txt"] = httpx.Response(404)
    for day in range(2):
        s.now += timedelta(days=1)
        _, by = s.ingest(f"n{day}")
        assert by["bars"].status == "failed" and "listings are of 2026-03-03" in by["bars"].message
    assert s.asked() == ["ZIM"]  # nothing new could be taken, so nothing was asked for
    s.instead.clear()
    s.now += timedelta(days=1)
    s.ingest("n9")
    assert last_bars(s) == {old: "2026-03-03"}


def test_bars_alone_need_listings_of_the_last_session(s):
    _, by = s.ingest("none", ["bars"], symbols=["ZIM"])
    assert by["bars"].status == "failed" and "No listings" in by["bars"].message
    s.ingest("k", ["listings"])
    assert s.ingest("now", ["bars"], symbols=["ZIM"])[1]["bars"].status == "done"
    s.now += timedelta(days=1)
    _, by = s.ingest("later", ["bars"])
    assert by["bars"].status == "failed" and len(s.asked()) == 1


def test_bars_after_the_day_of_the_listings_wait(s):
    """The files are downloaded but still those of the day before: their day's bars are taken, and only those. They
    are asked for again once newer files are there, also on the same evening."""
    s.ingest("k", symbols=["ZIM"])
    old, s.now = s.now, s.now + timedelta(days=1)
    files = listing_files(str(old.date()), OTHER, at="12:00")
    s.instead["nasdaqlisted.txt"], s.instead["otherlisted.txt"] = (httpx.Response(200, content=f) for f in files[:2])
    assert s.ingest("early")[1]["bars"].status == "done"
    assert last_bars(s) == {"ZIM": "2026-03-03"}
    s.instead.clear()
    s.now += timedelta(hours=1)
    s.ingest("late")
    assert last_bars(s) == {"ZIM": "2026-03-04"}


def html(status=200, **more):
    return httpx.Response(status, content=b"<html>consent</html>", **more)


def bad_request():
    return httpx.Response(400, json={"chart": {"result": None, "error": {"code": "Bad Request"}}})


@pytest.mark.parametrize(
    "answer",
    [
        html(),
        html(404),
        html(302, headers={"location": "https://consent.example/"}),
        httpx.Response(400),
        bad_request(),
        httpx.Response(200, content=b'{"finance":{"result":null}}'),
    ],
)
def test_a_source_that_stops_giving_charts_is_given_up(s, answer):
    """A consent page or a new address is not the symbols' fault: asking for the other 13,000 would be rude."""
    s.listed = OTHER + MANY
    s.instead |= {YAHOO: answer, "SA": None}
    first = iter([httpx.Response(200, content=bars("SA", s.now.date()))])
    s.instead["SA"] = lambda: next(first, answer)
    _, by = s.ingest("k", ["listings", "bars"], symbols=[m[0] for m in MANY])
    assert by["bars"].status == "failed" and "5 symbols in a row" in by["bars"].message
    # At last the one that it gave before, to know whether it is about those symbols.
    assert s.asked() == ["SA", "SB", "SC", "SD", "SE", "SF", "SA"]
    assert s.stored() == {"SA": 30}


def no_dates():
    error = {"code": "Bad Request", "description": "Data doesn't exist for startDate = 1, endDate = 2"}
    return httpx.Response(400, json={"chart": {"result": None, "error": error}})


@pytest.mark.parametrize(
    "answer", [html(), no_dates(), httpx.Response(200, json={"chart": {"result": [], "error": None}}), html(500)]
)
def test_odd_neighbours_fail_alone(s, answer):
    s.listed = OTHER + MANY
    odd = [m[0] for m in MANY[1:7]]
    s.instead |= dict.fromkeys(odd, answer)
    _, by = s.ingest("k", ["listings", "bars"], symbols=[m[0] for m in MANY])
    assert by["bars"].status == "done" and counts(by["bars"]) == (8, 2, 6)
    assert s.stored() == {"SA": 30, "SH": 30}


def test_a_source_that_says_no_is_not_asked_again(s):
    """In the form of a chart answer, and with a status that is no refusal."""
    s.listed = OTHER + MANY
    error = {"code": "Unauthorized", "description": "Invalid Crumb"}
    s.instead["SB"] = httpx.Response(200, json={"chart": {"result": None, "error": error}})
    _, by = s.ingest("k", ["listings", "bars"], symbols=[m[0] for m in MANY])
    assert by["bars"].status == "failed" and "Invalid Crumb" in by["bars"].message
    assert s.asked() == ["SA", "SB"]


def test_a_source_that_fails_for_all_but_one_is_given_up(s, monkeypatch):
    monkeypatch.setattr(manager, "EXCUSED", 1)
    s.listed = OTHER + MANY + [(f"T{c}", f"Toll {c} Inc") for c in "ABCD"]
    s.instead |= {YAHOO: html(), "SA": httpx.Response(200, content=bars("SA", s.now.date()))}
    _, by = s.ingest("k", ["listings", "bars"], symbols=[r[0] for r in s.listed if r[0][0] in "ST"])
    assert by["bars"].status == "failed" and s.asked()[-1] == "TC"  # SA, five, SA again, five


def test_what_failed_last_time_comes_last(s):
    """A stretch that ends the source every time must not keep the symbols after it from their turn."""
    s.listed = OTHER + MANY
    wanted = [m[0] for m in MANY]
    s.instead[YAHOO] = html()
    _, by = s.ingest("k", ["listings", "bars"], symbols=wanted)
    assert by["bars"].status == "failed" and s.asked() == wanted[:5]
    s.instead = dict.fromkeys(wanted[:5], html())
    _, by = s.ingest("k2", ["bars"], symbols=wanted)
    assert s.asked()[5:8] == wanted[5:] and s.stored() == dict.fromkeys(wanted[5:], 30)
    assert by["bars"].status == "done" and counts(by["bars"]) == (8, 3, 5)


def test_symbols_the_source_does_not_know_do_not_end_the_source(s):
    s.listed = OTHER + MANY
    s.instead[YAHOO] = not_found()
    _, by = s.ingest("k", ["listings", "bars"], symbols=[m[0] for m in MANY])
    assert by["bars"].status == "done" and counts(by["bars"]) == (8, 0, 8)


def test_a_source_that_gave_almost_nothing_has_failed(s, packs_of_two):
    s.listed = OTHER + MANY
    wanted = [m[0] for m in MANY]
    # Never enough in a row to stop, and nothing usable.
    s.instead |= {YAHOO: html(), "SD": not_found(), "SH": not_found()}
    _, by = s.ingest("k", ["listings", "bars"], symbols=wanted)
    assert by["bars"].status == "failed" and counts(by["bars"]) == (8, 0, 8)
    assert "0 of 8" in by["bars"].message and "not a chart answer" in by["bars"].message
    # Every symbol unknown, over more than a pack of them: the source has moved, not the companies.
    s.instead = {YAHOO: not_found()}
    _, by = s.ingest("k2", ["bars"], symbols=wanted)
    assert by["bars"].status == "failed" and "0 of 8" in by["bars"].message


def test_a_long_backfill_publishes_now_and_then(s, packs_of_two, monkeypatch):
    s.listed = OTHER + MANY
    s.ingest("l", ["listings"])
    monkeypatch.setattr(manager, "PUBLISH_EVERY", 4)
    loads = []
    load = s.ingests._loader.load_pending
    monkeypatch.setattr(s.ingests._loader, "load_pending", lambda: loads.append(len(r := load())) or r)
    _, by = s.ingest("k", ["bars"], symbols=[m[0] for m in MANY[:7]])
    assert loads == [0, 2, 2]  # at its start, then packs per load
    assert counts(by["bars"]) == (7, 7, 0)


# -- order -----------------------------------------------------------------------------------


def waits_for(s, key):
    """A run that waits for the ingest ``key``."""
    request = json.loads((FIXTURES / "run-request.json").read_text()) | {"key": "r", "afterIngest": key}
    return s.http("POST", "/runs", request).json()["runId"]


def test_a_finished_ingest_stays_done_when_telling_the_runs_fails(s, monkeypatch):
    def broken(key):
        raise RuntimeError("no")

    monkeypatch.setattr(s.ingests, "_on_finished", broken)
    assert s.ingest("k", ["drivers"])[0].status == "done"


@pytest.mark.parametrize("times", [2, 99])
def test_a_run_goes_on_when_the_end_of_its_ingest_cannot_be_written(s, monkeypatch, times):
    gate, write, failed = Gate(), s.ingests._write, []

    def full(sql, params):
        if "SET status = ?, finished_at = ? WHERE ingest_id" in sql and "ingest_sources" not in sql:
            failed.append(1)
            if len(failed) <= times:
                raise duckdb.IOException("disk full")
        write(sql, params)

    s.instead[NYFED] = gate
    started = s.post("k", ["drivers"])
    run = waits_for(s, "k")
    monkeypatch.setattr(s.ingests, "_write", full)
    gate.opened.set()
    assert s.app.state.runs.wait_idle(10)
    assert s.app.state.runs.get(run).status == "done"
    assert s.ingests.wait_idle(10)
    assert s.get(started).status == ("done" if times == 2 else "running")


def test_a_nightly_overtakes_a_backfill(s, packs_of_two):
    s.listed = OTHER + MANY
    s.ingest("first", ["listings", "bars"], symbols=["AAPL"])
    s.now += timedelta(days=1)
    started = {}

    def nightly():
        if "n" not in started:
            started["n"] = s.ingests.start(IngestRequest(key="nightly"))
            started["b"] = s.ingests.start(IngestRequest(key="other", sources=["bars"], symbols=["QQQ"]))

    s.instead["SA"] = nightly
    backfill, by = s.ingest("back", ["listings", "bars"], symbols=["SA", "SB", "SC", "SD"])
    # The pack that was under way, then the nightly (which keeps AAPL up to date), the other one, and the rest.
    assert s.asked() == ["AAPL", "SA", "SB", "AAPL", "QQQ", "SC", "SD"]
    nightly, other = s.get(started["n"]), s.get(started["b"])
    assert [x.status for x in (nightly, other, backfill)] == ["done"] * 3
    assert nightly.finished_at < other.finished_at < backfill.finished_at
    assert counts(by["bars"]) == (4, 4, 0)


def test_a_waiting_nightly_goes_before_an_older_backfill(s):
    gate = s.instead["gscpi_data.xlsx"] = Gate()
    s.post("running", ["drivers"])
    assert gate.reached.wait(10)
    backfill, nightly = s.post("back", ["listings"], all=True), s.post("night", ["listings"])
    assert (backfill.status, backfill.started_at, backfill.sources[0].status) == ("queued", None, "pending")
    gate.opened.set()
    assert s.finished(nightly)[0].finished_at <= s.get(backfill).started_at


def test_ticker_changes_while_a_backfill_stands_aside(s, packs_of_two):
    s.listed = OTHER + MANY
    s.ingest("first", ["listings"])

    def rename():
        s.instead.clear()
        s.skip = timedelta(days=1)
        s.listed = [("NEW" if a == "SC" else a, b) for a, b in s.listed]
        s.ingests.start(IngestRequest(key="night", sources=["listings"]))

    s.instead["SA"] = rename
    _, by = s.ingest("back", ["listings", "bars"], symbols=["SA", "SB", "SC"])
    assert s.asked() == ["SA", "SB", "NEW"] and counts(by["bars"]) == (3, 3, 0)


# -- restarts --------------------------------------------------------------------------------


@pytest.mark.parametrize("answered", [1, 2, 3, 4, 5])
def test_a_restart_fetches_nothing_twice(s, packs_of_two, answered):
    """Stopped after each number of answers: inside a pack and between two."""
    s.listed = OTHER + MANY
    s.ingest("l", ["listings"])
    s.instead["SB"] = not_found()
    s.stop_after = len(s.requests) + answered
    started = s.post("k", ["bars"], symbols=["SA", "SB", "SC", "SD", "SE", "SF", "NOPE"])
    s.ingests._thread.join(10)
    half = s.get(started)
    assert (half.status, half.sources[0].status) == ("running", "running")
    s.restart()
    done, by = s.finished(started)
    assert s.asked() == ["SA", "SB", "SC", "SD", "SE", "SF"]
    assert (done.status, done.started_at, counts(by["bars"])) == ("done", half.started_at, (7, 5, 2))
    assert "NOPE (unknown symbol), SB (No data found" in by["bars"].message
    assert by["bars"].rows == 5 * 31
    assert s.stored() == {f"S{c}": 30 for c in "ACDEF"}


def test_a_crash_between_the_load_and_its_notes(s, packs_of_two, monkeypatch):
    s.listed = OTHER + MANY
    s.ingest("l", ["listings"])

    def crash(*_):
        raise Stopped

    monkeypatch.setattr(s.ingests, "_note_loaded", crash)
    started = s.post("k", ["bars"], symbols=["SA", "SB"])
    s.ingests._thread.join(10)
    s.restart()
    _, by = s.finished(started)
    assert s.asked() == ["SA", "SB"] and (counts(by["bars"]), by["bars"].rows) == ((2, 2, 0), 62)


@pytest.mark.parametrize("source, files", [("listings", 2), ("drivers", 1)])
def test_a_restart_uses_the_files_already_archived(s, monkeypatch, source, files):
    def crash(*_):
        raise Stopped

    monkeypatch.setattr(s.ingests, "_load_file", crash)
    started = s.post("k", [source])
    s.ingests._thread.join(10)
    s.restart()
    done, by = s.finished(started)
    assert done.status == "done" and counts(by[source]) == (files, files, 0) and by[source].rows > 0
    assert len(s.requests) == files and len(s.items()) == 1


def test_a_source_that_finished_is_not_run_again(s):
    s.stop_after = 3  # both listings files and the index
    s.ingests._fetcher._last["yahoo.com"] = s.now + timedelta(hours=1)  # so that the first symbol waits, and is stopped
    started = s.post("k", symbols=["AAPL"])
    s.ingests._thread.join(10)
    assert [x.status for x in s.get(started).sources] == ["done", "done", "running", "pending"]
    s.restart()
    assert s.finished(started)[0].status == "done" and len(s.requests) == 4


def test_deleting_the_market_store_rebuilds_it(s):
    s.ingest("k", symbols=["AAPL", "BRK.B"])
    tables = ("bars", "driver_values", "series", "loads")
    before = [s.mkt(f"SELECT * FROM {t} ORDER BY ALL") for t in tables]
    n = len(s.requests)
    shutil.rmtree(s.root / "market")
    s.restart()
    assert s.ingests.wait_idle(10)
    assert [s.mkt(f"SELECT * FROM {t} ORDER BY ALL") for t in tables] == before
    assert len(s.requests) == n


def test_stopping_ends_a_wait_at_once(tmp_path):
    """The real sleep: the fetcher waits a minute after a 429, and close does not."""
    gate = Gate()

    def answer(_):
        gate()
        return httpx.Response(429)

    gate.opened.set()
    app = create_app(Settings(secret="s", mask_key="m", data_dir=tmp_path), transport=httpx.MockTransport(answer))
    started = app.state.ingests.start(IngestRequest(key="k", sources=["drivers"]))
    assert gate.reached.wait(10)
    app.state.ingests.close()
    assert not app.state.ingests._thread.is_alive()
    assert app.state.ingests.get(started.ingest_id).status == "running"
    app.state.runs.close()
    app.state.catalog.close()


def test_a_failing_load_at_start_does_not_end_the_thread(s, monkeypatch, caplog):
    monkeypatch.setattr(manager.Loader, "load_pending", lambda self: 1 / 0)
    s.restart()
    assert s.ingests.wait_idle(10) and "loading the archive at start failed" in caplog.text
    monkeypatch.undo()
    assert s.ingest("k", ["drivers"])[0].status == "done"
