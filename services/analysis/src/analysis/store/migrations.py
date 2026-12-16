"""Catalog migrations: ordered, each in one transaction, recorded in ``catalog_migrations``.

They are also the catalog's schema: a new file starts at version 0 (no table) and runs all of them, so a new
catalog and an upgraded one cannot differ. Never edit a migration that has shipped; add the next one.

Before the first one on a catalog that holds data, the closed file is copied to ``backups/`` beside it. A
catalog newer than this code is refused rather than misread. Nothing here touches the raw archive.
"""

import logging
import os
import shutil
from collections.abc import Callable
from datetime import UTC, datetime
from pathlib import Path

import duckdb

log = logging.getLogger("analysis.migrations")

# The owner of runs made before runs had one: no desk has this id, so no desk reads them.
UNOWNED = "unowned"


def known_time_sql(table: str) -> str:
    """A SELECT giving the rows of an ``entity_attrs`` from before known time (``known_at`` was when the row was
    written) in today's columns. The migration and the reads of runs frozen before it share this rule.

    A fact written after the day it began was filled in later, and nothing says when it was public: backfilled,
    with no ``known_at``. One written by that day was seen as it happened: observed.
    """
    late = "valid_from < CAST(known_at AS DATE)"
    return f"""
    SELECT entity_id, attr, value, valid_from, valid_to,
        CASE WHEN {late} THEN NULL ELSE known_at END AS known_at,
        CASE WHEN {late} THEN 'backfilled' ELSE 'observed' END AS known_basis,
        known_at AS recorded_at,
        CAST(NULL AS BIGINT) AS src_seq
    FROM {table}
"""


def dated_aliases_sql(table: str) -> str:
    """A SELECT giving the rows of an ``aliases`` from before aliases were decisions with days in today's columns. Like
    ``known_time_sql`` shared with the reads of runs frozen before. All that is known of them is when they were
    written: they count from then on."""
    return f"""
    SELECT row_number() OVER (ORDER BY "at", old_id) AS n, old_id, new_id, 'joined' AS decision,
        CAST("at" AS DATE) AS since, CAST(NULL AS VARCHAR) AS note, "at" AS known_at
    FROM {table}
"""


def _columns(con: duckdb.DuckDBPyConnection, table: str) -> set[str]:
    return {
        r[0] for r in con.execute("SELECT column_name FROM duckdb_columns() WHERE table_name = ?", [table]).fetchall()
    }


def _owners(con: duckdb.DuckDBPyConnection) -> None:
    """The foundation's tables; runs from before owners get ``unowned`` and their start as ``snapshot_at``."""
    con.execute("""
        CREATE TABLE IF NOT EXISTS entities (
            id VARCHAR PRIMARY KEY,
            kind VARCHAR NOT NULL CHECK (kind IN ('asset', 'company', 'sector', 'driver', 'filing')),
            created_at TIMESTAMP NOT NULL
        );
        CREATE TABLE IF NOT EXISTS entity_attrs (
            entity_id VARCHAR NOT NULL,
            attr VARCHAR NOT NULL
                CHECK (attr IN ('ticker', 'name', 'sic', 'exchange', 'listed', 'delisted', 'delist_reason')),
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
    """)
    had = _columns(con, "runs")
    if {"owner", "snapshot_at"} <= had:
        return
    if had:
        con.execute("CREATE TEMP TABLE old_runs AS SELECT * FROM main.runs; DROP TABLE main.runs")
    con.execute("""
        CREATE TABLE runs (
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
        )
    """)
    if had:
        owner = f"coalesce(owner, '{UNOWNED}')" if "owner" in had else f"'{UNOWNED}'"
        snapshot_at = "coalesce(snapshot_at, started_at)" if "snapshot_at" in had else "started_at"
        con.execute(f"""
            INSERT INTO runs (n, run_id, key, owner, scope, base_run_id, snapshot_seq, snapshot_at, status,
                started_at, finished_at, error, orphans)
            SELECT n, run_id, key, {owner}, scope, base_run_id, snapshot_seq, {snapshot_at}, status,
                started_at, finished_at, error, orphans
            FROM old_runs;
            DROP TABLE old_runs
        """)


def _known_time(con: duckdb.DuckDBPyConnection) -> None:
    """``entity_attrs`` says when each fact was known and on what basis; ``value`` may be NULL (it ended)."""
    con.execute("CREATE TEMP TABLE old_attrs AS SELECT * FROM main.entity_attrs; DROP TABLE main.entity_attrs")
    con.execute(f"""
        CREATE TABLE entity_attrs (
            entity_id VARCHAR NOT NULL,
            attr VARCHAR NOT NULL
                CHECK (attr IN ('ticker', 'name', 'sic', 'exchange', 'listed', 'delisted', 'delist_reason')),
            value VARCHAR,
            valid_from DATE NOT NULL,
            valid_to DATE,
            known_at TIMESTAMP,
            known_basis VARCHAR NOT NULL CHECK (known_basis IN ('published', 'observed', 'backfilled')),
            recorded_at TIMESTAMP NOT NULL,
            src_seq BIGINT,
            CHECK ((known_at IS NULL) = (known_basis = 'backfilled'))
        );
        INSERT INTO entity_attrs (entity_id, attr, value, valid_from, valid_to, known_at, known_basis, recorded_at,
            src_seq)
        {known_time_sql("old_attrs")};
        DROP TABLE old_attrs
    """)


