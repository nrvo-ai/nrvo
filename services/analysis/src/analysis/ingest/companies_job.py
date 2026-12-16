"""The ``companies`` source of an ingest: what to ask the SEC, in which order, and when to stop.

First the list of tickers, then for the companies of the assets asked for (as ``bars`` takes them) the submissions,
their older pages and the headers of the annual reports, each only when it is missing or old. What is missing is read
from the catalog, so the next ingest goes on where one was cut short or had enough for one night.

An answer that came is archived, and the load notes what is wrong with it. One that did not come at all leaves nothing
to load: it is noted in ``sec_misses`` and asked for last from then on, so that a few addresses that never answer cannot
keep the others from their turn.
"""

from collections.abc import Callable, Sequence
from dataclasses import dataclass, field
from datetime import UTC, date, datetime, timedelta

from ..store.archive import Archive, Item
from ..store.catalog import Catalog
from . import BadAnswer, sec
from .companies import AGAIN_DAYS, Wanted, companies_of, parse, wanted
from .fetch import Answer, Fetcher, FetchFailed, SourceRefused

# What a nightly sends at most, repeated requests too, and how long it goes on: runs wait for its end.
NIGHTLY = 900
NIGHTLY_MINUTES = 30
UNREACHABLE = 3  # answers in a row that did not come, before we look whether the source is there at all
EXCUSED = 3  # times in a row that it was, and the next ones did not come either, before it is given up
MISSES = 3  # nights in which an address did not answer before it waits ``AGAIN_DAYS`` for its next turn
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
    excused: int = 0  # in a row
    useless: set[str] = field(default_factory=set)  # companies in a row
    first_failure: str | None = None

    def fail(self, about: str, why: str) -> None:
        self.failed += 1
        self.first_failure = self.first_failure or f"{about} ({why})"


