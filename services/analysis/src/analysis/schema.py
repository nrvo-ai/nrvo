"""``GET /schema``: the tables ``POST /query`` can see, with their kinds and columns.

Columns come from the DDL itself: each table is created in an in-memory DuckDB and read back from
``information_schema``, so the list cannot drift from what a run file or the frozen catalog holds.
``python -m analysis.schema`` prints the JSON (the Worker commits it as ``src/analysis/schema.json``).
"""

import json

import duckdb

from .contract import SchemaResult, SchemaTable
from .store.catalog import CATALOG_DDL
from .store.tables import REGISTRY, RUN_INFO_DDL, SNAPSHOT_DDL, create_tables


def _columns(con: duckdb.DuckDBPyConnection, table: str) -> list[dict[str, str]]:
    rows = con.execute(
        "SELECT column_name, data_type FROM information_schema.columns "
        "WHERE table_schema = 'main' AND table_name = ? ORDER BY ordinal_position",
        [table],
    ).fetchall()
    return [{"name": n, "type": t} for n, t in rows]


def describe_schema() -> SchemaResult:
    run_con = duckdb.connect(":memory:")
    cat_con = duckdb.connect(":memory:")
    try:
        specs = sorted(REGISTRY.values(), key=lambda s: s.name)
        create_tables(run_con, specs)
        run_con.execute(RUN_INFO_DDL)
        run_con.execute(SNAPSHOT_DDL)
        run = [(s.name, s.kind) for s in specs] + [("run_info", "metadata"), ("snapshot", "metadata")]
        tables = [SchemaTable(name=f"run.{n}", schema="run", kind=k, columns=_columns(run_con, n)) for n, k in run]
        # The catalog's DDL also holds the live-only runs bookkeeping; a run's frozen copy has these three.
        cat_con.execute(CATALOG_DDL)
        for n in ("aliases", "entities", "entity_attrs"):
            tables.append(SchemaTable(name=f"cat.{n}", schema="cat", kind="catalog", columns=_columns(cat_con, n)))
        return SchemaResult(tables=tables)
    finally:
        run_con.close()
        cat_con.close()


if __name__ == "__main__":
    print(json.dumps(describe_schema().model_dump(mode="json", by_alias=True), indent=2))
