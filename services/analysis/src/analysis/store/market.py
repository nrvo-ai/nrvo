"""Market store: bars, corporate actions and driver values, as sealed DuckDB files built from the raw archive.

``market/g<seq:010d>-v<VERSION>.duckdb`` is a **generation**: everything up to archive item ``seq``, never written
again. DuckDB refuses to open a file for writing while the same process has it attached for reading, so the writer never
opens a generation: it copies the latest one to ``.build.duckdb``, changes that, and renames it into place once it is
whole and on disk. A crash leaves at worst a build file, which the next writer removes. Readers keep the file they
opened; the newest two generations stay, so a reader that has just looked one up can still open it.

A file of another ``VERSION``, or with none in its name, counts as none: the loader then builds the store again from
the archive, which the service does at its start, and the first file of this version replaces the others.

All tables are append-only and every row names the archive item it came from (``src_seq``): a reader that keeps to
``src_seq <= n`` gets the same rows from every later generation. The SQL at the end of this file does that, and says
what was known by a day; every reader goes through it.
"""

import contextlib
import os
import re
import shutil
import threading
from collections.abc import Iterator
from dataclasses import dataclass
from datetime import date
from pathlib import Path

import duckdb

# Raise it with every change of the tables below, or of what the loader makes of the same archive.
VERSION = 2
_GENERATION = re.compile(rf"g(\d{{10}})-v{VERSION}\.duckdb")
_KEPT = 2
_CUTTING = threading.Lock()  # one cut at a time, whoever asks

# No keys or indexes: they would cost more space than the rows. The loader keeps the rows unique.
MARKET_DDL: dict[str, str] = {
    # The first version of each bar, raw (as traded), public on its own date.
    "bars": """CREATE TABLE bars (
        entity_id VARCHAR NOT NULL, date DATE NOT NULL,
        open DOUBLE, high DOUBLE, low DOUBLE, close DOUBLE NOT NULL, volume BIGINT,
        src_seq BIGINT NOT NULL)""",
    # Later versions, whole rows. The latest is the one with the greatest (known_on, src_seq).
    "bar_revisions": """CREATE TABLE bar_revisions (
        entity_id VARCHAR NOT NULL, date DATE NOT NULL,
        open DOUBLE, high DOUBLE, low DOUBLE, close DOUBLE NOT NULL, volume BIGINT,
        known_on DATE NOT NULL, src_seq BIGINT NOT NULL)""",
    # Versions by (entity_id, ex_date, kind), the latest as above; a voided one says there was no such action.
    "corporate_actions": """CREATE TABLE corporate_actions (
        entity_id VARCHAR NOT NULL, ex_date DATE NOT NULL, kind VARCHAR NOT NULL CHECK (kind IN ('split', 'dividend')),
        ratio DOUBLE, amount DOUBLE, voided BOOLEAN NOT NULL,
        known_on DATE NOT NULL, src_seq BIGINT NOT NULL)""",
    # Stored actions that an answer over their day did not list (missing), and that were listed again (not missing).
    # A new row when that changes, the latest src_seq holds. Reads take a missing one as valid until it is voided.
    "action_doubts": """CREATE TABLE action_doubts (
        entity_id VARCHAR NOT NULL, ex_date DATE NOT NULL, kind VARCHAR NOT NULL, missing BOOLEAN NOT NULL,
        known_on DATE NOT NULL, src_seq BIGINT NOT NULL)""",
    # Whole vintages: the rows of one src_seq are one release.
    "driver_values": """CREATE TABLE driver_values (
        entity_id VARCHAR NOT NULL, date DATE NOT NULL, value DOUBLE NOT NULL,
        known_on DATE NOT NULL, known_basis VARCHAR NOT NULL, src_seq BIGINT NOT NULL)""",
    # What the source says about an asset's series; a new row when it changes, the latest src_seq holds.
    "series": """CREATE TABLE series (
        entity_id VARCHAR NOT NULL, symbol VARCHAR NOT NULL, source_symbol VARCHAR NOT NULL, currency VARCHAR,
        first_trade_date DATE, known_on DATE NOT NULL, src_seq BIGINT NOT NULL)""",
    # The ledger: every archive item up to the generation's seq. status as in ingest/load.py.
    "loads": """CREATE TABLE loads (
        seq BIGINT NOT NULL, status VARCHAR NOT NULL, error VARCHAR, rows BIGINT NOT NULL)""",
}


