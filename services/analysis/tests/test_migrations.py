"""Catalogs made by earlier code upgrade in place: the same rows, a backup first, all or nothing."""

import hashlib
from datetime import date, datetime
from pathlib import Path

import duckdb
import pytest

from analysis.config import Settings
from analysis.contract import RunRequest
from analysis.runs import RunManager
from analysis.store import migrations
from analysis.store.catalog import ATTRS, KINDS, Catalog

# The catalog's DDL as the foundation shipped it (git 85b5fb2, store/catalog.py), before migrations.
FOUNDATION_DDL = """
CREATE TABLE IF NOT EXISTS entities (
    id VARCHAR PRIMARY KEY,
    kind VARCHAR NOT NULL CHECK (kind IN ('asset', 'company', 'sector', 'driver', 'filing')),
    created_at TIMESTAMP NOT NULL
);
CREATE TABLE IF NOT EXISTS entity_attrs (
    entity_id VARCHAR NOT NULL,
    attr VARCHAR NOT NULL CHECK (attr IN ('ticker', 'name', 'sic', 'exchange', 'listed', 'delisted', 'delist_reason')),
    value VARCHAR NOT NULL,
    valid_from DATE NOT NULL,
    valid_to DATE,
    known_at TIMESTAMP NOT NULL
);
CREATE TABLE IF NOT EXISTS aliases (
    old_id VARCHAR PRIMARY KEY,
    new_id VARCHAR NOT NULL,
    "at" TIMESTAMP NOT NULL
);

CREATE SEQUENCE IF NOT EXISTS runs_seq;
CREATE TABLE IF NOT EXISTS runs (
    n BIGINT NOT NULL DEFAULT nextval('runs_seq'),
    run_id VARCHAR PRIMARY KEY,
    key VARCHAR NOT NULL UNIQUE,
    owner VARCHAR NOT NULL,
    scope VARCHAR NOT NULL,
    base_run_id VARCHAR,
    snapshot_seq BIGINT NOT NULL,
    snapshot_at VARCHAR NOT NULL,
    status VARCHAR NOT NULL,
    started_at VARCHAR NOT NULL,
    finished_at VARCHAR,
    error VARCHAR,
    orphans JSON NOT NULL DEFAULT '[]'
);
"""
# One made earlier still, before runs had owners.
OWNERLESS_DDL = FOUNDATION_DDL.replace("    owner VARCHAR NOT NULL,\n", "").replace(
    "    snapshot_at VARCHAR NOT NULL,\n", ""
)
A, B = "e_aaaaaaaaaaaaaaaa", "e_bbbbbbbbbbbbbbbb"
WRITTEN = datetime(2026, 12, 15, 9, 30)
STARTED = "2026-12-15T10:00:00.000Z"
TABLES = {
    "entities", "entity_attrs", "aliases", "runs", "catalog_migrations", "listing_state", "catalog_loads",
    "fetch_state", "ingests", "ingest_sources", "companies", "company_filings", "company_pages", "company_joins",
}  # fmt: skip


def old_catalog(path: Path, ddl: str) -> None:
    con = duckdb.connect(str(path))
    con.execute(ddl)
    con.execute("INSERT INTO entities VALUES (?, 'asset', ?), (?, 'asset', ?)", [A, WRITTEN, B, WRITTEN])
    con.executemany(
        "INSERT INTO entity_attrs VALUES (?, ?, ?, ?, ?, ?)",
        [
            [A, "ticker", "AAA", date(2020, 1, 2), date(2026, 12, 15), WRITTEN],  # written long after it began
            [A, "ticker", "AAB", date(2026, 12, 15), None, WRITTEN],  # written the day it began
            [A, "name", "Aaa Corp", date(2026, 12, 14), None, WRITTEN],  # the day before
            [A, "exchange", "N", date(2026, 12, 16), None, WRITTEN],  # announced
        ],
    )
    con.execute("INSERT INTO aliases VALUES (?, ?, ?)", [B, A, WRITTEN])
    owners = "owner" in ddl
    for i in (1, 2):
        con.execute(
            f"INSERT INTO runs (run_id, key, scope, snapshot_seq, status, started_at, finished_at"
            f"{', owner, snapshot_at' if owners else ''}) VALUES (?, ?, 'full', ?, 'done', ?, ?"
            f"{", 'team_x', '2026-12-15T09:00:00.000Z'" if owners else ''})",
            [f"r_{i}", f"k{i}", i, STARTED, STARTED],
        )
    con.close()


def tree(root: Path) -> dict[str, str]:
    files = sorted(p for p in root.rglob("*") if p.is_file())
    return {str(p.relative_to(root)): hashlib.sha256(p.read_bytes()).hexdigest() for p in files}