def _ingest(con: duckdb.DuckDBPyConnection) -> None:
    """The bookkeeping of ingests. Times that go on the wire are ISO text, as in ``runs``.

    A run that waits for an ingest keeps its ``request`` until it executes, so that it survives a restart.
    """
    con.execute("""
        ALTER TABLE runs ADD COLUMN after_ingest VARCHAR;
        ALTER TABLE runs ADD COLUMN request JSON;
        CREATE TABLE listing_state (
            entity_id VARCHAR PRIMARY KEY,
            symbol VARCHAR NOT NULL,
            name VARCHAR NOT NULL,
            exchange VARCHAR,
            etf BOOLEAN NOT NULL,
            first_day DATE NOT NULL,
            last_day DATE NOT NULL,
            absent_days INTEGER NOT NULL DEFAULT 0,
            first_absent_day DATE,
            gone BOOLEAN NOT NULL DEFAULT false
        );
        CREATE TABLE catalog_loads (
            seq BIGINT PRIMARY KEY,
            status VARCHAR NOT NULL,
            error VARCHAR,
            rows BIGINT NOT NULL DEFAULT 0
        );
        CREATE TABLE fetch_state (
            entity_id VARCHAR PRIMARY KEY,
            symbol VARCHAR NOT NULL,
            last_ingest VARCHAR,
            last_status VARCHAR,
            last_error VARCHAR,
            last_attempt_at TIMESTAMP,
            last_ok_at TIMESTAMP
        );
        CREATE SEQUENCE ingests_seq;
        CREATE TABLE ingests (
            n BIGINT NOT NULL DEFAULT nextval('ingests_seq'),
            ingest_id VARCHAR PRIMARY KEY,
            key VARCHAR NOT NULL UNIQUE,
            request JSON NOT NULL,
            backfill BOOLEAN NOT NULL,
            status VARCHAR NOT NULL,
            requested_at VARCHAR NOT NULL,
            started_at VARCHAR,
            finished_at VARCHAR
        );
        CREATE TABLE ingest_sources (
            ingest_id VARCHAR NOT NULL,
            source VARCHAR NOT NULL,
            status VARCHAR NOT NULL,
            started_at VARCHAR,
            finished_at VARCHAR,
            message VARCHAR,
            requested BIGINT NOT NULL DEFAULT 0,
            fetched BIGINT NOT NULL DEFAULT 0,
            failed BIGINT NOT NULL DEFAULT 0,
            rows BIGINT NOT NULL DEFAULT 0
        );
    """)


def _wide_windows(con: duckdb.DuckDBPyConnection) -> None:
    """When an asset's bars were last fetched with a window of a year or more."""
    con.execute("ALTER TABLE fetch_state ADD COLUMN last_wide_at TIMESTAMP")