def create_market_tables(con: duckdb.DuckDBPyConnection) -> None:
    for ddl in MARKET_DDL.values():
        con.execute(ddl)


@dataclass(frozen=True)
class Generation:
    """A sealed market file. Open it READ_ONLY; ``seq`` is the last archive item it holds."""

    path: Path
    seq: int


class MarketStore:
    """The generations under ``<data_dir>/market``. One process writes; any may read."""

    def __init__(self, data_dir: Path):
        self.directory = Path(data_dir) / "market"
        self._build = self.directory / ".build.duckdb"
        self._cuts = self.directory / "cut"
        self._lock = threading.Lock()

    def _generations(self) -> list[Generation]:
        """Oldest first."""
        try:
            found = [(m, p) for p in self.directory.iterdir() if (m := _GENERATION.fullmatch(p.name))]
        except FileNotFoundError:  # none yet
            return []
        return sorted((Generation(p, int(m[1])) for m, p in found), key=lambda g: g.seq)

    def _file(self, seq: int) -> Path:
        return self.directory / f"g{seq:010d}-v{VERSION}.duckdb"

    def current(self) -> Generation | None:
        return max(self._generations(), key=lambda g: g.seq, default=None)

    def bar_days(self, id: str) -> list[date]:
        """The days on which an id has a bar, in order."""
        current = self.current()
        if current is None:
            return []
        with duckdb.connect(":memory:") as con:
            quoted = str(current.path).replace("'", "''")
            con.execute(f"ATTACH '{quoted}' AS {ATTACHED} (READ_ONLY)")
            rows = con.execute(f"SELECT date FROM {ATTACHED}.bars WHERE entity_id = ? ORDER BY date", [id]).fetchall()
        return [day for (day,) in rows]

    @contextlib.contextmanager
    def writer(self, seq: int, fresh: bool = False) -> Iterator[duckdb.DuckDBPyConnection]:
        """A connection to a copy of the latest generation, published as generation ``seq`` when the block ends.

        ``fresh`` starts from empty tables instead, for a rebuild: what it publishes replaces every generation there is.
        If the block raises, nothing is published. Do not keep the connection or a cursor of it after the block.
        """
        with self._lock:
            latest = None if fresh else self.current()
            if latest and seq <= latest.seq:
                raise ValueError(f"generation {seq} is not after the current one, {latest.seq}")
            self.directory.mkdir(parents=True, exist_ok=True)
            self._remove_build()
            try:
                if latest:
                    shutil.copyfile(latest.path, self._build)  # not its mode: the copy must be writable
                con = duckdb.connect(str(self._build))
                try:
                    if not latest:
                        create_market_tables(con)
                    yield con
                    con.execute("CHECKPOINT")
                finally:
                    con.close()
                self._publish(seq, fresh)
            finally:
                self._remove_build()

    def exact(self, seq: int) -> Path | None:
        """A file that holds the items up to ``seq`` and nothing later, to let foreign SQL near it: the generation
        ``seq`` itself, else a copy of the current one cut there, made when it is first asked for. None when the store
        does not reach ``seq``. Like a generation it can be replaced at any time."""
        own = self._file(seq)
        if own.exists():
            return own
        with _CUTTING:
            current = self.current()
            if current is None or current.seq < seq:
                return None
            cut = self._cuts / f"{seq}-v{VERSION}.duckdb"
            if cut.exists():
                os.utime(cut)
                return cut
            self._cuts.mkdir(exist_ok=True)
            others = sorted(self._cuts.glob("*.duckdb"), key=lambda p: p.stat().st_mtime)
            for old in [*self._cuts.glob(".*"), *others[: len(others) + 1 - _KEPT]]:
                _remove(old)
            build = self._cuts / ".build"
            with duckdb.connect(str(build)) as con:
                con.execute("SET memory_limit = '1GB'")
                con.execute("SET threads = 2")
                quoted = str(current.path).replace("'", "''")
                con.execute(f"ATTACH '{quoted}' AS {ATTACHED} (READ_ONLY)")
                create_market_tables(con)
                for table in MARKET_DDL:
                    column = "seq" if table == "loads" else "src_seq"
                    con.execute(f"INSERT INTO {table} SELECT * FROM {ATTACHED}.{table} WHERE {column} <= {int(seq)}")
            os.rename(build, cut)
            return cut

    def _publish(self, seq: int, fresh: bool) -> None:
        wal = self._build.with_name(self._build.name + ".wal")
        if wal.exists() and wal.stat().st_size:
            raise RuntimeError(f"{wal} is not empty after the checkpoint: the build file is not whole")
        os.chmod(self._build, 0o444)
        _fsync(self._build)
        os.rename(self._build, self._file(seq))
        _fsync(self.directory)
        others = [g for g in self._generations() if g.seq != seq]
        for old in others if fresh else others[: 1 - _KEPT]:
            old.path.unlink()
        kept = {g.path for g in self._generations()}
        for old in set(self.directory.glob("g*.duckdb")) - kept:  # of another version
            old.unlink()
        if fresh:
            shutil.rmtree(self._cuts, ignore_errors=True)

    def _remove_build(self) -> None:
        """The build file with its log: DuckDB would replay a log left by a crash into the next copy."""
        for path in self.directory.glob(self._build.name + "*"):
            _remove(path)


