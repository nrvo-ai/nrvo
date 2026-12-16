import json
import os
import signal
import subprocess
import sys
from datetime import UTC, date, datetime, timedelta, timezone
from pathlib import Path

import pytest

from analysis.store.archive import Archive, ArchiveExists, Item, Member

DAY = date(2024, 1, 2)
SRC = Path(__file__).parent.parent / "src"


def python(code: str, *args: object) -> subprocess.Popen:
    """Another process with the service's code on its path."""
    return subprocess.Popen([sys.executable, "-c", code, *map(str, args)], env={**os.environ, "PYTHONPATH": str(SRC)})


def test_put_writes_the_bytes_and_a_commit_record(tmp_path):
    a = Archive(tmp_path)
    at = datetime(2024, 1, 2, 23, 30, 0, 123456, tzinfo=timezone(timedelta(hours=1)))
    item = a.put("nasdaq", DAY, "x.txt", b"abc", kind="listings", url="https://x.test/x", fetched_at=at, meta={"a": 1})
    assert (tmp_path / "raw" / "nasdaq" / "2024-01-02" / "x.txt").read_bytes() == b"abc"
    record = json.loads((tmp_path / "raw" / "_index" / "0000000001.json").read_text())
    assert record == {
        "seq": 1,
        "source": "nasdaq",
        "kind": "listings",
        "day": "2024-01-02",
        "name": "x.txt",
        "sha256": "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
        "size": 3,
        "fetchedAt": "2024-01-02T22:30:00.123Z",
        "url": "https://x.test/x",
        "meta": {"a": 1},
    }
    assert isinstance(item, Item) and a.items() == [item]
    assert a.read(item) == b"abc" and a.verify(item)
    assert list((tmp_path / "raw" / "_tmp").iterdir()) == []


def test_items_are_in_order_after_a_seq(tmp_path):
    a = Archive(tmp_path)
    assert a.items() == []
    put = [a.put("s", date(2024, 1, 9 - i), "x", b"%d" % i, kind="k") for i in range(3)]
    assert [i.seq for i in put] == [1, 2, 3]
    assert Archive(tmp_path).items() == put
    assert a.items(after_seq=2) == put[2:] and a.items(after_seq=3) == []


def test_put_refuses_overwrite(tmp_path):
    a = Archive(tmp_path)
    item = a.put("fred", DAY, "x.csv", b"abc", kind="k")
    for data in (b"other", b"abc"):
        with pytest.raises(ArchiveExists):
            a.put("fred", DAY, "x.csv", data, kind="k")
    assert a.read(item) == b"abc" and a.items() == [item]


@pytest.mark.parametrize("source", ["", "_index", "_tmp", "1x", "a/b", "..", "a\\b"])
def test_bad_sources_are_refused(tmp_path, source):
    with pytest.raises(ValueError):
        Archive(tmp_path).put(source, DAY, "x", b"", kind="k")


@pytest.mark.parametrize("name", ["", ".", "..", ".x", "_x", "a/b", "a\\b", "a\0b"])
def test_bad_names_are_refused(tmp_path, name):
    with pytest.raises(ValueError):
        Archive(tmp_path).put("s", DAY, name, b"", kind="k")


def test_put_file_copies_a_file(tmp_path):
    a = Archive(tmp_path / "data")
    big = tmp_path / "big.zip"
    big.write_bytes(b"0123456789" * 300_000)  # more than one chunk
    item = a.put_file("stooq", DAY, "big.zip", big, kind="bars")
    assert item.size == 3_000_000 and a.verify(item)
    assert a.path(item).read_bytes() == big.read_bytes()


def test_pack_keeps_bodies_and_their_origin(tmp_path):
    a = Archive(tmp_path)
    at = datetime(2024, 1, 2, 22, tzinfo=UTC)
    bodies = [
        Member("AAPL.json", b'{"a": 1}', "https://y.test/AAPL", at + timedelta(seconds=1), "AAPL", "e_a"),
        Member("odd.bin", bytes(range(256))),
    ]
    item = a.put_pack("yahoo", DAY, "p1.zip", iter(bodies), kind="bars", fetched_at=at, meta={"ingest": "i_1"})
    first = {
        "name": "AAPL.json",
        "url": "https://y.test/AAPL",
        "fetchedAt": "2024-01-02T22:00:01.000Z",
        "symbol": "AAPL",
        "entityId": "e_a",
    }
    second = {
        "name": "odd.bin",
        "url": None,
        "fetchedAt": "2024-01-02T22:00:00.000Z",
        "symbol": None,
        "entityId": None,
    }
    assert item.meta == {"ingest": "i_1", "members": [first, second]}
    (stored,) = a.items()
    assert list(a.members(stored)) == [
        ("AAPL.json", b'{"a": 1}', first),
        ("odd.bin", bytes(range(256)), second),
    ]
    with pytest.raises(ValueError, match="two pack members"):
        a.put_pack("yahoo", DAY, "p2.zip", [Member("a", b""), Member("a", b"")], kind="bars")
    with pytest.raises(ValueError, match="meta.members"):
        a.put_pack("yahoo", DAY, "p2.zip", [], kind="bars", meta={"members": []})
    assert a.items() == [item]


