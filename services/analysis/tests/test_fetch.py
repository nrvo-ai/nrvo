import logging
import traceback
from datetime import UTC, datetime, timedelta
from urllib.parse import quote, quote_plus

import httpx
import pytest

from analysis.ingest import fetch
from analysis.ingest.fetch import Fetcher, FetchFailed, NotConfigured, SourceRefused, Stopped, _redact

URL = "https://one.test/a"
SEC, SEC_DATA = "https://www.sec.gov/a", "https://data.sec.gov/b"
FRED = "https://api.stlouisfed.org/fred/series?series_id=X"
CONTACT, KEY = "Test Desk test-contact", "test-fred-key"


class World:
    """A fake source and a fake clock: sleeping moves the clock, and nothing else does."""

    def __init__(self, *answers, interval_s=1.0, **secrets):
        self.answers = list(answers)
        self.now = datetime(2026, 1, 5, 12, tzinfo=UTC)
        self.sleeps = []
        self.requests = []
        self.fetcher = Fetcher(httpx.MockTransport(self.handle), interval_s, lambda: self.now, self.sleep, **secrets)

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


def test_interval_is_per_site():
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


# -- the first bytes only --------------------------------------------------------------------


def test_first_bytes_reads_no_further():
    read = []

    def body():
        for chunk in (b"abc", b"def", b"ghi"):
            read.append(chunk)
            yield chunk

    w = World(httpx.Response(200, content=body()), httpx.Response(200, content=b"abc"))
    assert w.fetcher.get(URL, first_bytes=4).body == b"abcd"
    assert read == [b"abc", b"def"]
    assert w.fetcher.get(URL, first_bytes=4).body == b"abc"


# -- secrets ---------------------------------------------------------------------------------


def secretive(*answers, contact=CONTACT, key=KEY):
    return World(*answers, sec_contact=contact, fred_api_key=key)


def forms(secret):
    return {secret, quote(secret, safe=""), quote_plus(secret)}


def clean(text):
    return not any(form in text for secret in (CONTACT, KEY) for form in forms(secret))


def test_each_secret_goes_to_its_own_host_only():
    w = secretive()
    others = ["https://notsec.gov/", "https://sec.gov.example/", "https://sec.gov@one.test/", "http://one.test/sec.gov"]
    others += ["https://stlouisfed.org/", "https://x.api.stlouisfed.org/", "https://api.stlouisfed.org.example/"]
    for url in [SEC, SEC_DATA, "https://SEC.gov/", FRED, *others]:
        answer = w.fetcher.get(url)
        assert answer.url == url and clean(repr(answer))
    *sec, fred = w.requests[:4]
    for request in sec:
        assert request.headers["user-agent"] == f"nrvo-markets/0.1 {CONTACT}"
        assert KEY not in str(request.url)
    assert dict(fred.url.params) == {"series_id": "X", "api_key": KEY}
    assert fred.headers["user-agent"] == "nrvo-markets/0.1"
    for request in w.requests[4:]:
        assert request.headers["user-agent"] == "nrvo-markets/0.1"
        assert clean(str(request.url))


@pytest.mark.parametrize(("url", "name"), [(SEC, "SEC_CONTACT"), (SEC_DATA, "SEC_CONTACT"), (FRED, "FRED_API_KEY")])
def test_without_its_secret_a_host_is_not_asked(url, name):
    w = World()
    with pytest.raises(NotConfigured, match=name):
        w.fetcher.get(url)
    assert w.requests == [] and w.sleeps == []


@pytest.mark.parametrize("url", [SEC, FRED])
def test_a_secret_is_never_sent_in_the_clear(url):
    w = secretive()
    with pytest.raises(FetchFailed, match="https"):
        w.fetcher.get(url.replace("https", "http"))
    assert w.requests == []


@pytest.mark.parametrize("url", [SEC, FRED])
def test_a_redirect_takes_no_secret_elsewhere(url):
    w = secretive(httpx.Response(302, headers={"Location": "https://two.test/"}))
    answer = w.fetcher.get(url)
    assert (answer.status, answer.url) == (302, url)
    assert [r.url.host for r in w.requests] == [httpx.URL(url).host]


