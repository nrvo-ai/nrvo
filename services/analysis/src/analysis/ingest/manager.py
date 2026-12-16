"""Ingests: which source is downloaded when, on one background thread, and what became of it.

Each source goes to the archive first and is then loaded by ``Loader.load_pending``, so the stores only ever hold what
the archive has. What an ingest has done is read back from there too: every archived item names its ingest
(``meta["ingest"]``), so after a crash at any point the ingest goes on without asking a source twice.

One ingest executes at a time and its sources are isolated: one that fails says so in its own status and the next
one goes on. A backfill (an ingest that names symbols, or all) can take hours, so between two packs it lets every
other waiting ingest go first.
"""

import logging
import secrets
import threading
import zlib
from collections.abc import Callable, Iterable
from dataclasses import dataclass, field
from datetime import UTC, date, datetime, time, timedelta

import duckdb
import httpx

from ..config import Settings
from ..contract import Ingest, IngestRequest
from ..store.archive import Archive, Item
from ..store.catalog import Catalog
from ..store.decisions import joins_sql
from ..store.market import ATTACHED, MarketStore, doubted_actions_sql
from . import BadAnswer, gscpi, nasdaq, sec, yahoo
from .companies_job import CompaniesJob, Counts, GaveUp
from .fetch import Answer, Fetcher, FetchFailed, NotConfigured, SourceRefused, Stopped
from .load import Loaded, Loader, adoptions, handovers
from .proposals import closes

log = logging.getLogger("analysis.ingest")

SOURCES = ("listings", "drivers", "bars", "companies")  # in the order they run: the last two need the listings
CLOSE = time(21)  # UTC: the US close in winter, an hour after it in summer
PUBLISH_EVERY = 1000  # symbols archived before they are loaded: each load copies the whole market store
UNREACHABLE = 3  # symbols in a row that could not be fetched (each tried several times) before the source is given up
NO_CHART = 5  # answers in a row that are no chart, nor about the symbol, before the source is asked for a known one
EXCUSED = 10  # times in a row that the known one came, so that the failures were those symbols', before we stop anyway
USABLE = 0.1  # a source of which less than this share could be used has failed
FINISH_S = (1.0, 5.0, 30.0)  # waits before the end of an ingest is written again
NAMED = 5  # failed symbols named in a message

_ALPHABET = "abcdefghijklmnopqrstuvwxyz234567"
# The shortest window that overlaps the stored bars by a week or more, by the age in days of the last one. Fewer
# common days would not tell a correction from a split.
_WINDOWS: tuple[tuple[int, yahoo.Window], ...] = ((20, "1mo"), (75, "3mo"), (340, "1y"))
# Each asset gets a window of a year once in so many days, each on another night: it shows the splits and dividends of
# that year that the source has changed or taken back since.
WIDE_DAYS = 28


class _SourceFailed(Exception):
    """The source did not refuse, but what it gave is of no use."""


@dataclass(frozen=True)
class _Job:
    id: str
    key: str
    request: IngestRequest
    backfill: bool
    n: int


@dataclass
class _Progress:
    """The counts of one source in ``ingest_sources``."""

    requested: int = 0
    fetched: int = 0
    failed: int = 0
    rows: int = 0
    message: str | None = None


@dataclass
class _Bars:
    """What a ``bars`` source has done so far, by entity id."""

    targets: dict[str, str]  # entity id: symbol
    unresolved: dict[str, str]  # symbol: why there is nothing to fetch for it
    outcomes: dict[str, str | None] = field(default_factory=dict)  # why it failed; None: we have its bars
    unloaded: list[Item] = field(default_factory=list)
    rows: int = 0
    unreachable: int = 0
    no_chart: int = 0  # in a row
    excused: int = 0  # in a row
    good: str | None = None  # the last symbol (the source's) that gave a chart
    bad: int = 0  # symbols without an answer, or with one that is no chart

    def useless(self) -> str | None:
        """Why the source has failed as a whole, when (almost) nothing it gave could be used. Symbols it does not know
        count only when there are many: then it has moved, not they."""
        good = sum(why is None for why in self.outcomes.values())
        asked = len(self.outcomes)
        if good >= USABLE * (good + self.bad) and (asked < yahoo.PACK or good >= USABLE * asked):
            return None
        return f"Only {good} of {asked} symbols gave bars. {self.progress().message}"

    def progress(self) -> _Progress:
        failed = self.unresolved | {self.targets[id]: why for id, why in self.outcomes.items() if why is not None}
        return _Progress(
            requested=len(self.targets) + len(self.unresolved),
            fetched=sum(why is None for why in self.outcomes.values()),
            failed=len(failed),
            rows=self.rows,
            message=_name_failed(failed),
        )