def test_verify_notices_changed_or_missing_bytes(tmp_path):
    a = Archive(tmp_path)
    item = a.put("s", DAY, "x", b"abc", kind="k")
    a.path(item).write_bytes(b"abd")
    assert not a.verify(item)
    a.path(item).unlink()
    with pytest.raises(FileNotFoundError):
        a.verify(item)


# A put killed after its bytes are in place and before its record.
KILLED_PUT = """
import os, signal, sys
from datetime import date
from analysis.store.archive import Archive
Archive._record = lambda self, item: os.kill(os.getpid(), signal.SIGKILL)
Archive(sys.argv[1]).put("s", date(2024, 1, 2), "x.txt", b"first", kind="k")
"""


def test_a_crash_before_the_record_leaves_ignored_bytes(tmp_path):
    a = Archive(tmp_path)
    assert python(KILLED_PUT, tmp_path).wait(30) == -signal.SIGKILL
    left = tmp_path / "raw" / "s" / "2024-01-02" / "x.txt"
    assert left.read_bytes() == b"first" and a.items() == []

    # Another item is not disturbed; a retry with other bytes goes beside the leftover, which stays.
    other = a.put("s", DAY, "y.txt", b"y", kind="k")
    retried = a.put("s", DAY, "x.txt", b"second", kind="k")
    assert (other.seq, retried.seq, retried.name) == (1, 2, "x.txt~2")
    assert a.read(retried) == b"second" and a.items() == [other, retried]
    assert left.read_bytes() == b"first"
    with pytest.raises(ArchiveExists):
        a.put("s", DAY, "x.txt", b"third", kind="k")


def test_a_retry_with_the_same_bytes_adopts_the_leftover(tmp_path):
    assert python(KILLED_PUT, tmp_path).wait(30) == -signal.SIGKILL
    a = Archive(tmp_path)
    item = a.put("s", DAY, "x.txt", b"first", kind="k")
    assert (item.seq, item.name) == (1, "x.txt") and a.verify(item)
    with pytest.raises(ArchiveExists):
        a.put("s", DAY, "x.txt", b"first", kind="k")


PUT_MANY = """
import sys, time
from datetime import date
from pathlib import Path
from analysis.store.archive import Archive
root, who = Path(sys.argv[1]), sys.argv[2]
(root / f"ready_{who}").touch()
while len(list(root.glob("ready_*"))) < 2:
    time.sleep(0.001)
for i in range(40):
    Archive(root).put("s", date(2024, 1, 2), f"{who}{i}", f"{who}{i}".encode(), kind="k")
"""


def test_two_processes_get_distinct_seqs(tmp_path):
    both = [python(PUT_MANY, tmp_path, who) for who in "ab"]
    assert [p.wait(60) for p in both] == [0, 0]
    a = Archive(tmp_path)
    items = a.items()
    assert [i.seq for i in items] == list(range(1, 81))
    assert {i.name for i in items} == {f"{who}{n}" for who in "ab" for n in range(40)}
    assert all(a.read(i) == i.name.encode() for i in items)


def test_a_taken_seq_is_stepped_over(tmp_path, monkeypatch):
    """The race above, made certain: another process records between this one's look and its link."""
    a = Archive(tmp_path)
    first = a.put("s", DAY, "x", b"x", kind="k")
    monkeypatch.setattr(a, "_seqs", lambda: [])
    second = a.put("s", DAY, "y", b"y", kind="k")
    monkeypatch.undo()
    assert second.seq == 2 and a.items() == [first, second]


def test_leftovers_of_a_crash_are_removed_once_they_are_old(tmp_path):
    archive = Archive(tmp_path)
    archive.put("nasdaq", DAY, "a", b"1", kind="k")
    old, young = (tmp_path / "raw" / "_tmp" / name for name in ("old", "young"))
    for path in (old, young):
        path.write_bytes(b"half")
    os.utime(old, (0, 0))
    archive.clean()
    assert [p.name for p in old.parent.iterdir()] == ["young"]
    assert len(archive.items()) == 1
