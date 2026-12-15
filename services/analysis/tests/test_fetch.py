from datetime import UTC, datetime, timedelta

import httpx
import pytest

from analysis.ingest import fetch
from analysis.ingest.fetch import Fetcher, FetchFailed, SourceRefused, Stopped

URL = "https://one.test/a"


class World:
    """A fake source and a fake clock: sleeping moves the clock, and nothing else does."""

    def __init__(self, *answers, interval_s=1.0):
        self.answers = list(answers)
        self.now = datetime(2026, 1, 5, 12, tzinfo=UTC)
        self.sleeps = []
        self.requests = []
        self.fetcher = Fetcher(httpx.MockTransport(self.handle), interval_s, lambda: self.now, self.sleep)

    def handle(self, request):
        self.requests.append(request)
        answer = self.answers.pop(0) if self.answers else httpx.Response(200, content=b"ok")
        if isinstance(answer, Exception):
            raise answer
        return answer

    def sleep(self, seconds):
        self.sleeps.append(seconds)
        self.now += timedelta(seconds=seconds)


def throttled(after=None):
    return httpx.Response(429, headers={} if after is None else {"Retry-After": after})


def test_answer_and_what_we_send():
    w = World(httpx.Response(200, content=b"abc", headers={"Set-Cookie": "id=1"}))
    answer = w.fetcher.get(URL)
    assert (answer.status, answer.body, answer.url, answer.fetched_at) == (200, b"abc", URL, w.now)
    w.fetcher.get(URL)
    for request in w.requests:
        assert request.headers["user-agent"] == "nrvo-markets/0.1"
        assert set(request.headers) == {"host", "accept", "accept-encoding", "connection", "user-agent"}


def test_interval_is_per_host():
    w = World()
    w.fetcher.get(URL)
    w.fetcher.get("https://two.test/a")
    assert w.sleeps == []
    w.now += timedelta(seconds=0.25)
    w.fetcher.get("https://one.test/b")
    assert w.sleeps == [0.75]
    w.now += timedelta(seconds=5)
    w.fetcher.get(URL)
    assert w.sleeps == [0.75]


@pytest.mark.parametrize("status", [404, 400, 302])
def test_other_statuses_are_answers(status):
    w = World(httpx.Response(status, headers={"Location": "https://two.test/"}))
    assert w.fetcher.get(URL).status == status
    assert len(w.requests) == 1


@pytest.mark.parametrize("status", [401, 403, 451, 999])
def test_refusal_stops_at_once(status):
    w = World(httpx.Response(status))
    with pytest.raises(SourceRefused):
        w.fetcher.get(URL)
    assert len(w.requests) == 1 and w.sleeps == []


@pytest.mark.parametrize(("status", "requests"), [(403, 1), (429, 3)])
def test_a_refusal_with_a_broken_body_is_still_a_refusal(status, requests):
    def broken():
        yield b"x"
        raise httpx.ReadError("gone")

    w = World(*[httpx.Response(status, content=broken()) for _ in range(5)])
    with pytest.raises(SourceRefused):
        w.fetcher.get(URL)
    assert len(w.requests) == requests


def test_broken_source_is_retried_then_fails():
    w = World(httpx.Response(503), httpx.ConnectError("down"))
    assert w.fetcher.get(URL).status == 200
    assert w.sleeps == [2.0, 10.0]
    w = World(*[httpx.Response(500)] * 9)
    with pytest.raises(FetchFailed, match="status 500"):
        w.fetcher.get(URL)
    assert len(w.requests) == 4


def test_retry_after_is_honoured():
    w = World(throttled("90"), throttled("Mon, 05 Jan 2026 12:05:00 GMT"))
    assert w.fetcher.get(URL).status == 200
    assert w.sleeps == [90.0, 210.0]
    w = World(httpx.Response(503, headers={"Retry-After": "30"}))
    w.fetcher.get(URL)
    assert w.sleeps == [30.0]


def test_a_longer_wait_than_ours_is_a_refusal():
    w = World(throttled("900"))
    w.fetcher.get(URL)
    assert w.sleeps == [900.0]
    w = World(throttled("901"))
    with pytest.raises(SourceRefused):
        w.fetcher.get(URL)
    assert w.sleeps == []


def test_third_429_in_a_row_is_a_refusal_even_across_urls():
    w = World(throttled(), throttled("soon"), throttled())
    with pytest.raises(SourceRefused):
        w.fetcher.get(URL)
    assert len(w.requests) == 3 and w.sleeps == [60.0, 120.0]
    w.answers = [throttled()]
    with pytest.raises(SourceRefused):
        w.fetcher.get("https://one.test/b")
    assert w.fetcher.get(URL).status == 200
    w.answers = [throttled()]
    assert w.fetcher.get(URL).status == 200  # an answer in between starts the count again


def test_body_cap(monkeypatch):
    monkeypatch.setattr(fetch, "MAX_BODY_BYTES", 10)
    w = World(httpx.Response(200, content=b"x" * 10), httpx.Response(200, content=b"x" * 11))
    assert len(w.fetcher.get(URL).body) == 10
    with pytest.raises(FetchFailed, match="larger"):
        w.fetcher.get(URL)
    assert len(w.requests) == 2


def test_a_dripping_body_times_out():
    w = World()

    def drip():
        for _ in range(4):
            w.now += timedelta(seconds=20)
            yield b"x"

    w.answers = [httpx.Response(200, content=drip())]
    assert w.fetcher.get(URL).body == b"ok"
    assert w.sleeps == [2.0]


def test_stop_interrupts_a_wait():
    def stop(_):
        raise Stopped

    fetcher = Fetcher(httpx.MockTransport(lambda _: httpx.Response(500)), sleep=stop)
    with pytest.raises(Stopped):
        fetcher.get(URL)
