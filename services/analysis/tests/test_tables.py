import os
import stat
from datetime import date

import duckdb
import pytest

from analysis.store.tables import (
    REGISTRY,
    TableSpec,
    as_of_clause,
    create_tables,
    register,
    registry_scope,
    run_file,
    seal_run_file,
)

CAUSAL = TableSpec("fake_causal", "causal", {"entity_id": "VARCHAR", "value": "DOUBLE"}, ("entity_id",))
WINDOWED = TableSpec("fake_windowed", "windowed", {"entity_id": "VARCHAR", "value": "DOUBLE"}, ("entity_id",))


@pytest.fixture
def con():
    with registry_scope():
        register(CAUSAL)
        register(WINDOWED)
        c = duckdb.connect(":memory:")
        create_tables(c, list(REGISTRY.values()))
        c.execute(
            "INSERT INTO fake_causal VALUES ('e1', 1, 'r', '2024-01-02'), ('e1', 2, 'r', '2024-01-09'),"
            " ('e1', 3, 'r', '2024-01-16')"
        )
        c.execute(
            "INSERT INTO fake_windowed VALUES ('e1', 1, 'r', '2024-01-02', '2024-01-01'),"
            " ('e2', 1, 'r', '2024-01-02', '2024-01-01'), ('e1', 2, 'r', '2024-01-16', '2024-01-15')"
        )
        yield c
        c.close()


def read(con, spec, as_of):
    clause, params = as_of_clause(spec, as_of)
    return con.execute(f"SELECT value FROM {spec.name} WHERE {clause} ORDER BY value", params).fetchall()


def test_causal_as_of(con):
    assert read(con, CAUSAL, date(2024, 1, 10)) == [(1.0,), (2.0,)]
    assert read(con, CAUSAL, date(2024, 1, 9)) == [(1.0,), (2.0,)]
    assert len(read(con, CAUSAL, None)) == 3


def test_windowed_reads_latest_snapshot_before(con):
    assert read(con, WINDOWED, date(2024, 1, 10)) == [(1.0,), (1.0,)]
    assert read(con, WINDOWED, date(2024, 1, 16)) == [(2.0,)]
    assert len(read(con, WINDOWED, None)) == 3


def test_windowed_skips_snapshot_not_yet_known(con):
    # snapshot 01-15 has data_through 01-16: not known on 01-15, so the 01-01 snapshot is read
    assert read(con, WINDOWED, date(2024, 1, 15)) == [(1.0,), (1.0,)]


def test_as_of_before_any_data_is_empty(con):
    assert read(con, CAUSAL, date(2023, 1, 1)) == []
    assert read(con, WINDOWED, date(2023, 1, 1)) == []


def test_as_of_none_is_true():
    assert as_of_clause(CAUSAL, None) == ("TRUE", [])
    assert as_of_clause(WINDOWED, None) == ("TRUE", [])


def test_table_ref_qualifies_subquery(con):
    con.execute("ATTACH ':memory:' AS run")
    con.execute("CREATE TABLE run.fake_windowed AS SELECT * FROM fake_windowed")
    clause, params = as_of_clause(WINDOWED, date(2024, 1, 10), table_ref="run.fake_windowed")
    assert "run.fake_windowed" in clause
    rows = con.execute(f"SELECT value FROM run.fake_windowed WHERE {clause}", params).fetchall()
    assert rows == [(1.0,), (1.0,)]


def test_every_table_has_run_id_and_data_through(con):
    for spec in REGISTRY.values():
        rows = con.execute(
            "SELECT column_name, data_type, is_nullable FROM information_schema.columns WHERE table_name = ?",
            [spec.name],
        ).fetchall()
        cols = {r[0]: (r[1], r[2]) for r in rows}
        assert cols["run_id"] == ("VARCHAR", "NO")
        assert cols["data_through"] == ("DATE", "NO")
        assert ("pit_date" in cols) == (spec.kind == "windowed")


def test_register_rejects_duplicates():
    with registry_scope():
        register(CAUSAL)
        with pytest.raises(ValueError, match="already registered"):
            register(CAUSAL)


def test_registry_scope_restores():
    before = dict(REGISTRY)
    with registry_scope():
        register(CAUSAL)
    assert REGISTRY == before


@pytest.mark.parametrize(
    "spec",
    [
        TableSpec("bad-name", "causal", {"a": "DOUBLE"}),
        TableSpec("t", "causal", {"Bad": "DOUBLE"}),
        TableSpec("t", "causal", {"run_id": "VARCHAR"}),
        TableSpec("t", "causal", {"pit_date": "DATE"}),
        TableSpec("t", "windowed", {"data_through": "DATE"}),
        TableSpec("t", "causal", {"a": "DOUBLE"}, ("missing",)),
        TableSpec("t", "other", {"a": "DOUBLE"}),  # type: ignore[arg-type]
    ],
)
def test_invalid_specs_raise(spec):
    with registry_scope(), pytest.raises(ValueError):
        register(spec)


def test_run_file_and_seal(tmp_path):
    path = run_file(tmp_path, "run1")
    assert path == tmp_path / "runs" / "run1.duckdb"
    assert path.parent.is_dir()
    c = duckdb.connect(str(path))
    c.execute("CREATE TABLE x(a INT)")
    c.close()
    seal_run_file(path)
    assert stat.S_IMODE(os.stat(path).st_mode) == 0o444


def test_run_file_rejects_path_ids(tmp_path):
    with pytest.raises(ValueError):
        run_file(tmp_path, "../x")
