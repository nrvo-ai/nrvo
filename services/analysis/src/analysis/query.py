"""Guarded ad-hoc SQL over one run: ``POST /query``.

The statement runs on a fresh in-memory connection with the run (``run``) and its frozen catalog (``cat``)
attached READ_ONLY, and with views of the market data the run sees (``mkt``; see ``reads.open_run_view``). The file
behind those views holds nothing later than the run, so no SQL can reach it. Layers, outermost first: the statement must
parse as exactly one SELECT that reads only those tables; external access, extension auto-install and auto-load are off;
the configuration is locked before the user's SQL runs; a timer interrupts the query at ``timeoutMs``; at most ``limit``
rows and 256 KiB come back.
"""

import json
import threading
from collections.abc import Iterator
from typing import Any

import duckdb

from .config import Settings
from .contract import QueryRequest, QueryResult
from .reads import MAX_BYTES, ReadError, cap, json_safe, open_run_view
from .runs import RunManager

# Order matters: locked last, after which none of them can be changed.
_GUARDS = (
    "SET threads = 2",
    "SET memory_limit = '1GB'",
    "SET max_temp_directory_size = '1GB'",
    "SET python_enable_replacements = false",  # else a table can be a variable of this process
    "SET enable_external_access = false",
    "SET autoinstall_known_extensions = false",
    "SET autoload_known_extensions = false",
    "SET lock_configuration = true",
)


def _trimmed(sql: str) -> str:
    """``sql`` without trailing comments and ``;`` (a relation splices the text into a larger query)."""
    cut = len(sql)
    for offset, kind in reversed(duckdb.tokenize(sql)):
        if kind == duckdb.token_type.comment or sql[offset] == ";":
            cut = offset
        else:
            break
    return sql[:cut]


def _check(con: duckdb.DuckDBPyConnection, sql: str) -> str:
    """The SQL to run if it is exactly one SELECT; else a ``ReadError``."""
    try:
        statements = con.extract_statements(sql)
    except duckdb.Error as e:
        raise ReadError("query_invalid", str(e)) from None
    if len(statements) != 1:
        raise ReadError("query_refused", "One statement only.")
    if statements[0].type != duckdb.StatementType.SELECT:
        raise ReadError("query_refused", "Read-only SELECT only.")
    sql = _trimmed(sql)
    _check_tables(con, sql)
    return sql


# What a FROM can hold besides tables and table functions. Anything else is refused until someone has looked at it.
_PLAIN = {"EMPTY", "JOIN", "SUBQUERY", "EXPRESSION_LIST", "PIVOT", "SHOW_REF"}
_TABLE_FUNCTIONS = {"range", "generate_series", "unnest", "json_each", "json_tree"}


def _check_tables(con: duckdb.DuckDBPyConnection, sql: str) -> None:
    """Refuse SQL that reads anything but the run's tables, its own CTEs and a few plain table functions. DuckDB's own
    views and functions tell of the files behind them."""
    tree = json.loads(con.execute("SELECT json_serialize_sql(?::VARCHAR)", [sql]).fetchone()[0])
    if tree["error"]:
        raise ReadError("query_refused", f"This SELECT cannot be checked: {tree['error_message']}")
    nodes = list(_nodes(tree))
    ctes = {entry["key"].lower() for n in nodes if "cte_map" in n for entry in n["cte_map"]["map"]}
    # A CTE may be named like one of these, and the name mean the other one outside of it.
    ctes -= {v for (v,) in con.execute("SELECT lower(view_name) FROM duckdb_views() WHERE internal").fetchall()}
    for n in nodes:
        if "table_name" in n and "schema_name" in n:
            catalog, schema, table = (
                str(n.get(k) or "").lower() for k in ("catalog_name", "schema_name", "table_name")
            )
            ours = (catalog or schema) in ("run", "cat", "mkt") or (catalog, schema) == ("memory", "mkt")
            if table and not ours and (catalog or schema or table not in ctes):
                name = ".".join(filter(None, (catalog, schema, table)))
                raise ReadError("query_refused", f"{name} is not part of the run: read run.*, cat.* and mkt.*.")
        elif n.get("type") == "TABLE_FUNCTION" and "function" in n:
            name = n["function"].get("function_name", "")
            if name not in _TABLE_FUNCTIONS:
                allowed = ", ".join(sorted(_TABLE_FUNCTIONS))
                raise ReadError("query_refused", f"The table function {name} is not available; these are: {allowed}.")
        elif "sample" in n and "alias" in n and n.get("type") not in _PLAIN:
            raise ReadError("query_refused", f"{n.get('type')} is not available in a FROM.")