def _name_failed(failed: dict[str, str]) -> str | None:
    if not failed:
        return None
    first = ", ".join(f"{symbol} ({why})" for symbol, why in list(failed.items())[:NAMED])
    more = f" and {len(failed) - NAMED} more" if len(failed) > NAMED else ""
    return f"{len(failed)} symbol{'s' * (len(failed) > 1)} failed: {first}{more}."


def _iso(t: datetime) -> str:
    return t.astimezone(UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _naive(t: datetime) -> datetime:
    return t.astimezone(UTC).replace(tzinfo=None)


def _now() -> datetime:
    return datetime.now(UTC)


def _last_close(now: datetime) -> datetime:
    """The latest weekday close at or before ``now``. Bars fetched since then have every finished session (a holiday
    only means one request too many), so they are not fetched again; a download during a session lacks its bar."""
    close = datetime.combine(now.astimezone(UTC).date(), CLOSE, UTC)
    while close > now or close.weekday() >= 5:
        close -= timedelta(days=1)
    return close


def _window(today: date, last_bar: date | None) -> yahoo.Window:
    if last_bar is not None:
        for days, window in _WINDOWS:
            if (today - last_bar).days <= days:
                return window
    return "full"


def _is_wide_due(id: str, today: date, last: datetime | None) -> bool:
    phase = zlib.crc32(id.encode()) % WIDE_DAYS
    return last is None or (today.toordinal() + phase) // WIDE_DAYS > (last.toordinal() + phase) // WIDE_DAYS


class IngestManager:
    """``on_finished`` is called with the key of each ingest once its final status is written, and ``on_loaded`` once
    when the load at start has ended, also when it failed.

    ``clock`` returns an aware UTC time and ``sleep`` takes seconds; a real wait ends at once when the service stops.
    """

    def __init__(
        self,
        settings: Settings,
        catalog: Catalog,
        transport: httpx.BaseTransport,
        on_finished: Callable[[str], None] = lambda key: None,
        on_loaded: Callable[[], None] = lambda: None,
        clock: Callable[[], datetime] | None = None,
        sleep: Callable[[float], None] | None = None,
    ):
        self._catalog = catalog
        self._archive = Archive(settings.data_dir)
        self._archive.clean()
        self._market = MarketStore(settings.data_dir)
        self._loader = Loader(self._archive, catalog, self._market)
        self._on_finished = on_finished
        self._on_loaded = on_loaded
        self._clock = clock or _now
        self._stopping = threading.Event()
        self._wait = sleep or self._stopping.wait
        self._fetcher = Fetcher(
            transport,
            settings.ingest_interval_s,
            self._clock,
            self._sleep,
            sec_contact=settings.sec_contact,
            fred_api_key=settings.fred_api_key,
        )
        self._run_source = {
            "listings": self._listings,
            "drivers": self._drivers,
            "bars": self._bars,
            "companies": self._companies,
        }
        # What this process loaded, by archive item. An ingest that a restart cut short finds its packs here too,
        # loaded at start.
        self._loaded: dict[int, Loaded] = {}
        self._changed = threading.Condition()
        self._waiting = self._unfinished()
        self._busy = True  # until the thread has loaded what the archive holds
        self._thread = threading.Thread(target=self._work, name="analysis-ingest", daemon=True)
        self._thread.start()

    # -- public ------------------------------------------------------------------------------

    def start(self, req: IngestRequest) -> Ingest:
        """Accept the ingest as ``queued``; a key that is already known returns that ingest and starts nothing."""
        backfill = req.symbols is not None or req.all_symbols
        with self._catalog.lock:
            cur = self._catalog.cursor()
            known = cur.execute("SELECT ingest_id FROM ingests WHERE key = ?", [req.key]).fetchone()
            if not known:
                id = "i_" + "".join(secrets.choice(_ALPHABET) for _ in range(16))
                sources = [s for s in SOURCES if req.sources is None or s in req.sources]
                cur.begin()
                try:
                    n = cur.execute(
                        "INSERT INTO ingests (ingest_id, key, request, backfill, status, requested_at) "
                        "VALUES (?, ?, ?, ?, 'queued', ?) RETURNING n",
                        [id, req.key, req.model_dump_json(by_alias=True), backfill, _iso(self._clock())],
                    ).fetchone()[0]
                    cur.execute(
                        "INSERT INTO ingest_sources (ingest_id, source, status) SELECT ?, unnest(?::VARCHAR[]), "
                        "'pending'",
                        [id, sources],
                    )
                    cur.commit()
                except BaseException:
                    cur.rollback()
                    raise
        if known:
            return self.get(known[0])
        with self._changed:
            self._waiting.append(_Job(id, req.key, req, backfill, n))
            self._changed.notify_all()
        return self.get(id)

    def get(self, ingest_id: str) -> Ingest | None:
        cur = self._catalog.cursor()
        row = cur.execute(
            "SELECT ingest_id, key, status, requested_at, started_at, finished_at FROM ingests WHERE ingest_id = ?",
            [ingest_id],
        ).fetchone()
        if row is None:
            return None
        columns = ("source", "status", "started_at", "finished_at", "message", "requested", "fetched", "failed", "rows")
        sources = cur.execute(
            f"SELECT {', '.join(columns)} FROM ingest_sources WHERE ingest_id = ?", [ingest_id]
        ).fetchall()
        sources.sort(key=lambda s: SOURCES.index(s[0]))
        names = ("ingest_id", "key", "status", "requested_at", "started_at", "finished_at")
        return Ingest.model_validate(
            {**dict(zip(names, row, strict=True)), "sources": [dict(zip(columns, s, strict=True)) for s in sources]}
        )

    def wait_idle(self, timeout: float) -> bool:
        """Block until nothing executes or waits (the load at start included); False on timeout."""
        with self._changed:
            return self._changed.wait_for(lambda: not self._busy and not self._waiting, timeout)

    def close(self) -> None:
        """Stop at the next request or wait. An ingest cut short goes on at the next start."""
        self._stopping.set()
        with self._changed:
            self._changed.notify_all()
        self._thread.join()
        self._fetcher.close()

    # -- the queue ---------------------------------------------------------------------------

    def _unfinished(self) -> list[_Job]:
        rows = (
            self._catalog.cursor()
            .execute("SELECT ingest_id, key, request, backfill, n FROM ingests WHERE finished_at IS NULL")
            .fetchall()
        )
        return [_Job(id, key, IngestRequest.model_validate_json(req), *rest) for id, key, req, *rest in rows]

    def _take(self) -> _Job | None:
        """The next ingest that waits: the oldest, and a backfill only when nothing else does."""
        with self._changed:
            if not self._waiting:
                return None
            job = min(self._waiting, key=lambda j: (j.backfill, j.n))
            self._waiting.remove(job)
            return job

    def _work(self) -> None:
        try:
            try:
                self._load()
            except Exception:  # the ingests try again, and then it shows in their status
                log.exception("loading the archive at start failed")
            self._on_loaded()
            while True:
                with self._changed:
                    self._busy = False
                    self._changed.notify_all()
                    self._changed.wait_for(lambda: self._waiting or self._stopping.is_set())
                    self._check_stop()
                    self._busy = True
                    job = self._take()
                self._execute(job)
        except Stopped:
            log.info("ingest thread stopped")
        finally:
            with self._changed:
                self._busy = False
                self._changed.notify_all()

    def _check_stop(self) -> None:
        if self._stopping.is_set():
            raise Stopped

    def _sleep(self, seconds: float) -> None:
        self._check_stop()
        self._wait(seconds)
        self._check_stop()

    # -- one ingest --------------------------------------------------------------------------

    def _execute(self, job: _Job) -> None:
        """Every source that has not finished yet. Raises only ``Stopped``: the thread must outlive any ingest."""
        try:
            now = _iso(self._clock())
            self._write(
                "UPDATE ingests SET status = 'running', started_at = coalesce(started_at, ?) WHERE ingest_id = ?",
                [now, job.id],
            )
            for source in self.get(job.id).sources:
                if source.status in ("pending", "running"):
                    self._execute_source(job, source.source, resumed=source.status == "running")
            # A source without its setting says so itself; it spoils no night. None asked at all is a failure.
            failed = [s.status == "failed" for s in self.get(job.id).sources if s.status != "unconfigured"]
            self._finish(job, "failed" if all(failed) else "partial" if any(failed) else "done")
        except Stopped:
            raise
        except Exception:
            log.exception("ingest %s failed", job.id)
            self._finish(job, "failed")

    def _finish(self, job: _Job, status: str) -> None:
        """Write the final status and let the runs go that wait for it: also when it cannot be written. Then the
        ingest is taken up again at the next start, and the runs take the market data as it is."""
        for wait in (*FINISH_S, None):
            try:
                self._write(
                    "UPDATE ingests SET status = ?, finished_at = ? WHERE ingest_id = ?",
                    [status, _iso(self._clock()), job.id],
                )
                break
            except Exception:
                log.exception("writing the end of ingest %s failed", job.id)
            if wait is not None:
                self._sleep(wait)
        try:
            self._on_finished(job.key)
        except Exception:
            log.exception("telling the runs that ingest %s has finished failed", job.id)

    def _execute_source(self, job: _Job, source: str, resumed: bool) -> None:
        self._check_stop()
        self._write(
            "UPDATE ingest_sources SET status = 'running', started_at = coalesce(started_at, ?) "
            "WHERE ingest_id = ? AND source = ?",
            [_iso(self._clock()), job.id, source],
        )
        status, reason = "done", None
        try:
            self._run_source[source](job, resumed)
        except Stopped:
            raise
        except NotConfigured as e:
            status, reason = "unconfigured", str(e)
        except (SourceRefused, FetchFailed, GaveUp, _SourceFailed) as e:
            status, reason = "failed", str(e)
        except Exception as e:
            log.exception("ingest %s: %s failed", job.id, source)
            status, reason = "failed", f"internal error: {type(e).__name__}: {e}"
        if reason:
            log.warning("ingest %s: %s %s: %s", job.id, source, status, reason)
        self._write(
            "UPDATE ingest_sources SET status = ?, finished_at = ?, message = coalesce(?, message) "
            "WHERE ingest_id = ? AND source = ?",
            [status, _iso(self._clock()), reason, job.id, source],
        )

    def _write(self, sql: str, params: list) -> None:
        with self._catalog.lock:
            self._catalog.cursor().execute(sql, params)

    def _report(self, job: _Job, source: str, p: _Progress) -> None:
        self._write(
            "UPDATE ingest_sources SET requested = ?, fetched = ?, failed = ?, rows = ?, message = ? "
            "WHERE ingest_id = ? AND source = ?",
            [p.requested, p.fetched, p.failed, p.rows, p.message, job.id, source],
        )

    # -- archive and stores ------------------------------------------------------------------

    def _load(self) -> None:
        self._loaded.update({r.seq: r for r in self._loader.load_pending()})

    def _archived(self, job: _Job, source: str) -> list[Item]:
        """What this ingest already had from a source (by its archive name) before a restart."""
        return [i for i in self._archive.items() if i.source == source and i.meta.get("ingest") == job.id]

    def _ledger(self, seqs: Iterable[int]) -> list[tuple[str, str | None, int]]:
        """``(status, error, rows)`` of the items in each store."""
        sql = "SELECT status, error, rows FROM {} WHERE seq IN (SELECT unnest(?::BIGINT[]))"
        params = [list(seqs)]
        return self._catalog.cursor().execute(sql.format("catalog_loads"), params).fetchall() + self._market_rows(
            sql.format("loads"), params
        )

    def _market_rows(self, sql: str, params: list) -> list[tuple]:
        """Read the current generation; nothing when there is none."""
        current = self._market.current()
        if current is None:
            return []
        with duckdb.connect(":memory:") as con:
            quoted = str(current.path).replace("'", "''")
            con.execute(f"ATTACH '{quoted}' AS {ATTACHED} (READ_ONLY)")
            con.execute(f"USE {ATTACHED}")
            return con.execute(sql, params).fetchall()

    # -- listings and drivers: whole files ---------------------------------------------------

    def _get_file(self, url: str) -> Answer:
        answer = self._fetcher.get(url)
        if answer.status != 200:
            raise FetchFailed(f"{url}: status {answer.status}")
        return answer

    def _load_file(self, job: _Job, source: str, p: _Progress, item: Item) -> None:
        self._load()
        ledger = self._ledger([item.seq])
        p.rows = sum(rows for _, _, rows in ledger)
        p.message = next((error for _, error, _ in ledger if error), None)
        self._report(job, source, p)
        if any(status == "failed" for status, _, _ in ledger):
            raise _SourceFailed(p.message)

    def _listings(self, job: _Job, resumed: bool) -> None:
        self._load()  # adoptions are decided on what the catalog holds
        urls = (nasdaq.NASDAQ_LISTED_URL, nasdaq.OTHER_LISTED_URL)
        p = _Progress(requested=len(urls))
        before = [i for i in self._archived(job, nasdaq.SOURCE) if len(i.meta["members"]) == len(urls)]
        if resumed and before:
            p.fetched = len(urls)
            self._load_file(job, "listings", p, before[-1])
            return
        answers: list[Answer | None] = [None, None]
        problem: Exception | None = None
        for i, url in enumerate(urls):
            try:
                answers[i] = self._get_file(url)
            except FetchFailed as e:
                problem = e
            except SourceRefused as e:
                problem = e
                break
        p.fetched = sum(a is not None for a in answers)
        p.failed = p.requested - p.fetched
        self._report(job, "listings", p)
        if p.fetched:
            adopt = {}
            if not problem:
                try:
                    adopt = adoptions(self._catalog, nasdaq.parse_listings(*(a.body for a in answers)))
                except BadAnswer:
                    pass  # the load finds the same and says why
            item = nasdaq.archive_listings(self._archive, *answers, adopt, {"ingest": job.id})
            if problem:
                self._load()  # one file without the other: only the ledgers take note
            else:
                self._load_file(job, "listings", p, item)
        if problem:
            raise problem

    def _drivers(self, job: _Job, resumed: bool) -> None:
        p = _Progress(requested=1)
        before = self._archived(job, gscpi.SOURCE) if resumed else []
        if before:
            item = before[-1]
        else:
            try:
                answer = self._get_file(gscpi.GSCPI_URL)
            except (FetchFailed, SourceRefused):
                p.failed = 1
                self._report(job, "drivers", p)
                raise
            item = gscpi.archive_gscpi(self._archive, answer, {"ingest": job.id})
        p.fetched = 1
        self._load_file(job, "drivers", p, item)

    # -- companies: the SEC ------------------------------------------------------------------

    def _companies(self, job: _Job, resumed: bool) -> None:
        """For the assets that ``bars`` would cover, whatever became of their prices."""
        self._fetcher.check(sec.TICKERS_URL)
        self._load()
        if self._listed_on() is None:
            raise _SourceFailed("No listings have been loaded, and companies are looked up for listed assets.")
        b = self._targets(job.request)
        unknown = f" Not looked up: {_name_failed(b.unresolved)}" if b.unresolved else ""

        def report(c: Counts, message: str | None) -> None:
            rows = sum(rows for _, _, rows in self._ledger(i.seq for i in self._archived(job, sec.SOURCE)))
            text = ((message or "") + unknown).strip() or None
            self._report(job, "companies", _Progress(c.requested, c.fetched, c.failed, rows, text))

        def between_packs() -> bool:
            self._check_stop()
            with self._changed:
                if not job.backfill or not self._waiting:
                    return False
            self._load()  # what we have, they need not ask for again
            self._let_others_go()
            return True

        def around_changes() -> dict:
            return closes(self._catalog, self._market, self._clock().astimezone(UTC).date())

        CompaniesJob(
            self._archive,
            self._catalog,
            self._fetcher,
            self._clock,
            job.id,
            self._load,
            between_packs,
            around_changes,
            report,
        ).run(list(b.targets), self._archived(job, sec.SOURCE), nightly=not job.backfill)

    # -- bars: one answer per symbol ---------------------------------------------------------

    def _listed_on(self) -> date | None:
        """The day of the newest listings files loaded: until then we know whose each symbol is."""
        return self._catalog.cursor().execute("SELECT max(last_day) FROM listing_state").fetchone()[0]

    def _check_listings(self, job: _Job) -> None:
        """Without the files of the last session its bars could only go to whoever had the symbol before. They are not
        lost: the next window reaches back further. Files this ingest has just had are the newest there are."""
        listed, session = self._listed_on(), _last_close(self._clock()).date()
        own = any(s.source == "listings" and s.status == "done" for s in self.get(job.id).sources)
        if listed is None:
            raise _SourceFailed("No listings have been loaded, and they say whose a symbol's bars are.")
        if listed < session and not own:
            raise _SourceFailed(
                f"The newest listings are of {listed}, which do not say whose the bars of {session} are: they wait."
            )

    def _bars(self, job: _Job, resumed: bool) -> None:
        self._load()
        self._check_listings(job)
        b = self._targets(job.request)
        if resumed:
            self._take_up(job, b)
        self._report(job, "bars", b.progress())
        # Those that failed last time come last: if they end the source again, the others have had their turn.
        before = {
            id
            for (id,) in self._catalog.cursor()
            .execute("SELECT entity_id FROM fetch_state WHERE last_status = 'failed'")
            .fetchall()
        }
        todo = sorted((id for id in b.targets if id not in b.outcomes), key=lambda id: id in before)
        problem: Exception | None = None
        while todo and not problem:
            if job.backfill:
                self._step_aside(job, b)
            pack, todo = todo[: yahoo.PACK], todo[yahoo.PACK :]
            try:
                self._fetch_pack(job, b, pack)
            except (SourceRefused, _SourceFailed) as e:
                problem = e
            if sum(len(i.meta["members"]) for i in b.unloaded) >= PUBLISH_EVERY:
                self._settle(job, b)
            if len(b.outcomes) >= PUBLISH_EVERY and b.useless():
                break
        self._settle(job, b)
        if problem:
            raise problem
        if why := b.useless():
            raise _SourceFailed(why)

    def _targets(self, req: IngestRequest) -> _Bars:
        rows = (
            self._catalog.cursor()
            # An empty symbol: another asset has taken it over.
            .execute("SELECT symbol, entity_id, gone FROM listing_state WHERE symbol <> '' ORDER BY symbol")
            .fetchall()
        )
        listed = {symbol: id for symbol, id, gone in rows if not gone}
        if req.symbols is not None:
            # The source may give a delisted symbol's successor, so only a listed one is asked for.
            gone = {symbol for symbol, _, gone in rows if gone}
            wanted = list(dict.fromkeys(req.symbols))
            targets = {listed[s]: s for s in wanted if s in listed}
            why = {s: "no longer listed" if s in gone else "unknown symbol" for s in wanted if s not in listed}
            return _Bars(targets, why)
        if req.all_symbols:
            return _Bars({id: s for s, id in listed.items()}, {})
        tracked = {id for (id,) in self._market_rows("SELECT DISTINCT entity_id FROM bars", [])}
        asked = dict(
            self._catalog.cursor().execute("SELECT entity_id, last_ok_at IS NOT NULL FROM fetch_state").fetchall()
        )
        passed = handovers(self._catalog, [*listed.values(), *asked], self._clock().date())
        # Without bars yet: a new listing, or one that waits for its first because another asset had its symbol.
        tracked |= {id for id, answered in asked.items() if answered or id in passed}
        # A tracked asset goes on under its live id, also while that one waits for its first bars.
        live = self._catalog.live_ids(self._clock().date())
        tracked |= {live.get(id, id) for id in tracked}
        # The tracked company itself under a new name, for all the files say.
        tracked |= {id for id, h in passed.items() if not tracked.isdisjoint(h["from"])}
        # What may continue a tracked asset, as long as nobody has decided: a proposal needs its closes, and if it is
        # the one, its prices go on. Once it has an answer it stays tracked like any other, whatever is decided.
        today = self._clock().astimezone(UTC).date()
        pairs = self._catalog.cursor().execute(joins_sql(today, "old_id, new_id, status")).fetchall()
        open_ones = {(old, new) for old, new, status in pairs if status in ("proposed", "unsure")}
        while more := {new for old, new in open_ones if old in tracked} - tracked:
            tracked |= more
        return _Bars({id: s for s, id in listed.items() if id in tracked}, {})

    def _take_up(self, job: _Job, b: _Bars) -> None:
        """What was done before the restart: the archived answers, and the symbols that gave none."""
        items = self._archived(job, yahoo.SOURCE)
        for item in items:
            b.outcomes.update({id: None for m in item.meta["members"] if (id := m["entityId"]) in b.targets})
        # Those loaded since the restart; what became of the others is in fetch_state already.
        self._note_loaded(job, b, [i for i in items if i.seq in self._loaded])
        b.rows = sum(rows for _, _, rows in self._ledger(i.seq for i in items))
        failed = (
            self._catalog.cursor()
            .execute(
                "SELECT entity_id, last_error FROM fetch_state WHERE last_ingest = ? AND last_status = 'failed'",
                [job.id],
            )
            .fetchall()
        )
        b.outcomes.update({id: why for id, why in failed if id in b.targets})

    def _step_aside(self, job: _Job, b: _Bars) -> None:
        """Let the ingests that wait go first. Their turn is nested in ours, so ours goes on when they are done."""
        with self._changed:
            if not self._waiting:
                return
        self._settle(job, b)
        self._let_others_go()

    def _let_others_go(self) -> None:
        while other := self._take():
            self._execute(other)

    def _fetch_pack(self, job: _Job, b: _Bars, pack: list[str]) -> None:
        """Fetch the symbols of a pack that need it and archive what came, also when the source or we stop midway."""
        answers: list[tuple[str, str, Answer]] = []
        failed: list[tuple[str, str, str]] = []
        try:
            for id, symbol, window in self._plan(b, pack):
                self._check_stop()
                source_symbol = yahoo.yahoo_symbol(symbol)
                if source_symbol is None:
                    failed.append((id, symbol, "no known spelling at the source"))
                    continue
                try:
                    answer = self._fetcher.get(yahoo.chart_url(source_symbol, self._clock(), window))
                except FetchFailed as e:
                    failed.append((id, symbol, str(e)))
                    b.unreachable += 1
                    b.bad += 1
                    if b.unreachable >= UNREACHABLE and not self._excuse(b):
                        raise _SourceFailed(f"Gave up after {UNREACHABLE} symbols in a row: {e}") from e
                    continue
                b.unreachable = 0
                kind = yahoo.judge(answer)
                if answer.status in (200, 404):  # an unknown symbol is a 404 with an answer that says so
                    answers.append((symbol, id, answer))
                else:
                    failed.append((id, symbol, yahoo.complaint(answer)))
                if kind == "refused":
                    raise SourceRefused(f"the source answered {yahoo.complaint(answer)}")
                if kind == "chart":
                    b.good, b.excused = source_symbol, 0
                if kind != "other":
                    b.no_chart = 0
                    continue
                b.no_chart += 1
                b.bad += 1
                if b.no_chart >= NO_CHART and not self._excuse(b):
                    raise _SourceFailed(
                        f"Gave up after {NO_CHART} symbols in a row without a chart answer (the last had status "
                        f"{answer.status}): the source may be refusing us, or have moved"
                    )
        finally:
            if answers:
                passed = handovers(self._catalog, [id for _, id, _ in answers], self._clock().date())
                # The load takes no bar after that day.
                meta = {"ingest": job.id, "handovers": passed, "listedOn": self._listed_on().isoformat()}
                b.unloaded.append(yahoo.archive_bars(self._archive, answers, meta))
                b.outcomes.update({id: None for _, id, _ in answers})
            b.outcomes.update({id: why for id, _, why in failed})
            now = self._clock()
            self._note(job, [(id, symbol, why, now, None, None) for id, symbol, why in failed])
            self._report(job, "bars", b.progress())

    def _excuse(self, b: _Bars) -> bool:
        """After failures in a row: whether the source still gives a symbol that it gave before, so that they were about
        those symbols. One request, whose answer is not kept. Not for ever: a source can fail for all but a few."""
        if b.excused >= EXCUSED:
            return False
        symbol = b.good
        if symbol is None:
            row = (
                self._catalog.cursor()
                .execute(
                    "SELECT l.symbol FROM fetch_state f JOIN listing_state l ON l.entity_id = f.entity_id "
                    "WHERE f.last_status = 'ok' AND NOT l.gone AND l.symbol <> '' "
                    "ORDER BY f.last_ok_at DESC, l.symbol LIMIT 1"
                )
                .fetchone()
            )
            symbol = row and yahoo.yahoo_symbol(row[0])
        if not symbol:
            return False
        try:
            answer = self._fetcher.get(yahoo.chart_url(symbol, self._clock(), "1mo"))
        except FetchFailed:
            return False
        if yahoo.judge(answer) != "chart":
            return False
        b.excused, b.unreachable, b.no_chart = b.excused + 1, 0, 0
        return True

    def _plan(self, b: _Bars, pack: list[str]) -> list[tuple[str, str, yahoo.Window]]:
        """``(entity id, symbol, window)`` of the symbols to fetch; the others get their outcome here.

        Looked up for each pack, not once: an ingest that went first may have changed any of it.
        """
        cur = self._catalog.cursor()
        one = "IN (SELECT unnest(?::VARCHAR[]))"
        listed = dict(
            cur.execute(
                f"SELECT entity_id, symbol FROM listing_state WHERE NOT gone AND symbol <> '' AND entity_id {one}",
                [pack],
            ).fetchall()
        )
        since = _naive(_last_close(self._clock()))
        fetched = {
            id: (good is not None and good >= since, wide)
            for id, good, wide in cur.execute(
                f"SELECT entity_id, last_ok_at, last_wide_at FROM fetch_state WHERE entity_id {one}", [pack]
            ).fetchall()
        }
        last = dict(
            self._market_rows(f"SELECT entity_id, max(date) FROM bars WHERE entity_id {one} GROUP BY entity_id", [pack])
        )
        # An action that the last answer over its day did not list: only another one over that day can settle it.
        today, current = self._clock().date(), self._market.current()
        doubted = doubted_actions_sql(current.seq if current else 0, today)
        doubts = dict(
            self._market_rows(
                f"SELECT entity_id, min(ex_date) FROM ({doubted}) WHERE entity_id {one} GROUP BY entity_id", [pack]
            )
        )
        plan = []
        for id in pack:
            fresh, wide = fetched.get(id, (False, None))
            if id not in listed:
                b.outcomes[id] = "no longer listed"
            elif fresh:
                b.outcomes[id] = None
            else:
                window = _window(today, min(last[id], doubts.get(id, last[id])) if id in last else None)
                if window in ("1mo", "3mo") and _is_wide_due(id, today, wide):
                    window = "1y"
                plan.append((id, listed[id], window))
        return plan

    def _settle(self, job: _Job, b: _Bars) -> None:
        """Load the packs archived so far, as one market generation, and note what became of each symbol."""
        if not b.unloaded:
            return
        self._load()
        self._note_loaded(job, b, b.unloaded)
        b.rows += sum(self._loaded[i.seq].rows for i in b.unloaded)
        b.unloaded = []
        self._report(job, "bars", b.progress())

    def _note_loaded(self, job: _Job, b: _Bars, items: list[Item]) -> None:
        notes = []
        for item in items:
            result = self._loaded[item.seq]
            rejected = {r.entity_id: r.reason for r in result.rejected}
            # An answer is as good as one of the day of its listings: what it has after that was not taken.
            until = datetime.combine(date.fromisoformat(item.meta["listedOn"]), time.max, UTC)
            # A pack that failed as a whole names no symbol.
            every = result.error if result.status == "failed" and not rejected else None
            for m in item.meta["members"]:
                id, why = m["entityId"], rejected.get(m["entityId"], every)
                at = datetime.fromisoformat(m["fetchedAt"])
                good = min(at, until) if why is None else None
                notes.append((id, m["symbol"], why, at, good, good if yahoo.is_wide(m["url"]) else None))
                if id in b.targets:
                    b.outcomes[id] = why
        self._note(job, notes)

    def _note(
        self, job: _Job, notes: list[tuple[str, str, str | None, datetime, datetime | None, datetime | None]]
    ) -> None:
        """``fetch_state``: the last attempt at each symbol, ``(entity id, symbol, why it failed, when, until when its
        bars are there, the same when it covered a year)``, the last two None when it failed."""
        if not notes:
            return
        ids, symbols, errors, times, good, wide = (list(column) for column in zip(*notes, strict=True))
        self._write(
            """
            INSERT INTO fetch_state (entity_id, symbol, last_ingest, last_status, last_error, last_attempt_at,
                last_ok_at, last_wide_at)
            SELECT unnest(?::VARCHAR[]), unnest(?::VARCHAR[]), ?, unnest(?::VARCHAR[]), unnest(?::VARCHAR[]),
                unnest(?::TIMESTAMP[]), unnest(?::TIMESTAMP[]), unnest(?::TIMESTAMP[])
            ON CONFLICT (entity_id) DO UPDATE SET symbol = excluded.symbol, last_ingest = excluded.last_ingest,
                last_status = excluded.last_status, last_error = excluded.last_error,
                last_attempt_at = excluded.last_attempt_at, last_ok_at = coalesce(excluded.last_ok_at, last_ok_at),
                last_wide_at = coalesce(excluded.last_wide_at, last_wide_at)
            """,
            [
                ids,
                symbols,
                job.id,
                ["ok" if why is None else "failed" for why in errors],
                errors,
                [_naive(t) for t in times],
                [t and _naive(t) for t in good],
                [t and _naive(t) for t in wide],
            ],
        )
