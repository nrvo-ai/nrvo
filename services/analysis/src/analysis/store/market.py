"""Market store: bars, corporate actions and driver values, as sealed DuckDB files built from the raw archive.

``market/g<seq:010d>.duckdb`` is a **generation**: everything up to archive item ``seq``, never written again. DuckDB
refuses to open a file for writing while the same process has it attached for reading, so the writer never opens a
generation: it copies the latest one to ``.build.duckdb``, changes that, and renames it into place once it is whole
and on disk. A crash leaves at worst a build file, which the next writer removes. Readers keep the file they opened;
the newest two generations stay, so a reader that has just looked one up can still open it.

All tables are append-only and every row names the archive item it came from (``src_seq``): a reader that keeps to
``src_seq <= n`` gets the same rows from every later generation.
"""

import contextlib
import os
import re
import shutil
import threading
from collections.abc import Iterator
from dataclasses import dataclass
from pathlib import Path

import duckdb

_GENERATION = re.compile(r"g(\d{10})\.duckdb")
_KEPT = 2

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
    # Whole vintages: the rows of one src_seq are one release.
    "driver_values": """CREATE TABLE driver_values (
        entity_id VARCHAR NOT NULL, date DATE NOT NULL, value DOUBLE NOT NULL,
        known_on DATE NOT NULL, known_basis VARCHAR NOT NULL, src_seq BIGINT NOT NULL)""",
    # What the source says about an asset's series; a new row when it changes, the latest src_seq holds.
    "series": """CREATE TABLE series (
        entity_id VARCHAR NOT NULL, symbol VARCHAR NOT NULL, source_symbol VARCHAR NOT NULL, currency VARCHAR,
        first_trade_date DATE, src_seq BIGINT NOT NULL)""",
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
        self._lock = threading.Lock()

    def _generations(self) -> list[Generation]:
        """Oldest first."""
        if not self.directory.is_dir():
            return []
        found = [(m, p) for p in self.directory.iterdir() if (m := _GENERATION.fullmatch(p.name))]
        return sorted((Generation(p, int(m[1])) for m, p in found), key=lambda g: g.seq)

    def current(self) -> Generation | None:
        return max(self._generations(), key=lambda g: g.seq, default=None)

    @contextlib.contextmanager
    def writer(self, seq: int) -> Iterator[duckdb.DuckDBPyConnection]:
        """A connection to a copy of the latest generation, published as generation ``seq`` when the block ends.

        If the block raises, nothing is published. Do not keep the connection or a cursor of it after the block.
        """
        with self._lock:
            latest = self.current()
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
                self._publish(seq)
            finally:
                self._remove_build()

    def _publish(self, seq: int) -> None:
        wal = self._build.with_name(self._build.name + ".wal")
        if wal.exists() and wal.stat().st_size:
            raise RuntimeError(f"{wal} is not empty after the checkpoint: the build file is not whole")
        os.chmod(self._build, 0o444)
        _fsync(self._build)
        os.rename(self._build, self.directory / f"g{seq:010d}.duckdb")
        _fsync(self.directory)
        for old in self._generations()[:-_KEPT]:
            old.path.unlink()

    def _remove_build(self) -> None:
        """The build file with its log: DuckDB would replay a log left by a crash into the next copy."""
        for path in self.directory.glob(self._build.name + "*"):
            if path.is_dir():
                shutil.rmtree(path)  # what DuckDB spilled to disk
            else:
                path.unlink()

    def clear(self) -> None:
        """Remove every generation, for a rebuild from the archive."""
        with self._lock:
            if self.directory.is_dir():
                shutil.rmtree(self.directory)


def _fsync(path: Path) -> None:
    fd = os.open(path, os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)
