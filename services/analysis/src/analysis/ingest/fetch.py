"""The only code that talks to a data source: polite, plain GETs, and it stops when a source says no.

Waiting and retrying exist for a source that is slow or broken. They are never a way round a refusal: an answer that
means "not you" or "not now" for longer than we wait ends the source (``SourceRefused``), and nothing here changes
how we present ourselves to get a different answer. No cookies are kept, no proxy or login is read from the
environment and redirects are not followed (the caller gets the 3xx), so each request is paced and judged by itself.

Two sources want to know who asks: the SEC a contact in the User-Agent, FRED a key in the URL. Each is added at the
moment of sending, over https, for that source's hosts only. What comes back from here (answers, errors, log lines)
never has them, so a caller can archive, store and log all of it.
"""

import logging
import re
import time
from collections.abc import Callable
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from email.utils import parsedate_to_datetime
from html import escape, unescape
from urllib.parse import quote, quote_plus, unquote, unquote_plus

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
_FRED_HOST = "api.stlouisfed.org"

# httpx logs every URL with its query at INFO, httpcore the headers it gets at DEBUG.
_LOGGERS = ("httpx", "httpcore.connection", "httpcore.http11", "httpcore.http2", "httpcore.proxy", "httpcore.socks")


class SourceRefused(Exception):
    """The source does not want these requests. The caller must stop asking it, not go on to its next URL."""


class FetchFailed(Exception):
    """This URL could not be read (broken, too slow or too large). Other URLs of the source may still work."""


class NotConfigured(Exception):
    """This source needs a setting that is not there. Nothing was sent."""


class Stopped(Exception):
    """Raised by an injected ``sleep`` when the service is stopping; a fetch lets it through."""


@dataclass(frozen=True)
class Answer:
    """``body`` is as sent, after transfer compression. Any status but the refusals and 5xx, so check for 200.
    ``url`` is the one asked for, without what was added to it."""

    status: int
    body: bytes
    url: str
    fetched_at: datetime


def _now() -> datetime:
    return datetime.now(UTC)


def _silent(_: logging.LogRecord) -> bool:
    return False


def _site(host: str) -> str:
    """The registrable domain, taken to be the last two labels. Where it is three (``co.uk``), sites share a pace."""
    return ".".join(host.split(".")[-2:])


