"""The ``companies`` source of an ingest: what to ask the SEC, in which order, and when to stop.

First the list of tickers, then for the companies of the assets asked for (as ``bars`` takes them) the submissions,
their older pages and the headers of the annual reports, each only when it is missing or old. What is missing is read
from the catalog, so the next ingest goes on where one was cut short or had enough for one night.

An answer that came is archived, and the load notes what is wrong with it. One that did not come at all leaves nothing
to load: it is noted in ``sec_misses``, a refusal too. What failed before has its turn in ``_TURNS``, after the rest, so
that a few addresses that never answer cannot keep the others from being asked.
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
# Whether an address was asked for before, and how that ended.
_FRESH, _AGAIN, _MISSED, _UNUSABLE, _REFUSED = range(5)
# Submissions lead to all else of a company, so a few that got no answer once have another try before the reports. An
# address that the source refused comes after everything: if it is refused again, the source stops there.
_TURNS = [
    (sec.SUBMISSIONS, _FRESH),
    (sec.SUBMISSIONS, _AGAIN),
    *((kind, state) for state in (_FRESH, _MISSED, _UNUSABLE, _FRESH, _REFUSED, _FRESH) for kind in _ARCHIVE),
]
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
        self._good: dict[str, Wanted] = {}  # the last one of each kind with a usable answer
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
        for kind, state in _TURNS:
            self._fetch(kind, state)
        self._tell(finished=True)

    def _enough(self) -> bool:
        return self._ends is not None and (self._fetcher.sent >= self._may_send or self._clock() >= self._ends)

    def _missing(self) -> list[tuple[Wanted, int, int, date | None]]:
        """``(what, its state, nights without an answer, the last of them)`` of all that is missing and was not asked
        for yet in this run."""
        return [m for kind in _ARCHIVE for m in self._missing_of(kind) if m[0].url not in self._asked]

    def _missing_of(self, kind: str) -> list[tuple[Wanted, int, int, date | None]]:
        today = self._today()
        cur = self._catalog.cursor()
        todo = wanted(cur, kind, companies_of(cur, self._assets, today), today)
        if self._nightly:
            named = set(todo)
            todo += [w for w in wanted(cur, kind, None, today) if w not in named]
        misses = {
            url: rest for url, *rest in cur.execute("SELECT url, tried_on, tries, refused FROM sec_misses").fetchall()
        }
        found = []
        for w in todo:
            on, tries, refused = misses.get(w.url, (None, 0, False))
            if on is None:
                state = _UNUSABLE if w.failed else _FRESH
            elif refused:
                state = _REFUSED
            else:
                state = _AGAIN if kind == sec.SUBMISSIONS and tries == 1 else _MISSED
            found.append((w, state, tries, on))
        return found

    def _todo(self, kind: str, state: int) -> list[Wanted]:
        """What is to be asked for in this turn."""
        today = self._today()
        # One that had its second try in this run is in ``_asked``; those beyond the few wait for the later turn.
        states = (_AGAIN, _MISSED) if state == _MISSED else (state,)
        found = [m for m in self._missing_of(kind) if m[1] in states and m[0].url not in self._asked]
        due = [m for m in found if m[2] < MISSES or m[3] + timedelta(AGAIN_DAYS) <= today]
        if state in (_AGAIN, _MISSED, _REFUSED):
            due.sort(key=lambda m: (m[3], m[2]))
        return [w for w, *_ in due][: UNREACHABLE if state == _AGAIN else None]

    def _today(self) -> date:
        return self._clock().astimezone(UTC).date()

    def _tell(self, finished: bool = False) -> None:
        c, parts = self.counts, []
        if c.failed:
            parts.append(f"{c.failed} of {c.requested} answers failed, the first: {c.first_failure}.")
        if finished:
            if left := sum(tries == 0 for _, _, tries, _ in self._missing()):
                parts.append(f"{left} more answers are wanted; the next ingests ask for them.")
            if waiting := sum(tries > 0 for kind in _ARCHIVE for _, _, tries, _ in self._missing_of(kind)):
                parts.append(f"Addresses that did not answer or refused, to be asked again later: {waiting}.")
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

    def _fetch(self, kind: str, state: int) -> None:
        since_load = 0
        problem: Exception | None = None
        todo = self._todo(kind, state)
        while todo and not problem and not self._enough():
            if self._between_packs():
                todo = self._todo(kind, state)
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
                    answer = self._get(w)
                except FetchFailed as e:
                    c.fail(w.about, str(e))
                    self._note_miss(w, str(e))
                    c.unreachable += 1
                    if c.unreachable >= UNREACHABLE and not self._excuse(kind):
                        raise GaveUp(f"Gave up after {c.unreachable} answers in a row that did not come: {e}") from e
                    continue
                except SourceRefused as e:
                    c.fail(w.about, str(e))
                    # It can be about this address alone. We stop all the same, and ask for it last from now on.
                    self._note_miss(w, str(e), refused=True)
                    raise
                c.unreachable = c.excused = 0
                self._forget_miss(w)
                # Kept whatever it is: the load finds the same, notes it, and nobody asks again for a while.
                answers.append((w.about, w.company_id, answer))
                if why := _judge(kind, w, answer):
                    c.fail(w.about, why)
                    c.useless.add(w.company_id)
                    if len(c.useless) >= USELESS and not (w.failed and self._excuse(kind)):
                        raise GaveUp(
                            f"Gave up after the answers about {USELESS} companies in a row were not usable, the last "
                            f"one {w.about}: {why}"
                        )
                else:
                    c.fetched += 1
                    c.useless.clear()
                    self._good[kind] = w
        finally:
            if answers:
                _ARCHIVE[kind](self._archive, answers, self._meta)
            self._tell()

    def _get(self, w: Wanted) -> Answer:
        return self._fetcher.get(w.url, first_bytes=sec.HEADER_BYTES if w.kind == sec.HEADERS else None)

    def _excuse(self, kind: str) -> bool:
        """After answers in a row that did not come, or were not usable and had not been before: whether the source
        still gives one that it gave before, so that it was about those. One request, whose answer is not kept. Not
        for ever when none comes: it can fail for all but a few."""
        c = self.counts
        if self._enough():
            return True  # the night ends here anyway
        if c.excused >= EXCUSED:
            return False
        good = self._good.get(kind)
        try:
            if good:
                if _judge(kind, good, self._get(good)):
                    return False
            elif self._fetcher.get(sec.TICKERS_URL, first_bytes=1024).status != 200:
                return False
        except FetchFailed:
            return False
        c.excused, c.unreachable = c.excused + 1, 0
        c.useless.clear()
        return True

    def _note_miss(self, w: Wanted, why: str, refused: bool = False) -> None:
        with self._catalog.lock:
            self._catalog.cursor().execute(
                "INSERT INTO sec_misses (url, about, tries, tried_on, refused, error) VALUES (?, ?, 1, ?, ?, ?) "
                "ON CONFLICT (url) DO UPDATE SET tries = tries + 1, tried_on = excluded.tried_on, "
                "refused = excluded.refused, error = excluded.error",
                [w.url, w.about, self._today(), refused, why],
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
