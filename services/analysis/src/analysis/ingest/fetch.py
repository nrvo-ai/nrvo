"""The only code that talks to a data source: polite, plain GETs, and it stops when a source says no.

Waiting and retrying exist for a source that is slow or broken. They are never a way round a refusal: an answer that
means "not you" or "not now" for longer than we wait ends the source (``SourceRefused``), and nothing here changes
how we present ourselves to get a different answer. No cookies are kept, no proxy or login is read from the
environment and redirects are not followed (the caller gets the 3xx), so each request is paced and judged by itself.
"""

import time
from collections.abc import Callable
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from email.utils import parsedate_to_datetime

import httpx

USER_AGENT = "nrvo-markets/0.1"
TIMEOUT_S = 30.0
MAX_BODY_BYTES = 50 * 1024 * 1024
# One wait per retry of a 5xx or a transport failure; after the last one the fetch fails.
BACKOFF_S = (2.0, 10.0, 60.0)
# Waits after the first and the second 429 that name no time; the third 429 in a row is a refusal.
THROTTLED_S = (60.0, 120.0)
MAX_RETRY_AFTER_S = 15 * 60.0
REFUSED = frozenset({401, 403, 451, 999})


class SourceRefused(Exception):
    """The source does not want these requests. The caller must stop asking it, not go on to its next URL."""


class FetchFailed(Exception):
    """This URL could not be read (broken, too slow or too large). Other URLs of the source may still work."""


class Stopped(Exception):
    """Raised by an injected ``sleep`` when the service is stopping; a fetch lets it through."""


@dataclass(frozen=True)
class Answer:
    """``body`` is as sent, after transfer compression. Any status but the refusals and 5xx, so check for 200."""

    status: int
    body: bytes
    url: str
    fetched_at: datetime


def _now() -> datetime:
    return datetime.now(UTC)


class Fetcher:
    """One request at a time, at least ``interval_s`` apart per host. Not thread-safe: the ingest has one thread.

    ``clock`` returns an aware UTC time. ``sleep`` takes seconds and must return early by raising ``Stopped`` when
    the service stops: waits here can last minutes. The default ``sleep`` cannot be interrupted.
    """

    def __init__(
        self,
        transport: httpx.BaseTransport | None = None,
        interval_s: float = 1.0,
        clock: Callable[[], datetime] = _now,
        sleep: Callable[[float], None] = time.sleep,
    ):
        self._client = httpx.Client(
            transport=transport,
            headers={"User-Agent": USER_AGENT},
            timeout=TIMEOUT_S,
            follow_redirects=False,
            trust_env=False,
        )
        self._interval_s = interval_s
        self._clock = clock
        self._sleep = sleep
        self._last: dict[str, datetime] = {}
        # 429s in a row per host, across URLs: asking for the next symbol instead must not reset the count.
        self._throttled: dict[str, int] = {}

    def close(self) -> None:
        self._client.close()

    def get(self, url: str) -> Answer:
        host = httpx.URL(url).host
        failures = 0
        while True:
            self._pace(host)
            asked: float | None = None
            try:
                answer, retry_after = self._request(url)
            except httpx.RequestError as e:
                answer, problem = None, f"{type(e).__name__}: {e}"
            finally:
                self._last[host] = self._clock()
            if answer is not None:
                asked = _seconds(retry_after, answer.fetched_at)
                if answer.status == 429:
                    self._wait_throttled(host, asked)
                    continue
                self._throttled.pop(host, None)
                if answer.status < 500:
                    return answer
                problem = f"status {answer.status}"
            if failures == len(BACKOFF_S):
                raise FetchFailed(f"{url}: {problem} ({failures + 1} attempts)")
            self._wait(host, BACKOFF_S[failures], asked)
            failures += 1

    def _pace(self, host: str) -> None:
        last = self._last.get(host)
        if last is None:
            return
        left = self._interval_s - (self._clock() - last).total_seconds()
        if left > 0:
            self._sleep(min(left, self._interval_s))  # min: a clock set back must not turn into a long wait

    def _wait_throttled(self, host: str, asked: float | None) -> None:
        count = self._throttled.get(host, 0) + 1
        self._throttled[host] = count
        if count > len(THROTTLED_S):
            raise SourceRefused(f"{host} answered 429 {count} times in a row")
        self._wait(host, THROTTLED_S[count - 1] if asked is None else 0.0, asked)

    def _wait(self, host: str, ours: float, asked: float | None) -> None:
        """Wait the longer of our backoff and what the source asked. Coming back sooner than asked is not an option."""
        if asked is not None and asked > MAX_RETRY_AFTER_S:
            raise SourceRefused(f"{host} asked to wait {asked:.0f} s, longer than our {MAX_RETRY_AFTER_S:.0f} s")
        self._sleep(max(ours, asked or 0.0))

    def _request(self, url: str) -> tuple[Answer, str | None]:
        self._client.cookies.clear()
        deadline = self._clock() + timedelta(seconds=TIMEOUT_S)
        with self._client.stream("GET", url) as response:
            # Judged before the body is read: a refusal whose body breaks off is not a transport failure to retry.
            if response.status_code in REFUSED:
                raise SourceRefused(f"{response.url.host} answered {response.status_code}")
            body = bytearray()
            for chunk in response.iter_bytes() if response.status_code != 429 else ():
                body += chunk
                if len(body) > MAX_BODY_BYTES:
                    raise FetchFailed(f"{url}: the body is larger than {MAX_BODY_BYTES} bytes")
                # httpx limits each read, so a source that drips bytes would otherwise hold the thread forever.
                if self._clock() > deadline:
                    raise httpx.ReadTimeout(f"no whole answer within {TIMEOUT_S:.0f} s")
            answer = Answer(response.status_code, bytes(body), url, self._clock())
            return answer, response.headers.get("Retry-After")


def _seconds(retry_after: str | None, now: datetime) -> float | None:
    """``Retry-After`` is a number of seconds or an HTTP date; anything else counts as absent."""
    if retry_after is None:
        return None
    value = retry_after.strip()
    if value.isascii() and value.isdigit():
        return float(value)
    try:
        at = parsedate_to_datetime(value)
    except ValueError:
        return None
    if at.tzinfo is None:
        at = at.replace(tzinfo=UTC)
    return max((at - now).total_seconds(), 0.0)