class Fetcher:
    """One request at a time, at least ``interval_s`` apart per registrable domain: www.sec.gov and data.sec.gov are one
    source, and get one pace and one count of 429s. Not thread-safe: the ingest has one thread.

    ``clock`` returns an aware UTC time. ``sleep`` takes seconds and must return early by raising ``Stopped`` when
    the service stops: waits here can last minutes. The default ``sleep`` cannot be interrupted.

    ``sec_contact`` and ``fred_api_key`` go to the SEC and to FRED only; without one, its source is ``NotConfigured``.
    Creating a Fetcher silences the loggers of httpx for the whole process.
    """

    def __init__(
        self,
        transport: httpx.BaseTransport | None = None,
        interval_s: float = 1.0,
        clock: Callable[[], datetime] = _now,
        sleep: Callable[[float], None] = time.sleep,
        *,
        sec_contact: str | None = None,
        fred_api_key: str | None = None,
    ):
        # A filter, not a level or ``disabled``: those are set anew by whoever configures logging after us (uvicorn).
        for name in _LOGGERS:
            logging.getLogger(name).addFilter(_silent)
        self._sec_contact = sec_contact
        self._fred_api_key = fred_api_key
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
        # 429s in a row per site, across URLs: asking for the next symbol instead must not reset the count.
        self._throttled: dict[str, int] = {}
        self.sent = 0  # requests, repeated ones too

    def close(self) -> None:
        self._client.close()

    def get(self, url: str, first_bytes: int | None = None) -> Answer:
        """``first_bytes``: read only so many bytes of the body (all of a shorter one) and hang up, for a source that
        does not serve ranges."""
        site = _site(httpx.URL(url).host)
        secret = self._secret(url)
        failures = 0
        while True:
            self._pace(site)
            self.sent += 1
            asked: float | None = None
            try:
                answer, retry_after = self._request(url, first_bytes)
            except httpx.RequestError as e:
                answer, problem = None, _redact(f"{type(e).__name__}: {e}", secret)
            except (httpx.InvalidURL, httpx.StreamError, ValueError) as e:
                # Asking again would not help. Their text can hold the URL or a header as we sent it, so neither it nor
                # the error itself may get further than here.
                raise FetchFailed(f"{url}: " + _redact(f"{type(e).__name__}: {e}", secret)) from None
            finally:
                self._last[site] = self._clock()
            if answer is not None:
                asked = _seconds(retry_after, answer.fetched_at)
                if answer.status == 429:
                    self._wait_throttled(site, asked)
                    continue
                self._throttled.pop(site, None)
                if answer.status < 500:
                    if _repeats(answer.body.decode(errors="replace"), secret):
                        raise FetchFailed(
                            f"{url}: the body repeats our contact or key, or a part of it, so it cannot be archived"
                        )
                    return answer
                problem = f"status {answer.status}"
            if failures == len(BACKOFF_S):
                raise FetchFailed(f"{url}: {problem} ({failures + 1} attempts)")
            self._wait(site, BACKOFF_S[failures], asked)
            failures += 1

    def check(self, url: str) -> None:
        """Raises ``NotConfigured`` when the setting that this URL's source needs is not there."""
        self._secret(url)

    def _secret(self, url: str) -> str | None:
        """The one this URL's host is to get, None for a host that gets none."""
        parsed = httpx.URL(url)
        if _is_sec(parsed.host):
            name, secret = "SEC_CONTACT", self._sec_contact
        elif parsed.host == _FRED_HOST:
            name, secret = "FRED_API_KEY", self._fred_api_key
        else:
            return None
        if not secret:
            raise NotConfigured(f"{parsed.host} is not asked without {name}")
        if parsed.scheme != "https":
            raise FetchFailed(f"{url}: {parsed.host} is asked over https only")
        return secret

    def _pace(self, site: str) -> None:
        last = self._last.get(site)
        if last is None:
            return
        left = self._interval_s - (self._clock() - last).total_seconds()
        if left > 0:
            self._sleep(min(left, self._interval_s))  # min: a clock set back must not turn into a long wait

    def _wait_throttled(self, site: str, asked: float | None) -> None:
        count = self._throttled.get(site, 0) + 1
        self._throttled[site] = count
        if count > len(THROTTLED_S):
            raise SourceRefused(f"{site} answered 429 {count} times in a row")
        self._wait(site, THROTTLED_S[count - 1] if asked is None else 0.0, asked)

    def _wait(self, site: str, ours: float, asked: float | None) -> None:
        """Wait the longer of our backoff and what the source asked. Coming back sooner than asked is not an option."""
        if asked is not None and asked > MAX_RETRY_AFTER_S:
            raise SourceRefused(f"{site} asked to wait {asked:.0f} s, longer than our {MAX_RETRY_AFTER_S:.0f} s")
        self._sleep(max(ours, asked or 0.0))

    def _request(self, url: str, first_bytes: int | None) -> tuple[Answer, str | None]:
        self._client.cookies.clear()
        deadline = self._clock() + timedelta(seconds=TIMEOUT_S)
        target, headers = httpx.URL(url), {}
        if secret := self._secret(url):
            if target.host == _FRED_HOST:
                target = target.copy_merge_params({"api_key": secret})
            else:
                headers = {"User-Agent": f"{USER_AGENT} {secret}"}
        with self._client.stream("GET", target, headers=headers) as response:
            # Judged before the body is read: a refusal whose body breaks off is not a transport failure to retry.
            if response.status_code in REFUSED:
                raise SourceRefused(f"{response.url.host} answered {response.status_code}")
            body = bytearray()
            for chunk in response.iter_bytes() if response.status_code != 429 else ():
                body += chunk
                if first_bytes is not None and len(body) >= first_bytes:
                    del body[first_bytes:]
                    break
                if len(body) > MAX_BODY_BYTES:
                    raise FetchFailed(f"{url}: the body is larger than {MAX_BODY_BYTES} bytes")
                # httpx limits each read, so a source that drips bytes would otherwise hold the thread forever.
                if self._clock() > deadline:
                    raise httpx.ReadTimeout(f"no whole answer within {TIMEOUT_S:.0f} s")
            answer = Answer(response.status_code, bytes(body), url, self._clock())
            return answer, response.headers.get("Retry-After")


def _is_sec(host: str) -> bool:
    return host.split(".")[-2:] == ["sec", "gov"]


def _parts(secret: str | None) -> list[str]:
    """What must not be told: the secret, and an address in it alone."""
    if not secret:
        return []
    return [secret, *(p for word in secret.split() if "@" in (p := word.strip("<>()[]{},;:\"'")) and p != secret)]


def _plain(text: str) -> str:
    return " ".join(text.split()).casefold()


def _repeats(text: str, secret: str | None) -> bool:
    """Whether a text has a part of the secret in any case, as it is or as JSON, HTML or a URL would write it."""
    parts = [_plain(p) for p in _parts(secret)]
    if not parts:
        return False
    decoded = unescape(re.sub(r"\\u([0-9a-fA-F]{4})", lambda m: chr(int(m[1], 16)), text).replace("\\/", "/"))
    for form in (text, decoded, unquote(decoded), unquote_plus(decoded)):
        plain = _plain(form)
        if any(p in plain for p in parts):
            return True
    return False


def _redact(text: str, secret: str | None) -> str:
    for part in _parts(secret):
        for form in (part, quote(part), quote(part, safe=""), quote_plus(part), escape(part)):
            text = re.sub(re.escape(form), "[redacted]", text, flags=re.IGNORECASE)
    return "[redacted]" if _repeats(text, secret) else text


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