def _remove(path: Path) -> None:
    if path.is_dir():
        shutil.rmtree(path)  # what DuckDB spilled to disk
    else:
        path.unlink()


def _fsync(path: Path) -> None:
    fd = os.open(path, os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


# -- reading a generation --------------------------------------------------------------------

# Volumes are read in round lots and to three significant digits. A later reverse split leaves the source with less
# exact old volumes; with the same few digits for everyone they do not stand out.
_LOTS = """CASE WHEN volume > 0 THEN greatest(100, round(volume, -greatest(2, floor(log10(volume)) - 2)::INTEGER))
    ELSE volume END::BIGINT AS volume"""

# A reader attaches a generation under this name. Its tables can hold rows of later ingests than a run may see, so our
# own SQL reads them only through what is below, which cuts them at the run's archive item. Foreign SQL gets an
# ``exact`` file: there is always one more way to name a table, or to ask for its statistics.
ATTACHED = "mkt_file"
_VALUES = ("open", "high", "low", "close", "volume")


def attach_empty(con: duckdb.DuckDBPyConnection) -> None:
    """In place of a generation, for a run without market data: the same tables with no rows."""
    con.execute(f"ATTACH ':memory:' AS {ATTACHED}")
    con.execute(f"USE {ATTACHED}")
    create_market_tables(con)
    con.execute("USE memory")


def create_views(con: duckdb.DuckDBPyConnection, seq: int | None) -> None:
    """The schema ``mkt`` of the in-memory database: the attached tables as a run at archive item ``seq`` sees them.

    ``mkt.bars`` is the latest version of each bar. ``mkt.bar_revisions`` has every version of the bars that were ever
    corrected, the first one too: without it nothing would say what was known before the correction.
    """
    cut = -1 if seq is None else int(seq)
    values = ", ".join(_VALUES)
    later = f"SELECT * REPLACE ({_LOTS}) FROM {ATTACHED}.bar_revisions WHERE src_seq <= {cut}"
    con.execute("CREATE SCHEMA mkt")
    con.execute(f"CREATE VIEW mkt.bars AS {known_bars_sql(cut)}")
    con.execute(f"""
        CREATE VIEW mkt.bar_revisions AS
        SELECT entity_id, date, {values}, date AS known_on, src_seq
        FROM ({first_bars_sql(cut)}) SEMI JOIN ({later}) USING (entity_id, date)
        UNION ALL SELECT entity_id, date, {values}, known_on, src_seq FROM ({later})
    """)
    for table in ("corporate_actions", "driver_values", "series"):
        con.execute(f"CREATE VIEW mkt.{table} AS SELECT * FROM {ATTACHED}.{table} WHERE src_seq <= {cut}")


# What was known by the end of ``day``, of the archive items up to ``seq``. The one rule of every read.


def first_bars_sql(seq: int, day: date | None = None) -> str:
    """The bars as first downloaded: enough to say on which days an asset traded. A bar is public on its own date,
    whenever we downloaded it."""
    return f"SELECT * REPLACE ({_LOTS}) FROM {ATTACHED}.bars WHERE src_seq <= {int(seq)}{_until('date', day)}"


def known_bars_sql(seq: int, day: date | None = None) -> str:
    """One row per entity and date: the latest version known by ``day`` (of all without one), and since when it was.

    Corrections are few, so only they are ranked and then joined to the bars; ranking every bar would take a sort of
    the whole table.
    """
    # Whole rows: a value that a correction has as NULL is NULL.
    values = ", ".join(f"CASE WHEN r.entity_id IS NULL THEN b.{c} ELSE r.{c} END AS {c}" for c in _VALUES)
    return f"""
        SELECT b.entity_id, b.date, {values}, coalesce(r.known_on, b.date) AS known_on,
            coalesce(r.src_seq, b.src_seq) AS src_seq
        FROM ({first_bars_sql(seq, day)}) b LEFT JOIN (
            SELECT * REPLACE ({_LOTS}) FROM {ATTACHED}.bar_revisions
            WHERE src_seq <= {int(seq)}{_until("known_on", day)}
            QUALIFY row_number() OVER (PARTITION BY entity_id, date ORDER BY known_on DESC, src_seq DESC) = 1
        ) r ON r.entity_id = b.entity_id AND r.date = b.date
    """


def known_actions_sql(seq: int, day: date) -> str:
    """Splits and dividends with an ex-date by ``day``, each in the latest version known by then; not voided ones."""
    return f"""
        SELECT * EXCLUDE (voided) FROM (
            SELECT * FROM {ATTACHED}.corporate_actions
            WHERE src_seq <= {int(seq)}{_until("known_on", day)}{_until("ex_date", day)}
            QUALIFY row_number() OVER (
                PARTITION BY entity_id, ex_date, kind ORDER BY known_on DESC, src_seq DESC) = 1
        ) WHERE NOT voided
    """


def doubted_actions_sql(seq: int, day: date) -> str:
    """Of ``known_actions_sql``, those that the last answer over their day did not list."""
    return f"""
        SELECT a.* FROM ({known_actions_sql(seq, day)}) a SEMI JOIN (
            SELECT * FROM {ATTACHED}.action_doubts WHERE src_seq <= {int(seq)}{_until("known_on", day)}
            QUALIFY row_number() OVER (PARTITION BY entity_id, ex_date, kind ORDER BY src_seq DESC) = 1 AND missing
        ) d ON d.entity_id = a.entity_id AND d.ex_date = a.ex_date AND d.kind = a.kind
    """


def known_drivers_sql(seq: int, day: date, masked: bool = False) -> str:
    """The latest release of each driver known by ``day``, whole: values of two releases never mix.

    ``masked`` leaves out backfilled ones, as for entity attributes.
    """
    dated = " AND known_basis <> 'backfilled'" if masked else ""
    return f"""
        SELECT * FROM {ATTACHED}.driver_values
        WHERE src_seq <= {int(seq)}{_until("known_on", day)}{_until("date", day)}{dated}
        QUALIFY dense_rank() OVER (PARTITION BY entity_id ORDER BY known_on DESC, src_seq DESC) = 1
    """


def _until(column: str, day: date | None) -> str:
    return "" if day is None else f" AND {column} <= DATE '{day.isoformat()}'"