@pytest.mark.parametrize("secret", [CONTACT, KEY, "a+b/c d&e"])
def test_errors_do_not_tell_secrets(monkeypatch, secret):
    monkeypatch.setattr(fetch, "MAX_BODY_BYTES", 10)

    def told(url, answer):
        def handle(request):
            if answer is not None:
                return answer
            raise httpx.ConnectError(f"no way to {request.url} as {request.headers['user-agent']}")

        now = [datetime(2026, 1, 5, tzinfo=UTC)]
        f = Fetcher(
            httpx.MockTransport(handle), 1, lambda: now[0], lambda _: None, sec_contact=secret, fred_api_key=secret
        )
        with pytest.raises((FetchFailed, SourceRefused)) as e:
            f.get(url)
        return "".join(traceback.format_exception(e.value))

    for url in (SEC, FRED):
        assert "no way to" in told(url, None)
        for answer in (None, httpx.Response(500), httpx.Response(403), httpx.Response(200, content=b"x" * 11)):
            text = told(url, answer)
            assert not any(form in text for form in forms(secret)), text


@pytest.mark.parametrize(("url", "secret"), [(SEC, CONTACT), (FRED, KEY)])
def test_a_body_that_repeats_the_secret_is_not_kept(url, secret):
    w = secretive(httpx.Response(302, content=f"<a href='/?x={quote(secret)}'>".encode()))
    with pytest.raises(FetchFailed, match="repeats") as e:
        w.fetcher.get(url)
    assert clean(str(e.value))


def test_the_http_library_logs_nothing(caplog):
    for name in (None, "httpx", "httpcore", "httpcore.http11", "httpcore.connection"):
        caplog.set_level(logging.DEBUG, logger=name)
    w = secretive()
    logging.getLogger("httpx").disabled = False  # what logging.config does to every logger when uvicorn starts
    w.fetcher.get(FRED)
    w.fetcher.get(SEC)
    logging.getLogger("httpcore.http11").debug("a request to %s", KEY)
    assert caplog.records == []
    logging.getLogger("analysis.ingest").debug("ours")
    assert caplog.messages == ["ours"]


def test_sec_hosts_share_one_pace_and_one_count_of_429s():
    w = secretive()
    w.fetcher.get(SEC)
    w.fetcher.get(SEC_DATA)
    assert w.sleeps == [1.0]
    w.fetcher.get(FRED)
    assert w.sleeps == [1.0]
    w.answers = [throttled(), throttled(), throttled()]
    with pytest.raises(SourceRefused):
        w.fetcher.get(SEC)
    w.answers = [throttled()]
    with pytest.raises(SourceRefused, match="4 times"):
        w.fetcher.get(SEC_DATA)


@pytest.mark.parametrize("error", [ValueError, httpx.InvalidURL])
@pytest.mark.parametrize("url", ["https://www.sec.gov/x", "https://api.stlouisfed.org/fred/series"])
def test_an_unexpected_error_does_not_tell_secrets_either(url, error):
    def answer(request):
        raise error(f"cannot send {request.url} with {request.headers['User-Agent']}")

    with pytest.raises(FetchFailed, match="cannot send") as e:
        Fetcher(httpx.MockTransport(answer), sec_contact=CONTACT, fred_api_key=KEY).get(url)
    assert clean("".join(traceback.format_exception(e.value)))


ADDRESS = "Test Desk <desk+sec@mail.test>"


@pytest.mark.parametrize(
    "echo",
    [
        "you are desk+sec@mail.test",
        "you are Desk+SEC@Mail.Test",
        "<p>Test Desk &lt;desk+sec@mail.test&gt;</p>",
        "<p>desk&#43;sec&#64;mail.test</p>",
        "/blocked?who=desk%2Bsec%40mail.test",
        '{"agent": "desk\\u002bsec\\u0040mail.test"}',
        "Test Desk\n  <desk+sec@mail.test>",
    ],
)
def test_a_part_of_the_contact_is_found_however_it_is_written(echo):
    w = secretive(httpx.Response(200, content=echo.encode()), contact=ADDRESS)
    with pytest.raises(FetchFailed, match="repeats our contact") as e:
        w.fetcher.get(SEC)
    assert "mail.test" not in str(e.value).lower()
    assert "mail" not in _redact(f"ConnectError: {echo}", ADDRESS).lower()


def test_a_word_of_the_contact_alone_is_no_echo():
    w = secretive(httpx.Response(200, content=b"Test Desk Inc, sec@mail.test"), contact=ADDRESS)
    assert w.fetcher.get(SEC).status == 200
