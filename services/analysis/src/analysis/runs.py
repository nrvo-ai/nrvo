"""Runs: one at a time on a background thread, each leaving an immutable file and a frozen catalog copy.

Project 1's analysis is empty: a run writes ``run_info`` (and the snapshot) to ``runs/<id>.duckdb``,
copies ``entities``, ``entity_attrs`` and ``aliases`` of the catalog to ``runs/<id>.cat.duckdb`` (reads attach
both READ_ONLY), lists the snapshot's orphans (entity ids the catalog cannot resolve) and finishes ``done``.
The ``runs`` table lives in ``catalog.duckdb``.

Every run belongs to an ``owner`` (a desk). An owner sees only its own runs: the latest done run, the base
of an authored run and retention are all per owner; another owner's run id is treated as unknown.

A run with ``afterIngest`` is kept aside until that ingest has finished, so it holds up no other run. Its request
stays in the ``runs`` table until it executes: unlike the others, it survives a restart.

While the market store is being built again at the start of the service (there is an archive and no store), no run
executes: it would have no market data for good. These runs survive a restart too.
"""

import contextlib
import itertools
import json
import logging
import os
import queue
import secrets
import threading
from datetime import UTC, datetime

import duckdb

from .config import Settings
from .contract import AuthoredSnapshot, Orphan, Run, RunRequest
from .store.archive import Archive
from .store.catalog import Catalog
from .store.market import MarketStore
from .store.tables import (
    REGISTRY,
    RUN_INFO_DDL,
    SNAPSHOT_DDL,
    cat_file,
    create_tables,
    market_seq_of,
    run_file,
    seal_run_file,
)

log = logging.getLogger("analysis.runs")

_ALPHABET = "abcdefghijklmnopqrstuvwxyz234567"
_COLUMNS = (
    "run_id, key, owner, scope, base_run_id, snapshot_seq, snapshot_at, status, started_at, finished_at, error, orphans"
)
_CATALOG_TABLES = ("entities", "entity_attrs", "aliases")
_snap_ids = itertools.count()


class RunError(Exception):
    """A run that fails for a reason of its request; the code becomes ``Run.error``."""


class KeyOwnerMismatch(Exception):
    """``POST /runs`` with a key the service already knows under another owner."""


class UnknownIngest(Exception):
    """``POST /runs`` with an ``afterIngest`` that is no ingest's key."""


