"""The ``companies`` source of an ingest: what to ask the SEC, in which order, and when to stop.

First the list of tickers, then for the companies of the assets asked for (as ``bars`` takes them) the submissions,
their older pages and the headers of the annual reports, each only when it is missing or old. What is missing is read
from the catalog, so the next ingest goes on where one was cut short or had enough for one night.
"""

from collections.abc import Callable, Sequence
from dataclasses import dataclass, field
from datetime import UTC, datetime

from ..store.archive import Archive, Item
from ..store.catalog import Catalog
from . import BadAnswer, sec
from .companies import Wanted, companies_of, parse, wanted
from .fetch import Answer, Fetcher, FetchFailed, SourceRefused

# Answers a nightly asks for at most, so that the runs waiting for it wait a quarter of an hour and not a day.
NIGHTLY = 900
UNREACHABLE = 3  # answers in a row that did not come before the source is given up
USELESS = 5  # companies in a row whose answers were not what the adapter knows
_ARCHIVE = {
    sec.SUBMISSIONS: sec.archive_submissions,
    sec.PAGES: sec.archive_pages,
    sec.HEADERS: sec.archive_headers,
}
LOAD_EVERY = 1000  # answers archived before they are loaded: each load copies the whole market store


class GaveUp(Exception):
    """The SEC did not refuse, but what it gives is of no use."""


@dataclass
class Counts:
    requested: int = 0
    fetched: int = 0
    failed: int = 0
    unreachable: int = 0  # in a row
    useless: set[str] = field(default_factory=set)  # companies in a row
    first_failure: str | None = None

    def fail(self, about: str, why: str) -> None:
        self.failed += 1
        self.first_failure = self.first_failure or f"{about} ({why})"


class CompaniesJob:
    """One run of the source for one ingest. ``load`` loads what is archived; ``between_packs`` is called before each
    pack (other ingests may go first there, or we are told to stop) and ``report`` after it."""

    def __init__(
        self,
        archive: Archive,
        catalog: Catalog,
        fetcher: Fetcher,
        clock: Callable[[], datetime],
        ingest_id: str,
        load: Callable[[], None],
        between_packs: Callable[[], None],
        report: Callable[[Counts, str | None], None],
    ):
        self._archive = archive
        self._catalog = catalog
        self._fetcher = fetcher
        self._clock = clock
        self._meta = {"ingest": ingest_id}
        self._load = load
        self._between_packs = between_packs
        self._report = report
        self.counts = Counts()

    def run(self, assets: Sequence[str], archived: Sequence[Item], nightly: bool) -> None:
        """``archived``: what this ingest already has from the SEC, from before a restart. ``nightly``: also go on with
        the companies that were read before, within the limit of a night."""
        c = self.counts
        c.requested = c.fetched = sum(len(i.meta.get("members", [None])) for i in archived)
        if not any(i.kind == sec.TICKERS for i in archived):
            self._tickers()
        self._load()
        today = self._clock().astimezone(UTC).date()
        for kind in _ARCHIVE:
            todo = self._wanted(kind, assets, nightly, today)
            if nightly:
                todo = todo[: max(0, NIGHTLY - c.requested)]
            self._fetch(kind, todo)
        self._tell(sum(len(self._wanted(k, assets, nightly, today)) for k in _ARCHIVE))

    def _wanted(self, kind: str, assets: Sequence[str], nightly: bool, today) -> list[Wanted]:
        cur = self._catalog.cursor()
        todo = wanted(cur, kind, companies_of(cur, assets, today), today)
        if nightly:
            named = set(todo)
            todo += [w for w in wanted(cur, kind, None, today) if w not in named]
        return todo

    def _tell(self, left: int | None = None) -> None:
        c, parts = self.counts, []
        if c.failed:
            parts.append(f"{c.failed} of {c.requested} answers failed, the first: {c.first_failure}.")
        if left:
            parts.append(f"{left} more answers are wanted; the next ingests ask for them.")
        self._report(c, " ".join(parts) or None)

    def _tickers(self) -> None:
        c = self.counts
        c.requested += 1
        try:
            answer = self._fetcher.get(sec.TICKERS_URL)
            if answer.status != 200:
                raise FetchFailed(f"{sec.TICKERS_URL}: status {answer.status}")
        except (FetchFailed, SourceRefused) as e:
            c.fail("the list of tickers", str(e))
            self._tell()
            raise
        c.fetched += 1
        sec.archive_tickers(self._archive, answer, self._meta)

    def _fetch(self, kind: str, todo: list[Wanted]) -> None:
        since_load = 0
        problem: Exception | None = None
        while todo and not problem:
            self._between_packs()
            pack, todo = todo[: sec.PACK], todo[sec.PACK :]
            since_load += len(pack)
            try:
                self._fetch_pack(kind, pack)
            except (GaveUp, SourceRefused) as e:
                problem = e
            if since_load >= LOAD_EVERY or problem or not todo:
                self._load()
                since_load = 0
        if problem:
            raise problem

    def _fetch_pack(self, kind: str, pack: list[Wanted]) -> None:
        """Archive what came, also when the source or we stop midway."""
        c = self.counts
        answers: list[tuple[str, str, Answer]] = []
        try:
            for w in pack:
                c.requested += 1
                try:
                    answer = self._fetcher.get(w.url, first_bytes=sec.HEADER_BYTES if kind == sec.HEADERS else None)
                except FetchFailed as e:
                    c.fail(w.about, str(e))
                    c.unreachable += 1
                    if c.unreachable >= UNREACHABLE:
                        raise GaveUp(f"Gave up after {UNREACHABLE} answers in a row that did not come: {e}") from e
                    continue
                except SourceRefused as e:
                    c.fail(w.about, str(e))
                    raise
                c.unreachable = 0
                # Kept whatever it is: the load finds the same, notes it, and nobody asks again for a while.
                answers.append((w.about, w.company_id, answer))
                if why := _judge(kind, w, answer):
                    c.fail(w.about, why)
                    c.useless.add(w.company_id)
                    if len(c.useless) >= USELESS:
                        raise GaveUp(
                            f"Gave up after the answers about {USELESS} companies in a row were not usable, the last "
                            f"one {w.about}: {why}"
                        )
                else:
                    c.fetched += 1
                    c.useless.clear()
        finally:
            if answers:
                _ARCHIVE[kind](self._archive, answers, self._meta)
            self._tell()


def _judge(kind: str, w: Wanted, answer: Answer) -> str | None:
    if answer.status != 200:
        return f"status {answer.status}"
    try:
        parse(kind, w.about, w.url, answer.body)
    except BadAnswer as e:
        return e.reason
    except Exception as e:  # the load rejects it for the same
        return f"unreadable: {type(e).__name__}"
    return None
