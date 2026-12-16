import os
import stat
import subprocess
import sys
from pathlib import Path

import duckdb
import pytest

from analysis.store.market import MARKET_DDL, VERSION, MarketStore

SRC = Path(__file__).parent.parent / "src"


def add(con, seq):
    con.execute("INSERT INTO loads VALUES (?, 'loaded', NULL, 0)", [seq])


def seqs(path):
    with duckdb.connect(str(path), read_only=True) as con:
        return [r[0] for r in con.execute("SELECT seq FROM loads ORDER BY seq").fetchall()]


def files(store):
    return sorted(p.name for p in store.directory.iterdir())


def name(seq):
    return f"g{seq:010d}-v{VERSION}.duckdb"


@pytest.fixture
def store(tmp_path):
    return MarketStore(tmp_path)


def test_publishes_sealed_generations_and_keeps_two(store):
    assert store.current() is None
    for seq in (3, 4, 10):
        with store.writer(seq) as con:
            add(con, seq)
    current = store.current()
    assert (current.seq, current.path.name) == (10, name(10))
    assert files(store) == [name(4), name(10)]
    assert stat.S_IMODE(current.path.stat().st_mode) == 0o444
    assert seqs(current.path) == [3, 4, 10]
    with duckdb.connect(str(current.path), read_only=True) as con:
        assert {r[0] for r in con.execute("SHOW TABLES").fetchall()} == set(MARKET_DDL)


def test_a_failure_publishes_nothing(store):
    with store.writer(1) as con:
        add(con, 1)
    before = store.current().path.read_bytes()
    with pytest.raises(RuntimeError, match="stop"):
        with store.writer(2) as con:
            add(con, 2)
            raise RuntimeError("stop")
    assert files(store) == [name(1)]
    assert store.current().path.read_bytes() == before
    with pytest.raises(ValueError, match="not after"):
        with store.writer(1):
            pass


def test_a_killed_writer_leaves_the_current_generation(store):
    with store.writer(1) as con:
        add(con, 1)
    before = store.current().path.read_bytes()
    script = f"""
import os, sys
sys.path.insert(0, {str(SRC)!r})
from analysis.store.market import MarketStore
with MarketStore({str(store.directory.parent)!r}).writer(2) as con:
    con.execute("INSERT INTO loads VALUES (99, 'loaded', NULL, 0)")
    os._exit(9)
"""
    assert subprocess.run([sys.executable, "-c", script]).returncode == 9
    assert ".build.duckdb.wal" in files(store)  # a log that must not be replayed into the next copy
    assert store.current().seq == 1
    assert store.current().path.read_bytes() == before
    with store.writer(2) as con:
        add(con, 2)
    assert files(store) == [name(1), name(2)]
    assert seqs(store.current().path) == [1, 2]


def test_a_crash_before_the_rename_publishes_nothing(store, monkeypatch):
    def rename(*_):
        raise OSError("no")

    with monkeypatch.context() as m:
        m.setattr(os, "rename", rename)
        with pytest.raises(OSError):
            with store.writer(1) as con:
                add(con, 1)
    assert store.current() is None
    with store.writer(1) as con:
        add(con, 1)
    assert seqs(store.current().path) == [1]


def test_readers_keep_their_generation(store):
    with store.writer(1) as con:
        add(con, 1)
    direct = duckdb.connect(str(store.current().path), read_only=True)
    attached = duckdb.connect()
    attached.execute(f"ATTACH '{store.current().path}' AS mkt (READ_ONLY)")
    for seq in (2, 3, 4):  # the one they hold is removed on the way
        with store.writer(seq) as con:
            add(con, seq)
    assert not (store.directory / name(1)).exists()
    assert direct.execute("SELECT count(*) FROM loads").fetchone() == (1,)
    assert attached.execute("SELECT count(*) FROM mkt.loads").fetchone() == (1,)
    attached.execute(f"ATTACH '{store.current().path}' AS newer (READ_ONLY)")
    assert attached.execute("SELECT count(*) FROM newer.loads").fetchone() == (4,)
    direct.close()
    attached.close()


def test_a_fresh_generation_replaces_every_other_once_it_is_whole(store):
    for seq in (4, 5):
        with store.writer(seq) as con:
            add(con, seq)
    with pytest.raises(RuntimeError), store.writer(5, fresh=True) as con:
        raise RuntimeError
    assert seqs(store.current().path) == [4, 5]
    with store.writer(5, fresh=True) as con:
        add(con, 3)
    assert seqs(store.current().path) == [3]
    assert len(list(store.directory.iterdir())) == 1
    with store.writer(2, fresh=True) as con:
        add(con, 2)
    assert store.current().seq == 2


def test_a_crashed_cut_does_not_block_the_next_one(store):
    for seq in (1, 2, 3):
        with store.writer(seq) as con:
            add(con, seq)
    left = store.directory / "cut" / ".build.tmp"
    left.mkdir(parents=True)
    (left / "duckdb_temp_storage-0.tmp").write_bytes(b"x")
    (store.directory / "cut" / ".build.wal").write_bytes(b"x")
    assert seqs(store.exact(1)) == [1]
    assert not left.exists()