def _now() -> str:
    return datetime.now(UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _row_to_run(r: tuple) -> Run:
    return Run.model_validate(
        {
            "runId": r[0], "key": r[1], "owner": r[2], "scope": r[3], "baseRunId": r[4], "snapshotSeq": r[5],
            "snapshotAt": r[6], "status": r[7], "startedAt": r[8], "finishedAt": r[9], "error": r[10],
            "orphans": json.loads(r[11]),
        }
    )  # fmt: skip


def _unlink_run_files(settings: Settings, run_id: str) -> None:
    for path in (run_file(settings.data_dir, run_id), cat_file(settings.data_dir, run_id)):
        path.unlink(missing_ok=True)


class RunManager:
    """``loading``: the archive is being loaded, and ``market_loaded`` will be called when that has ended."""

    def __init__(self, settings: Settings, catalog: Catalog, loading: bool = False):
        self._settings = settings
        self._catalog = catalog
        self._market = MarketStore(settings.data_dir)  # only to ask for the current generation
        self._archive = Archive(settings.data_dir)  # only to ask whether it has anything
        self._loading, self._closing = loading, False
        self._market_changed = threading.Condition()
        self._queue: queue.Queue[tuple[str, RunRequest] | None] = queue.Queue()
        # {ingest key: the runs that wait for it}; like the ingest's status, only touched under the catalog's lock.
        self._waiting: dict[str, list[tuple[str, RunRequest]]] = {}
        self._pending = 0
        self._idle = threading.Condition()
        with catalog.lock:
            self._resume()
        self._thread = threading.Thread(target=self._work, name="analysis-runs", daemon=True)
        self._thread.start()

    # -- public ------------------------------------------------------------------------------

    def start(self, req: RunRequest) -> Run:
        """Insert the run as ``queued`` and enqueue it; the same ``key`` returns the existing run.

        Keys are global (the Worker makes them from unique row ids): a known key under another owner raises
        ``KeyOwnerMismatch``. A run whose ``after_ingest`` has not finished waits aside; a key that is no ingest's
        raises ``UnknownIngest``.
        """
        with self._catalog.lock:
            cur = self._catalog.cursor()
            existing = cur.execute(f"SELECT {_COLUMNS} FROM runs WHERE key = ?", [req.key]).fetchone()
            if existing:
                run = _row_to_run(existing)
                if run.owner != req.owner:
                    raise KeyOwnerMismatch("key: already used by another owner.")
                return run
            wait = req.after_ingest is not None and not self._ingest_finished(cur, req.after_ingest)
            run_id = "r_" + "".join(secrets.choice(_ALPHABET) for _ in range(16))
            cur.execute(
                "INSERT INTO runs (run_id, key, owner, scope, base_run_id, snapshot_seq, snapshot_at, status, "
                "started_at, after_ingest, request) VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?)",
                [run_id, req.key, req.owner, req.scope, req.base_run_id, req.snapshot.seq, req.snapshot.at, _now(),
                 req.after_ingest,
                 req.model_dump_json(by_alias=True) if req.after_ingest is not None or self._rebuilding() else None],
            )  # fmt: skip
            self._enqueue(run_id, req, wait)
        return self.get(run_id)

    def ingest_finished(self, key: str) -> None:
        """Let the runs that wait for the ingest go. Call it once its final status is written.

        ``start`` looks the status up and sets a run aside under one hold of the lock that the status is written
        under, so a run either sees the ingest finished or is already here to be let go.
        """
        with self._catalog.lock:
            for waiting in self._waiting.pop(key, []):
                self._queue.put(waiting)

    def market_loaded(self) -> None:
        """Let the runs go that wait for the market store. When the load has failed they go without market data, as
        they would if there was none: a store that cannot be built must not stop everything else."""
        with self._market_changed:
            self._loading = False
            self._market_changed.notify_all()

    def _rebuilding(self) -> bool:
        return self._loading and self._market.current() is None and self._archive.last_seq() > 0

    def get(self, run_id: str, owner: str | None = None) -> Run | None:
        """The run ``run_id``; with ``owner``, None unless it is that owner's (as if it did not exist)."""
        row = self._catalog.cursor().execute(f"SELECT {_COLUMNS} FROM runs WHERE run_id = ?", [run_id]).fetchone()
        run = _row_to_run(row) if row else None
        return run if run is not None and (owner is None or run.owner == owner) else None

    def latest_done(self, owner: str) -> Run | None:
        """``owner``'s done run (any scope) that finished last."""
        row = (
            self._catalog.cursor()
            .execute(
                f"SELECT {_COLUMNS} FROM runs WHERE status = 'done' AND owner = ? ORDER BY finished_at DESC, n DESC "
                "LIMIT 1",
                [owner],
            )
            .fetchone()
        )
        return _row_to_run(row) if row else None

    def wait_idle(self, timeout: float) -> bool:
        """Block until every started run has finished, those that wait for an ingest too; False on timeout."""
        with self._idle:
            return self._idle.wait_for(lambda: self._pending == 0, timeout)

    def close(self) -> None:
        with self._market_changed:
            self._closing = True
            self._market_changed.notify_all()
        self._queue.put(None)
        self._thread.join()

    def prune(self, keep: int, referenced: set[str]) -> None:
        """Delete finished runs, their files and rows, beyond each owner's latest ``keep`` done full runs.

        The kept set is a fixpoint: every owner's latest ``keep`` done full runs, ``referenced``, the bases of
        every kept, queued or running run, every run named in ``referencedRunIds`` of a kept run's snapshot,
        and every done authored run whose base is kept. Nothing else that is done is deleted. A failed
        run stays while it is newer than its owner's oldest kept full run (its caller may not have read it yet).
        """
        with self._catalog.lock:
            cur = self._catalog.cursor()
            rows = cur.execute(
                "SELECT run_id, scope, base_run_id, status, n, owner FROM runs ORDER BY n DESC"
            ).fetchall()
            done = {r[0] for r in rows if r[3] == "done"}
            base_of = {r[0]: r[2] for r in rows}
            fulls: list[tuple] = []
            per_owner: dict[str, int] = {}
            for r in rows:
                if r[1] == "full" and r[3] == "done" and per_owner.get(r[5], 0) < keep:
                    per_owner[r[5]] = per_owner.get(r[5], 0) + 1
                    fulls.append(r)
            kept = {r[0] for r in fulls} | referenced
            kept |= {r[2] for r in rows if r[3] in ("queued", "running") and r[2]}
            oldest_kept_n: dict[str, int] = {}
            for r in fulls:
                oldest_kept_n[r[5]] = min(r[4], oldest_kept_n.get(r[5], r[4]))
            seen: set[str] = set()  # kept runs whose base and snapshot references are already added
            while True:
                kept |= {r[0] for r in rows if r[1] == "authored" and r[3] == "done" and r[2] in kept}
                todo = (kept & done) - seen
                new_kept = {base_of[rid] for rid in kept if base_of.get(rid)}
                for rid in todo:
                    new_kept.update(self._referenced_by(rid))
                seen |= todo
                if new_kept <= kept and not todo:
                    break
                kept |= new_kept
            doomed = [
                r[0]
                for r in rows
                if r[0] not in kept
                and (r[3] == "done" or (r[3] == "failed" and r[5] in oldest_kept_n and r[4] < oldest_kept_n[r[5]]))
            ]
            for rid in doomed:
                cur.execute("DELETE FROM runs WHERE run_id = ?", [rid])
                _unlink_run_files(self._settings, rid)

    def _referenced_by(self, run_id: str) -> list[str]:
        """``referencedRunIds`` of a done run's snapshot, read from its run file."""
        con = duckdb.connect(str(run_file(self._settings.data_dir, run_id)), read_only=True)
        try:
            return json.loads(con.execute("SELECT snapshot FROM snapshot").fetchone()[0])["referencedRunIds"]
        finally:
            con.close()

    # -- waiting for ingests -----------------------------------------------------------------

    @staticmethod
    def _ingest_finished(cur: duckdb.DuckDBPyConnection, key: str) -> bool:
        row = cur.execute("SELECT finished_at IS NOT NULL FROM ingests WHERE key = ?", [key]).fetchone()
        if row is None:
            raise UnknownIngest(key)
        return row[0]

    def _enqueue(self, run_id: str, req: RunRequest, wait: bool) -> None:
        with self._idle:
            self._pending += 1
        if wait:
            self._waiting.setdefault(req.after_ingest, []).append((run_id, req))
        else:
            self._queue.put((run_id, req))

    def _resume(self) -> None:
        """What a restart left: a run that had not begun goes on when its request was kept, any other is failed."""
        cur = self._catalog.cursor()
        rows = cur.execute(
            "SELECT run_id, request FROM runs WHERE status = 'queued' AND request IS NOT NULL ORDER BY n"
        ).fetchall()
        kept = []
        for run_id, request in rows:
            try:
                req = RunRequest.model_validate_json(request)
                wait = req.after_ingest is not None and not self._ingest_finished(cur, req.after_ingest)
                kept.append((run_id, req, wait))
            except (ValueError, UnknownIngest):  # written by other code than this: never a reason not to start
                log.exception("run %s cannot be resumed", run_id)
        cur.execute(
            "UPDATE runs SET status = 'failed', error = 'interrupted', finished_at = ?, request = NULL "
            "WHERE status IN ('queued', 'running') AND run_id NOT IN (SELECT unnest(?::VARCHAR[]))",
            [_now(), [run_id for run_id, _, _ in kept]],
        )
        for run in kept:
            self._enqueue(*run)

    # -- worker ------------------------------------------------------------------------------

    def _work(self) -> None:
        while (item := self._queue.get()) is not None:
            run_id, req = item
            with self._market_changed:
                self._market_changed.wait_for(lambda: self._closing or not self._rebuilding())
            if self._rebuilding():
                continue  # closing: the run stays queued for the next start
            try:
                self._execute(run_id, req)
            except BaseException as exc:  # never let the worker die
                code = exc.args[0] if isinstance(exc, RunError) else "internal_error"
                if not isinstance(exc, RunError):
                    log.exception("run %s failed", run_id)
                try:
                    self._fail(run_id, str(code))
                except Exception:  # the next runs still execute; this one stays as it was
                    log.exception("marking run %s failed failed", run_id)
            finally:
                with self._idle:
                    self._pending -= 1
                    self._idle.notify_all()

    def _update(self, run_id: str, **cols: object) -> None:
        sets = ", ".join(f"{c} = ?" for c in cols)
        with self._catalog.lock:
            self._catalog.cursor().execute(f"UPDATE runs SET {sets} WHERE run_id = ?", [*cols.values(), run_id])

    def _fail(self, run_id: str, code: str) -> None:
        with contextlib.suppress(Exception):
            for path in (run_file(self._settings.data_dir, run_id), cat_file(self._settings.data_dir, run_id)):
                if path.exists():
                    os.chmod(path, 0o644)
            _unlink_run_files(self._settings, run_id)
        self._update(run_id, status="failed", error=code, finished_at=_now())

    def _base_run(self, req: RunRequest) -> str | None:
        if req.scope == "full":
            return None
        cur = self._catalog.cursor()
        if req.base_run_id is not None:
            row = cur.execute(
                "SELECT 1 FROM runs WHERE run_id = ? AND status = 'done' AND owner = ?", [req.base_run_id, req.owner]
            ).fetchone()
            if not row:
                raise RunError("unknown_base_run")
            return req.base_run_id
        row = cur.execute(
            "SELECT run_id FROM runs WHERE scope = 'full' AND status = 'done' AND owner = ? ORDER BY n DESC LIMIT 1",
            [req.owner],
        ).fetchone()
        if not row:
            raise RunError("no_base_run")
        return row[0]

    def _market_seq(self, base: str | None) -> int | None:
        """The market data the run reads: its base's, so that the two agree, else what the store holds now."""
        if base is None:
            current = self._market.current()
            return current.seq if current else None
        con = duckdb.connect(str(run_file(self._settings.data_dir, base)), read_only=True)
        try:
            return market_seq_of(con)
        finally:
            con.close()

    def _execute(self, run_id: str, req: RunRequest) -> None:
        self._update(run_id, status="running", started_at=_now(), request=None)
        base = self._base_run(req)
        market_seq = self._market_seq(base)
        snap = req.snapshot
        snapshot_at = datetime.fromisoformat(snap.at).astimezone(UTC).replace(tzinfo=None)
        orphans = self._orphans(snap)

        con = duckdb.connect(str(run_file(self._settings.data_dir, run_id)))
        try:
            create_tables(con, list(REGISTRY.values()))
            con.execute(RUN_INFO_DDL)
            con.execute(
                "INSERT INTO run_info (run_id, scope, base_run_id, snapshot_seq, snapshot_at, market_seq) "
                "VALUES (?, ?, ?, ?, ?, ?)",
                [run_id, req.scope, base, snap.seq, snapshot_at, market_seq],
            )
            con.execute(SNAPSHOT_DDL)
            con.execute("INSERT INTO snapshot VALUES (?)", [snap.model_dump_json(by_alias=True)])
        finally:
            con.close()
        seal_run_file(run_file(self._settings.data_dir, run_id))

        self._freeze_catalog(run_id)
        seal_run_file(cat_file(self._settings.data_dir, run_id))

        self._update(
            run_id,
            status="done",
            base_run_id=base,
            orphans=json.dumps([o.model_dump(by_alias=True) for o in orphans]),
            finished_at=_now(),
        )
        if req.scope == "full":
            try:
                self._prune_after_full_run()
            except Exception:
                log.exception("prune after run %s failed", run_id)

    def _orphans(self, snap: AuthoredSnapshot) -> list[Orphan]:
        found: list[Orphan] = []
        for x in snap.exposures:
            for entity_id in (x.from_id, x.to_id):
                if self._catalog.resolve(entity_id) is None:
                    found.append(Orphan(source="exposure", id=x.id, entity_id=entity_id))
        for m in snap.memberships:
            if m.member_kind == "asset" and self._catalog.resolve(m.member_id) is None:
                found.append(Orphan(source="membership", id=m.id, entity_id=m.member_id))
        return found

    def _freeze_catalog(self, run_id: str) -> None:
        """Copy the catalog tables through the catalog's own connection (it cannot be attached twice)."""
        alias = f"snap_{next(_snap_ids)}"
        path = cat_file(self._settings.data_dir, run_id)
        with self._catalog.lock:
            cur = self._catalog.cursor()
            cur.execute(f"ATTACH '{path}' AS {alias}")
            try:
                for table in _CATALOG_TABLES:
                    cur.execute(f"CREATE TABLE {alias}.{table} AS SELECT * FROM main.{table}")
            finally:
                cur.execute(f"DETACH {alias}")

    def _prune_after_full_run(self) -> None:
        self.prune(self._settings.run_retention, set())