class CompaniesJob:
    """One run of the source for one ingest. ``load`` loads what is archived and ``closes`` gives the prices to archive
    with the list of tickers (``proposals.py``). ``between_packs`` is called before each pack: we are told to stop
    there, or other ingests go first (then it returns True, and what is missing may have changed). ``report`` is called
    after each."""

    def __init__(
        self,
        archive: Archive,
        catalog: Catalog,
        fetcher: Fetcher,
        clock: Callable[[], datetime],
        ingest_id: str,
        load: Callable[[], None],
        between_packs: Callable[[], bool],
        closes: Callable[[], dict],
        report: Callable[[Counts, str | None], None],
    ):
        self._archive = archive
        self._catalog = catalog
        self._fetcher = fetcher
        self._clock = clock
        self._meta = {"ingest": ingest_id}
        self._load = load
        self._between_packs = between_packs
        self._closes = closes
        self._report = report
        self.counts = Counts()
        self._asked: set[str] = set()
        self._good: dict[str, str] = {}  # the last address of each kind that answered
        self._ends: datetime | None = None
        self._may_send = 0

    def run(self, assets: Sequence[str], archived: Sequence[Item], nightly: bool) -> None:
        """``archived``: what this ingest already has from the SEC, from before a restart. ``nightly``: also go on with
        the companies that were read before, within the limit of a night."""
        c = self.counts
        c.requested = c.fetched = sum(len(i.meta.get("members", [None])) for i in archived)
        self._assets, self._nightly = assets, nightly
        self._may_send = self._fetcher.sent + NIGHTLY - c.requested
        self._ends = self._clock() + timedelta(minutes=NIGHTLY_MINUTES) if nightly else None
        self._tickers(next((i for i in archived if i.kind == sec.TICKERS), None))
        # The last time for what the late ones have added.
        for late in (False, True, False):
            for kind in _ARCHIVE:
                self._fetch(kind, late)
        self._tell(sum(len(self._todo(k, late)) for k in _ARCHIVE for late in (False, True)))

    def _enough(self) -> bool:
        return self._ends is not None and (self._fetcher.sent >= self._may_send or self._clock() >= self._ends)

    def _todo(self, kind: str, late: bool) -> list[Wanted]:
        """What is missing and was not asked for yet in this run; ``late``: of that, what did not come before."""
        today = self._clock().astimezone(UTC).date()
        cur = self._catalog.cursor()
        todo = wanted(cur, kind, companies_of(cur, self._assets, today), today)
        if self._nightly:
            named = set(todo)
            todo += [w for w in wanted(cur, kind, None, today) if w not in named]
        misses: dict[str, tuple[date, int]] = {
            url: (on, tries) for url, on, tries in cur.execute("SELECT url, tried_on, tries FROM sec_misses").fetchall()
        }
        todo = [w for w in todo if w.url not in self._asked and (w.url in misses) == late]
        if not late:
            return todo
        due = [w for w in todo if misses[w.url][1] < MISSES or misses[w.url][0] + timedelta(AGAIN_DAYS) <= today]
        return sorted(due, key=lambda w: misses[w.url])

    def _tell(self, left: int | None = None) -> None:
        c, parts = self.counts, []
        if c.failed:
            parts.append(f"{c.failed} of {c.requested} answers failed, the first: {c.first_failure}.")
        if left:
            parts.append(f"{left} more answers are wanted; the next ingests ask for them.")
        self._report(c, " ".join(parts) or None)

    def _tickers(self, item: Item | None) -> None:
        """Have the list and load it. Without a usable one nobody knows whose the new assets are: the source fails."""
        c = self.counts
        if item is None:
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
            item = sec.archive_tickers(self._archive, answer, {**self._meta, "closes": self._closes()})
        self._load()
        row = (
            self._catalog.cursor()
            .execute("SELECT status, error FROM catalog_loads WHERE seq = ?", [item.seq])
            .fetchone()
        )
        if row and row[0] == "failed":
            c.fetched -= 1
            c.fail("the list of tickers", row[1])
            self._tell()
            raise GaveUp(f"The SEC's list of tickers cannot be used: {row[1]}")

    def _fetch(self, kind: str, late: bool) -> None:
        since_load = 0
        problem: Exception | None = None
        todo = self._todo(kind, late)
        while todo and not problem and not self._enough():
            if self._between_packs():
                todo = self._todo(kind, late)
            pack, todo = todo[: sec.PACK], todo[sec.PACK :]
            since_load += len(pack)
            try:
                self._fetch_pack(kind, pack)
            except (GaveUp, SourceRefused) as e:
                problem = e
            if since_load >= LOAD_EVERY:
                self._load()
                since_load = 0
        if since_load:
            self._load()
        if problem:
            raise problem

    def _fetch_pack(self, kind: str, pack: list[Wanted]) -> None:
        """Archive what came, also when the source or we stop midway."""
        c = self.counts
        answers: list[tuple[str, str, Answer]] = []
        try:
            for w in pack:
                if self._enough():
                    break
                c.requested += 1
                self._asked.add(w.url)
                try:
                    answer = self._fetcher.get(w.url, first_bytes=sec.HEADER_BYTES if kind == sec.HEADERS else None)
                except FetchFailed as e:
                    c.fail(w.about, str(e))
                    self._note_miss(w, str(e))
                    c.unreachable += 1
                    if c.unreachable >= UNREACHABLE and not self._excuse(kind):
                        raise GaveUp(f"Gave up after {c.unreachable} answers in a row that did not come: {e}") from e
                    continue
                except SourceRefused as e:
                    c.fail(w.about, str(e))
                    raise
                c.unreachable = c.excused = 0
                self._good[kind] = w.url
                self._forget_miss(w)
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

    def _excuse(self, kind: str) -> bool:
        """After answers in a row that did not come: whether the source still gives one that it gave before, so that it
        was about those. One request, whose answer is not kept. Not for ever: it can fail for all but a few."""
        c = self.counts
        if self._enough():
            return True  # the night ends here anyway
        if c.excused >= EXCUSED:
            return False
        try:
            if self._fetcher.get(self._good.get(kind, sec.TICKERS_URL), first_bytes=1024).status != 200:
                return False
        except FetchFailed:
            return False
        c.excused, c.unreachable = c.excused + 1, 0
        return True

    def _note_miss(self, w: Wanted, why: str) -> None:
        with self._catalog.lock:
            self._catalog.cursor().execute(
                "INSERT INTO sec_misses (url, about, tries, tried_on, error) VALUES (?, ?, 1, ?, ?) ON CONFLICT (url) "
                "DO UPDATE SET tries = tries + 1, tried_on = excluded.tried_on, error = excluded.error",
                [w.url, w.about, self._clock().astimezone(UTC).date(), why],
            )

    def _forget_miss(self, w: Wanted) -> None:
        with self._catalog.lock:
            self._catalog.cursor().execute("DELETE FROM sec_misses WHERE url = ?", [w.url])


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