def _nodes(tree: Any) -> Iterator[dict]:
    """Every object of DuckDB's JSON form of a statement. Not recursive: an expression can be nested deeply."""
    todo = [tree]
    while todo:
        node = todo.pop()
        if isinstance(node, dict):
            yield node
            todo.extend(node.values())
        elif isinstance(node, list):
            todo.extend(node)


# At most two queries at once in the process (it also executes runs); a third waits this long, then is refused.
_SLOTS = threading.BoundedSemaphore(2)
SLOT_WAIT_S = 1.0


def _sized(ncols: int, limit: int) -> str:
    """SQL over the user's relation ``q``: DuckDB itself keeps the rows within ``limit`` and about ``MAX_BYTES``.

    The innermost layer renames the user's columns by position (``c1``..``cn``), so no user column name can
    reach the helper columns (``h_*``) of the outer layers. A row's size is the sum of its values' text lengths
    plus a separator each; running totals pick the rows that fit. Python only ever receives those rows, plus the
    first row that did not fit with every value NULLed (the last column, ``h_keep``, is false for it). The exact
    256 KiB cap is then applied to the kept rows. All of it runs under ``memory_limit`` and the timer.
    """
    cols = [f"c{i}" for i in range(1, ncols + 1)]
    renamed = ", ".join(f"#{i} AS c{i}" for i in range(1, ncols + 1))
    size = " + ".join(f"coalesce(strlen({c}::VARCHAR), 4) + 1" for c in cols)
    values = ", ".join(f"CASE WHEN h_keep THEN {c} END" for c in cols)
    cap = MAX_BYTES - 2
    return (
        f"SELECT {values}, h_keep FROM ("
        f"SELECT *, (h_tot <= {cap} AND h_rn <= {limit}) AS h_keep FROM ("
        "SELECT *, sum(h_len) OVER (ORDER BY h_rn) AS h_tot FROM ("
        f"SELECT *, row_number() OVER () AS h_rn, 2 + {size} AS h_len FROM (SELECT {renamed} FROM q) "
        f"LIMIT {limit + 1})))"
        f" WHERE h_tot - h_len <= {cap} ORDER BY h_rn"
    )


def execute_query(settings: Settings, runs: RunManager, req: QueryRequest) -> QueryResult:
    if req.mask:
        raise ReadError("query_not_in_replay", "Ad-hoc SQL is not available in a replay window.")
    if not _SLOTS.acquire(timeout=SLOT_WAIT_S):
        raise ReadError("query_busy", "Too many queries are running; retry shortly.", permanent=False, status=503)
    try:
        with open_run_view(settings, runs, req.owner, req.run_id, exact=True) as (run, con, _):
            for guard in _GUARDS:
                con.execute(guard)
            sql = _check(con, req.sql)
            timed_out = threading.Event()

            def interrupt() -> None:
                timed_out.set()
                con.interrupt()

            timer = threading.Timer(req.timeout_ms / 1000, interrupt)
            timer.start()
            try:
                # The checked statement becomes a relation (DuckDB handles a trailing ``;`` or comment); the
                # sizing query runs over it, so nothing is spliced into SQL text.
                rel = con.sql(sql)
                columns = list(rel.columns)
                fetched = rel.query("q", _sized(len(columns), req.limit)).fetchall()
            except duckdb.PermissionException as e:
                raise ReadError("query_refused", f"External access is disabled: {e}") from None
            except duckdb.Error as e:
                if timed_out.is_set():
                    raise ReadError("query_timeout", "The query ran past its timeout.", permanent=False) from None
                raise ReadError("query_invalid", str(e)) from None
            finally:
                timer.cancel()
    finally:
        _SLOTS.release()
    truncated = not all(r[-1] for r in fetched)
    rows, cut = cap([json_safe(list(r[:-1])) for r in fetched if r[-1]], req.limit)
    truncated = truncated or cut
    return QueryResult(
        run_id=run.run_id,
        base_run_id=run.base_run_id,
        snapshot_seq=run.snapshot_seq,
        snapshot_at=run.snapshot_at,
        columns=columns,
        rows=rows,
        truncated=truncated,
    )
