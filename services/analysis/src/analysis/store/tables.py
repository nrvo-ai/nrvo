"""Computed tables: the registry, the per-run DuckDB files and the point-in-time (``asOf``) filters.

Every computed table declares ``kind``: ``causal`` rows are usable from their ``data_through`` date on;
``windowed`` rows belong to a snapshot (``pit_date``) that is rebuilt as a whole, so a read takes the
latest snapshot at or before ``asOf`` that was already known (``data_through``) by then. Every table carries
``run_id`` and ``data_through``; windowed ones also ``pit_date``. Specs may not declare those.
"""

import contextlib
import os
import re
from collections.abc import Iterator, Sequence
from dataclasses import dataclass
from datetime import date
from pathlib import Path
from typing import Literal

import duckdb

_NAME = re.compile(r"^[a-z_][a-z0-9_]*$")
_RESERVED = ("run_id", "data_through", "pit_date")


@dataclass(frozen=True)
class TableSpec:
    """``columns`` maps column name to a DuckDB type string; ``entity_columns`` name columns holding entity ids."""

    name: str
    kind: Literal["causal", "windowed"]
    columns: dict[str, str]
    entity_columns: tuple[str, ...] = ()


REGISTRY: dict[str, TableSpec] = {}


def _validate(spec: TableSpec) -> None:
    if not _NAME.match(spec.name):
        raise ValueError(f"bad table name {spec.name!r}")
    if spec.kind not in ("causal", "windowed"):
        raise ValueError(f"table {spec.name}: kind must be 'causal' or 'windowed', got {spec.kind!r}")
    for col in spec.columns:
        if not _NAME.match(col):
            raise ValueError(f"table {spec.name}: bad column name {col!r}")
        if col in _RESERVED:
            raise ValueError(f"table {spec.name}: {col} is added to every table, do not declare it")
    for col in spec.entity_columns:
        if col not in spec.columns:
            raise ValueError(f"table {spec.name}: entity column {col!r} is not a column")


def register(spec: TableSpec) -> None:
    _validate(spec)
    if spec.name in REGISTRY:
        raise ValueError(f"table {spec.name!r} already registered")
    REGISTRY[spec.name] = spec


@contextlib.contextmanager
def registry_scope() -> Iterator[None]:
    """Restore ``REGISTRY`` on exit, so tests can register fake tables without leaking them."""
    saved = dict(REGISTRY)
    try:
        yield
    finally:
        REGISTRY.clear()
        REGISTRY.update(saved)


def create_tables(con: duckdb.DuckDBPyConnection, specs: Sequence[TableSpec]) -> None:
    for spec in specs:
        _validate(spec)
        cols = [f"{c} {t}" for c, t in spec.columns.items()]
        cols += ["run_id VARCHAR NOT NULL", "data_through DATE NOT NULL"]
        if spec.kind == "windowed":
            cols.append("pit_date DATE NOT NULL")
        con.execute(f"CREATE TABLE {spec.name} ({', '.join(cols)})")


# The run file's own tables, besides the computed ones (shared by the executor and GET /schema).
# market_seq: the last archive item in the market store when the run executed (an authored run: when its base did).
# Reads keep to rows up to it; null when there was no market data, or the base is from before the column.
RUN_INFO_DDL = (
    "CREATE TABLE run_info (run_id VARCHAR, scope VARCHAR, base_run_id VARCHAR, "
    "snapshot_seq BIGINT, snapshot_at TIMESTAMP, market_seq BIGINT)"
)
SNAPSHOT_DDL = "CREATE TABLE snapshot (snapshot JSON)"


def market_seq_of(con: duckdb.DuckDBPyConnection, run_info: str = "run_info") -> int | None:
    """``market_seq`` of a run file's ``run_info``; None also when the run is from before the column."""
    info = con.execute(f"SELECT * FROM {run_info}")
    columns = [c[0] for c in info.description]
    return dict(zip(columns, info.fetchone(), strict=True)).get("market_seq")


def run_file(data_dir: str | Path, run_id: str) -> Path:
    """``<data_dir>/runs/<run_id>.duckdb``; creates the ``runs`` directory."""
    if not re.fullmatch(r"[A-Za-z0-9_-]+", run_id):
        raise ValueError(f"bad run id {run_id!r}")
    directory = Path(data_dir) / "runs"
    directory.mkdir(parents=True, exist_ok=True)
    return directory / f"{run_id}.duckdb"


def cat_file(data_dir: str | Path, run_id: str) -> Path:
    """``<data_dir>/runs/<run_id>.cat.duckdb``: the catalog as it was when the run executed."""
    return run_file(data_dir, run_id).with_name(f"{run_id}.cat.duckdb")


def seal_run_file(path: str | Path) -> None:
    """Mark a finished run file read-only. Close every connection to it first."""
    os.chmod(path, 0o444)


def as_of_clause(spec: TableSpec, as_of: date | None, table_ref: str | None = None) -> tuple[str, list]:
    """A SQL fragment (``?`` placeholders) and its params, to append to a ``WHERE``.

    ``table_ref`` names the table inside the windowed subquery (default ``spec.name``); pass the
    schema-qualified name when the outer query reads it that way.
    """
    if as_of is None:
        return "TRUE", []
    if spec.kind == "causal":
        return "data_through <= ?", [as_of]
    ref = table_ref or spec.name
    latest = f"SELECT max(pit_date) FROM {ref} WHERE pit_date <= ? AND data_through <= ?"
    return f"pit_date = ({latest}) AND data_through <= ?", [as_of] * 3