def schema_of(con) -> tuple[list, list]:
    columns = con.execute(
        "SELECT table_name, column_name, data_type, is_nullable, column_default FROM duckdb_columns() "
        "WHERE NOT internal ORDER BY table_name, column_index"
    ).fetchall()
    constraints = con.execute(
        "SELECT table_name, constraint_type, constraint_text FROM duckdb_constraints() ORDER BY ALL"
    ).fetchall()
    return columns, constraints


def backups(data_dir: Path) -> list[Path]:
    return sorted((data_dir / "backups").glob("*")) if (data_dir / "backups").exists() else []


@pytest.fixture
def raw(tmp_path):
    """A raw archive beside the catalog, with its hashes."""
    for name in ("raw/nasdaq/2026-12-15/listed.zip", "raw/_index/0000000001.json"):
        (tmp_path / name).parent.mkdir(parents=True, exist_ok=True)
        (tmp_path / name).write_bytes(name.encode())
    return tree(tmp_path / "raw")


@pytest.mark.parametrize("ddl", [FOUNDATION_DDL, OWNERLESS_DDL], ids=["foundation", "ownerless"])
def test_old_catalogs_upgrade_in_place(tmp_path, raw, ddl):
    path = tmp_path / "catalog.duckdb"
    old_catalog(path, ddl)
    before = hashlib.sha256(path.read_bytes()).hexdigest()
    catalog = Catalog(path)
    cur = catalog.cursor()

    assert cur.execute("SELECT * FROM entities ORDER BY id").fetchall() == [
        (A, "asset", WRITTEN),
        (B, "asset", WRITTEN),
    ]
    assert cur.execute("SELECT * FROM aliases").fetchall() == [
        (B, A, WRITTEN.date(), WRITTEN, "observed", WRITTEN, None)
    ]
    assert cur.execute("SELECT * FROM entity_attrs ORDER BY valid_from").fetchall() == [
        (A, "ticker", "AAA", date(2020, 1, 2), date(2026, 12, 15), None, "backfilled", WRITTEN, None),
        (A, "name", "Aaa Corp", date(2026, 12, 14), None, None, "backfilled", WRITTEN, None),
        (A, "ticker", "AAB", date(2026, 12, 15), None, WRITTEN, "observed", WRITTEN, None),
        (A, "exchange", "N", date(2026, 12, 16), None, WRITTEN, "observed", WRITTEN, None),
    ]
    owner, at = ("team_x", "2026-12-15T09:00:00.000Z") if ddl is FOUNDATION_DDL else ("unowned", STARTED)
    assert cur.execute(
        "SELECT n, run_id, key, owner, snapshot_at, started_at, orphans FROM runs ORDER BY n"
    ).fetchall() == [(i, f"r_{i}", f"k{i}", owner, at, STARTED, "[]") for i in (1, 2)]
    assert cur.execute("SELECT version, name FROM catalog_migrations ORDER BY version").fetchall() == [
        (1, "owners"),
        (2, "known time"),
        (3, "ingest"),
        (4, "wide windows"),
        (5, "companies"),
    ]
    assert {
        r[0] for r in cur.execute("SELECT table_name FROM duckdb_tables() WHERE NOT temporary").fetchall()
    } == TABLES

    # An upgraded catalog and a new one are the same schema.
    fresh = Catalog(tmp_path / "fresh" / "catalog.duckdb")
    assert schema_of(cur) == schema_of(fresh.cursor())
    fresh.close()
    catalog.close()

    (backup,) = backups(tmp_path)
    assert backup.name.startswith("catalog-v0-")
    assert hashlib.sha256(backup.read_bytes()).hexdigest() == before
    assert tree(tmp_path / "raw") == raw


def test_a_catalog_of_version_4_keeps_its_rows(tmp_path, monkeypatch):
    path = tmp_path / "catalog.duckdb"
    with monkeypatch.context() as m:
        m.setattr(migrations, "MIGRATIONS", migrations.MIGRATIONS[:4])
        migrations.open_catalog(path).close()
    con = duckdb.connect(str(path))
    con.execute("INSERT INTO entities VALUES (?, 'asset', ?), (?, 'asset', ?)", [A, WRITTEN, B, WRITTEN])
    facts = [
        (A, "ticker", "AAA", date(2020, 1, 2), None, None, "backfilled", WRITTEN, None),
        (A, "ticker", None, date(2026, 12, 14), None, WRITTEN, "published", WRITTEN, 7),
        (A, "delisted", "2026-12-14", date(2026, 12, 14), date(2026, 12, 15), WRITTEN, "observed", WRITTEN, 8),
    ]
    con.executemany(f"INSERT INTO entity_attrs VALUES ({', '.join('?' * 9)})", facts)
    con.execute("INSERT INTO aliases VALUES (?, ?, ?)", [A, B, WRITTEN])
    con.execute("INSERT INTO catalog_loads VALUES (7, 'loaded', NULL, 2)")
    con.close()

    catalog = Catalog(path)
    cur = catalog.cursor()
    assert cur.execute("SELECT * FROM entity_attrs").fetchall() == facts
    assert cur.execute("SELECT * FROM aliases").fetchall() == [
        (A, B, WRITTEN.date(), WRITTEN, "observed", WRITTEN, None)
    ]
    assert cur.execute("SELECT * FROM catalog_loads").fetchall() == [(7, "loaded", None, 2)]
    # The alias counts from the day it was written.
    assert [catalog.resolve(A, date(2026, 12, d)) for d in (14, 15)] == [A, B]
    fresh = Catalog(tmp_path / "fresh" / "catalog.duckdb")
    assert schema_of(cur) == schema_of(fresh.cursor())
    fresh.close()
    catalog.close()
    (backup,) = backups(tmp_path)
    assert backup.name.startswith("catalog-v4-")


