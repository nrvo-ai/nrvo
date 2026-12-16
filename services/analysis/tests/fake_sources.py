"""The service on fake sources: every download is answered here, and time passes only by sleeping."""

import json
import threading
from datetime import UTC, datetime, timedelta

import httpx
from fastapi.testclient import TestClient
from market_items import chart, listing_files
from test_gscpi import workbook

from analysis.app import create_app
from analysis.config import Settings
from analysis.contract import Ingest
from analysis.ingest.fetch import Stopped
from analysis.sign import sign_request
from analysis.store.archive import Archive
from analysis.store.market import MarketStore

SECRET = "test-secret"
OTHER = [("BRK.B", "Berkshire Hathaway Inc."), ("ZIM", "ZIM Integrated Shipping"), ("ABR$D", "Arbor Realty Pref D")]
GSCPI = [("31-Jan-1998", -1.0), ("28-Feb-1998", -0.5)]


class Service:
    """An app on ``root``. ``restart`` makes another one on the same data, as a deploy does."""

    def __init__(self, root, **settings):
        self.root = root
        self.settings = Settings(secret=SECRET, data_dir=root, mask_key="mask", **settings)
        self.now = datetime(2026, 3, 3, 22, 30, tzinfo=UTC)
        self.requests: list[httpx.URL] = []
        self.listed = OTHER
        # What a symbol (Yahoo's), a file or a host gives instead: a response, an exception or a function that may
        # return either, or None for the usual answer.
        self.instead: dict = {}
        self.skip = timedelta()  # passes at the next wait (during an answer it would count as a slow one)
        self.stop_after: int | None = None  # requests until the service is stopped, at its next wait
        self.app = self._app()

    def _app(self):
        app = create_app(
            self.settings, transport=httpx.MockTransport(self._answer), clock=lambda: self.now, sleep=self._sleep
        )
        self.client = TestClient(app)
        return app

    @property
    def ingests(self):
        return self.app.state.ingests

    def close(self):
        for part in ("ingests", "runs", "catalog"):
            getattr(self.app.state, part).close()

    def restart(self):
        self.close()  # closing twice does no harm
        self.stop_after = None
        self.app = self._app()

    # -- the sources -----------------------------------------------------------------------------

    def _sleep(self, seconds):
        self.now += timedelta(seconds=seconds) + self.skip
        self.skip = timedelta()
        if self.stop_after is not None and len(self.requests) >= self.stop_after:
            raise Stopped

    def _answer(self, request):
        self.requests.append(request.url)
        what = request.url.path.rpartition("/")[2]
        for key in (what, request.url.host):
            answer = self.instead.get(key)
            answer = answer() if callable(answer) else answer
            if isinstance(answer, Exception):
                raise answer
            if answer is not None:
                return answer
        return httpx.Response(200, content=self._body(what))

    def _body(self, what):
        day = self.now.date()
        if what in ("nasdaqlisted.txt", "otherlisted.txt"):
            # Made at noon of that day in New York.
            return listing_files(str(day), self.listed, at="12:00")[what == "otherlisted.txt"]
        if what == "gscpi_data.xlsx":
            return workbook(GSCPI)
        return bars(what, day)

    def asked(self):
        """Yahoo's symbols, in the order asked for."""
        return [u.path.rpartition("/")[2] for u in self.requests if "yahoo" in u.host]

    def ranges(self):
        """{symbol: the window of its last request}"""
        return {u.path.rpartition("/")[2]: u.params.get("range", "full") for u in self.requests if "yahoo" in u.host}

    # -- asking the service ----------------------------------------------------------------------

    def http(self, method, path, body=None):
        data = b"" if body is None else json.dumps(body).encode()
        headers = {**sign_request(SECRET, method, path, data), "content-type": "application/json"}
        return self.client.request(method, path, content=data, headers=headers)

    def post(self, key, sources=None, symbols=None, all=False):
        body = {"key": key, "sources": sources, "symbols": symbols, "allSymbols": all}
        res = self.http("POST", "/ingests", body)
        assert res.status_code == 200, res.text
        return Ingest.model_validate(res.json())

    def get(self, ingest):
        res = self.http("GET", f"/ingests/{ingest.ingest_id}")
        assert res.status_code == 200, res.text
        return Ingest.model_validate(res.json())

    def ingest(self, key, *args, **kwargs):
        """Start it and wait for its end; returns it with its sources by name."""
        started = self.post(key, *args, **kwargs)
        return self.finished(started)

    def finished(self, ingest):
        assert self.ingests.wait_idle(10)
        done = self.get(ingest)
        return done, {s.source: s for s in done.sources}

    # -- what it holds ---------------------------------------------------------------------------

    def items(self, source=None):
        return [i for i in Archive(self.root).items() if source in (None, i.source)]

    def cat(self, sql, *params):
        return self.app.state.catalog.cursor().execute(sql, list(params)).fetchall()

    def mkt(self, sql):
        return self.ingests._market_rows(sql, [])

    def generations(self):
        return len(list(MarketStore(self.root).directory.glob("g*")))

    def stored(self):
        """{symbol: number of bars}"""
        symbols = dict(self.cat("SELECT entity_id, symbol FROM listing_state"))
        return {symbols[id]: n for id, n in self.mkt("SELECT entity_id, count(*) FROM bars GROUP BY ALL ORDER BY ALL")}


def weekdays(day, n):
    days = [day - timedelta(days=i) for i in range(2 * n)]
    return sorted([d for d in days if d.weekday() < 5][:n])


def bars(symbol, day, n=30, close=10.0):
    return chart(symbol, [(str(d), close, 1000) for d in weekdays(day, n)])


def not_found():
    error = {"code": "Not Found", "description": "No data found, symbol may be delisted"}
    return httpx.Response(404, json={"chart": {"result": None, "error": error}})


class Gate:
    """Holds a source's answer until it is opened, so that an ingest is certain to be running."""

    def __init__(self):
        self.reached, self.opened = threading.Event(), threading.Event()

    def __call__(self):
        self.reached.set()
        assert self.opened.wait(10)
        return None
