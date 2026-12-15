"""Guarded ad-hoc SQL over one run: ``POST /query``.

The statement runs on a fresh in-memory connection with the run (``run``) and its frozen catalog (``cat``)
attached READ_ONLY (see ``reads.open_run_view``). Layers, outermost first: the statement must parse as exactly
one SELECT; external access, extension auto-install and auto-load are off; the configuration is locked before
the user's SQL runs; a timer interrupts the query at ``timeoutMs``; at most ``limit`` rows and 256 KiB come back.
"""

import threading

import duckdb

from .config import Settings
from .contract import QueryRequest, QueryResult
from .reads import ReadError, cap, json_safe, open_run_view
from .runs import RunManager

# Order matters: locked last, after which none of them can be changed.
_GUARDS = (
    "SET threads = 2",
    "SET memory_limit = '1GB'",
    "SET enable_external_access = false",
    "SET autoinstall_known_extensions = false",
    "SET autoload_known_extensions = false",
    "SET lock_configuration = true",
)


def _check(con: duckdb.DuckDBPyConnection, sql: str) -> None:
    try:
        statements = con.extract_statements(sql)
    except duckdb.Error as e:
        raise ReadError("query_invalid", str(e)) from None
    if len(statements) != 1:
        raise ReadError("query_refused", "One statement only.")
    if statements[0].type != duckdb.StatementType.SELECT:
        raise ReadError("query_refused", "Read-only SELECT only.")


def execute_query(settings: Settings, runs: RunManager, req: QueryRequest) -> QueryResult:
    if req.mask:
        raise ReadError("query_not_in_replay", "Ad-hoc SQL is not available in a replay window.")
    with open_run_view(settings, runs, req.run_id) as (run, con):
        for guard in _GUARDS:
            con.execute(guard)
        _check(con, req.sql)
        timed_out = threading.Event()

        def interrupt() -> None:
            timed_out.set()
            con.interrupt()

        timer = threading.Timer(req.timeout_ms / 1000, interrupt)
        timer.start()
        try:
            cur = con.execute(req.sql)
            columns = [d[0] for d in cur.description]
            fetched = cur.fetchmany(req.limit + 1)
        except duckdb.Error as e:
            if timed_out.is_set():
                raise ReadError("query_timeout", "The query ran past its timeout.", permanent=False) from None
            if "external access" in str(e).lower() or "permission" in str(e).lower():
                raise ReadError("query_refused", f"External access is disabled: {e}") from None
            raise ReadError("query_invalid", str(e)) from None
        finally:
            timer.cancel()
    rows, truncated = cap([json_safe(list(r)) for r in fetched], req.limit)
    return QueryResult(
        run_id=run.run_id,
        base_run_id=run.base_run_id,
        snapshot_seq=run.snapshot_seq,
        columns=columns,
        rows=rows,
        truncated=truncated,
    )
