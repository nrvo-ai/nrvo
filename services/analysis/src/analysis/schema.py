"""``GET /schema``: the tables ``POST /query`` can see, with their kinds and columns.

Columns come from the DDL itself: each table is created in an in-memory DuckDB and read back from
``information_schema``, so the list cannot drift from what a run file or the frozen catalog holds. The market views are
made as for a run without market data.
``python -m analysis.schema`` prints the JSON (the Worker commits it as ``src/analysis/schema.json``).
"""

import json

import duckdb

from .contract import SchemaResult, SchemaTable
from .store.market import attach_empty, create_views
from .store.migrations import migrate
from .store.tables import REGISTRY, RUN_INFO_DDL, SNAPSHOT_DDL, create_tables


def _columns(con: duckdb.DuckDBPyConnection, table: str, schema: str = "main") -> list[dict[str, str]]:
    rows = con.execute(
        "SELECT column_name, data_type FROM information_schema.columns "
        "WHERE table_schema = ? AND table_name = ? ORDER BY ordinal_position",
        [schema, table],
    ).fetchall()
    return [{"name": n, "type": t} for n, t in rows]


def describe_schema() -> SchemaResult:
    run_con = duckdb.connect(":memory:")
    cat_con = duckdb.connect(":memory:")
    mkt_con = duckdb.connect(":memory:")
    try:
        specs = sorted(REGISTRY.values(), key=lambda s: s.name)
        create_tables(run_con, specs)
        run_con.execute(RUN_INFO_DDL)
        run_con.execute(SNAPSHOT_DDL)
        run = [(s.name, s.kind) for s in specs] + [("run_info", "metadata"), ("snapshot", "metadata")]
        tables = [SchemaTable(name=f"run.{n}", schema="run", kind=k, columns=_columns(run_con, n)) for n, k in run]
        # The live catalog also holds bookkeeping (runs, ingests); a run's frozen copy has these three.
        migrate(cat_con)
        for n in ("aliases", "entities", "entity_attrs"):
            tables.append(SchemaTable(name=f"cat.{n}", schema="cat", kind="catalog", columns=_columns(cat_con, n)))
        attach_empty(mkt_con)
        create_views(mkt_con, None)
        for n in ("bars", "bar_revisions", "corporate_actions", "driver_values", "series"):
            columns = _columns(mkt_con, n, "mkt")
            tables.append(SchemaTable(name=f"mkt.{n}", schema="mkt", kind="market", columns=columns))
        return SchemaResult(tables=tables)
    finally:
        run_con.close()
        cat_con.close()
        mkt_con.close()


if __name__ == "__main__":
    print(json.dumps(describe_schema().model_dump(mode="json", by_alias=True), indent=2))