def test_runs_go_on_after_the_upgrade(tmp_path):
    old_catalog(tmp_path / "catalog.duckdb", FOUNDATION_DDL)
    catalog = Catalog(tmp_path / "catalog.duckdb")
    runs = RunManager(Settings(secret="s", mask_key="m", data_dir=tmp_path), catalog)
    try:
        fixture = Path(__file__).parent.parent / "contract-fixtures" / "run-request.json"
        run = runs.start(RunRequest.model_validate_json(fixture.read_text()))
        assert runs.wait_idle(10) and runs.get(run.run_id).status == "done"
        assert catalog.cursor().execute("SELECT n FROM runs WHERE run_id = ?", [run.run_id]).fetchone() == (3,)
    finally:
        runs.close()
        catalog.close()


def test_reopening_is_a_no_op(tmp_path):
    path = tmp_path / "catalog.duckdb"
    old_catalog(path, FOUNDATION_DDL)
    Catalog(path).close()
    digest, saved = hashlib.sha256(path.read_bytes()).hexdigest(), backups(tmp_path)
    Catalog(path).close()
    assert hashlib.sha256(path.read_bytes()).hexdigest() == digest
    assert backups(tmp_path) == saved


def test_a_new_catalog_needs_no_backup(tmp_path):
    Catalog(tmp_path / "catalog.duckdb").close()
    assert backups(tmp_path) == []


def test_a_failed_migration_rolls_back(tmp_path, raw, monkeypatch):
    path = tmp_path / "catalog.duckdb"
    old_catalog(path, FOUNDATION_DDL)

    def breaks(con):
        migrations._known_time(con)  # the table is rebuilt, then something fails
        con.execute("SELECT error('disk on fire')")

    names = [m[0] for m in migrations.MIGRATIONS]
    broken = [(n, breaks if n == "known time" else f) for n, f in migrations.MIGRATIONS]
    with monkeypatch.context() as m:
        m.setattr(migrations, "MIGRATIONS", broken)
        with pytest.raises(duckdb.Error, match="disk on fire"):
            Catalog(path)

    # Version 1 stands on its own; version 2 left nothing.
    con = duckdb.connect(str(path))
    assert con.execute("SELECT name FROM catalog_migrations").fetchall() == [(names[0],)]
    assert {r[0] for r in con.execute("SELECT column_name FROM (DESCRIBE entity_attrs)").fetchall()} == {
        "entity_id", "attr", "value", "valid_from", "valid_to", "known_at",
    }  # fmt: skip
    assert con.execute("SELECT count(*) FROM entity_attrs").fetchone() == (4,)
    con.close()
    assert len(backups(tmp_path)) == 1 and tree(tmp_path / "raw") == raw

    # The next start goes on from there.
    catalog = Catalog(path)
    assert catalog.cursor().execute("SELECT max(version) FROM catalog_migrations").fetchone() == (len(names),)
    assert catalog.attrs_as_of(A, date(2020, 6, 1)) == {"ticker": "AAA"}
    catalog.close()
    assert [p.name[:11] for p in backups(tmp_path)] == ["catalog-v0-", "catalog-v1-"]


def test_a_newer_catalog_is_refused_untouched(tmp_path):
    path = tmp_path / "catalog.duckdb"
    Catalog(path).close()
    con = duckdb.connect(str(path))
    con.execute("INSERT INTO catalog_migrations VALUES (99, 'from the future', now()::TIMESTAMP)")
    con.close()
    digest = hashlib.sha256(path.read_bytes()).hexdigest()
    with pytest.raises(RuntimeError, match="version 99, newer than this code"):
        Catalog(path)
    assert hashlib.sha256(path.read_bytes()).hexdigest() == digest and backups(tmp_path) == []


def test_the_checks_know_every_kind_and_attribute(tmp_path):
    catalog = Catalog(tmp_path / "catalog.duckdb")
    for kind in KINDS:
        catalog.add_entity(kind, [{"attr": a, "value": "1", "valid_from": "2020-01-01"} for a in ATTRS])
    catalog.close()