def _companies(con: duckdb.DuckDBPyConnection) -> None:
    """Attributes that say which company an asset belongs to, aliases that count from a day on and can be undone, and
    the bookkeeping of what the SEC was asked about each company."""
    con.execute("CREATE TEMP TABLE old_attrs AS SELECT * FROM main.entity_attrs; DROP TABLE main.entity_attrs")
    con.execute("CREATE TEMP TABLE old_aliases AS SELECT * FROM main.aliases; DROP TABLE main.aliases")
    con.execute(f"""
        CREATE TABLE entity_attrs (
            entity_id VARCHAR NOT NULL,
            attr VARCHAR NOT NULL CHECK (attr IN (
                'ticker', 'name', 'sic', 'exchange', 'listed', 'delisted', 'delist_reason', 'cik', 'company')),
            value VARCHAR,
            valid_from DATE NOT NULL,
            valid_to DATE,
            known_at TIMESTAMP,
            known_basis VARCHAR NOT NULL CHECK (known_basis IN ('published', 'observed', 'backfilled')),
            recorded_at TIMESTAMP NOT NULL,
            src_seq BIGINT,
            CHECK ((known_at IS NULL) = (known_basis = 'backfilled'))
        );
        INSERT INTO entity_attrs BY NAME SELECT * FROM old_attrs;
        DROP TABLE old_attrs;
        CREATE TABLE aliases (
            n BIGINT PRIMARY KEY,
            old_id VARCHAR NOT NULL,
            new_id VARCHAR NOT NULL,
            decision VARCHAR NOT NULL CHECK (decision IN ('joined', 'undone', 'rejected')),
            since DATE,
            note VARCHAR,
            known_at TIMESTAMP NOT NULL,
            CHECK ((since IS NOT NULL) = (decision = 'joined'))
        );
        INSERT INTO aliases BY NAME {dated_aliases_sql("old_aliases")};
        DROP TABLE old_aliases;
        CREATE TABLE companies (
            company_id VARCHAR PRIMARY KEY,
            cik VARCHAR NOT NULL,
            first_filed DATE,
            submissions_on DATE,
            tried_on DATE,
            error VARCHAR,
            listed_name VARCHAR,
            listed_tickers VARCHAR,
            stale BOOLEAN NOT NULL DEFAULT false
        );
        CREATE TABLE company_filings (
            accession VARCHAR NOT NULL,
            company_id VARCHAR NOT NULL,
            form VARCHAR NOT NULL,
            filed_on DATE NOT NULL,
            state VARCHAR CHECK (state IN ('loaded', 'failed')),
            error VARCHAR,
            tried_on DATE,
            PRIMARY KEY (accession, company_id)
        );
        CREATE TABLE company_pages (
            name VARCHAR PRIMARY KEY,
            company_id VARCHAR NOT NULL,
            filing_count BIGINT,
            filing_to DATE,
            state VARCHAR CHECK (state IN ('loaded', 'failed')),
            tried_on DATE,
            error VARCHAR
        );
        CREATE TABLE sec_misses (
            url VARCHAR PRIMARY KEY,
            about VARCHAR NOT NULL,
            tries INTEGER NOT NULL,
            tried_on DATE NOT NULL,
            refused BOOLEAN NOT NULL,
            error VARCHAR NOT NULL
        );
        CREATE TABLE join_proposals (
            old_id VARCHAR NOT NULL,
            new_id VARCHAR NOT NULL,
            company_id VARCHAR NOT NULL,
            verdict VARCHAR NOT NULL CHECK (verdict IN ('proposed', 'unsure', 'withdrawn')),
            reason VARCHAR,
            old_symbol VARCHAR,
            old_name VARCHAR,
            new_symbol VARCHAR,
            new_name VARCHAR,
            left_on DATE,
            came_on DATE NOT NULL,
            old_close DOUBLE,
            old_close_on DATE,
            new_close DOUBLE,
            new_close_on DATE,
            split DOUBLE,
            found_at TIMESTAMP NOT NULL,
            src_seq BIGINT NOT NULL
        );
    """)


# Version N is the Nth entry.
MIGRATIONS: list[tuple[str, Callable[[duckdb.DuckDBPyConnection], None]]] = [
    ("owners", _owners),
    ("known time", _known_time),
    ("ingest", _ingest),
    ("wide windows", _wide_windows),
    ("companies", _companies),
]


def version_of(con: duckdb.DuckDBPyConnection) -> int:
    """The last migration applied; 0 for a new file and for a catalog from before migrations."""
    if not _columns(con, "catalog_migrations"):
        return 0
    return con.execute("SELECT coalesce(max(version), 0) FROM catalog_migrations").fetchone()[0]


def migrate(con: duckdb.DuckDBPyConnection) -> None:
    """Apply what is missing, each migration in one transaction with its ledger row."""
    for version, (name, apply) in enumerate(MIGRATIONS, start=1):
        if version <= version_of(con):
            continue
        con.begin()
        try:
            con.execute(
                "CREATE TABLE IF NOT EXISTS catalog_migrations "
                "(version INTEGER PRIMARY KEY, name VARCHAR NOT NULL, applied_at TIMESTAMP NOT NULL)"
            )
            apply(con)
            con.execute(
                "INSERT INTO catalog_migrations (version, name, applied_at) VALUES (?, ?, ?)",
                [version, name, datetime.now(UTC).replace(tzinfo=None)],
            )
            con.commit()
        except BaseException:
            con.rollback()
            raise


def _back_up(path: Path, version: int) -> Path:
    """Copy the closed catalog; a copy cut short keeps its ``.partial`` name."""
    directory = path.parent / "backups"
    directory.mkdir(exist_ok=True)
    target = directory / f"catalog-v{version}-{datetime.now(UTC):%Y%m%dT%H%M%S%fZ}.duckdb"
    partial = target.with_name(target.name + ".partial")
    with path.open("rb") as src, partial.open("xb") as dst:
        shutil.copyfileobj(src, dst)
        dst.flush()
        os.fsync(dst.fileno())
    partial.rename(target)
    return target


def open_catalog(path: Path) -> duckdb.DuckDBPyConnection:
    """The read-write connection to the catalog at ``path``, created or upgraded to this code's version."""
    con = duckdb.connect(str(path))
    try:
        version = version_of(con)
        if version > len(MIGRATIONS):
            raise RuntimeError(
                f"{path} is at catalog version {version}, newer than this code's {len(MIGRATIONS)}: "
                "run the newer service, or restore a copy from backups/."
            )
        holds_data = con.execute("SELECT count(*) FROM duckdb_tables()").fetchone()[0] > 0
        if version < len(MIGRATIONS) and holds_data:
            con.execute("CHECKPOINT")  # everything into the one file that is copied
            con.close()
            backup = _back_up(path, version)
            log.info("catalog at version %d copied to %s before migrating", version, backup)
            con = duckdb.connect(str(path))
        migrate(con)
        return con
    except BaseException:
        con.close()
        raise
