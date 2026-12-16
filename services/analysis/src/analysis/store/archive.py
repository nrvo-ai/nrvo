"""Raw archive: what a source returned, kept as received. Put once, never overwritten or deleted.

Bytes live at ``raw/<source>/<YYYY-MM-DD>/<name>``. A **commit record**, ``raw/_index/<seq:010d>.json``, makes
them an item: only recorded bytes exist for readers, and ``seq`` is the order of the whole archive, so every
store built from it can say which items it holds. Bytes are placed before their record, both by fsync and a
hard link (which refuses to overwrite), so a crash leaves at worst bytes without a record: ``items`` does not
list them and nothing deletes them. The record's link is also what makes a ``seq`` unique between processes.

Many small answers go in one **pack**: a zip whose members are the unmodified response bodies, described in
``meta["members"]``.
"""

import contextlib
import hashlib
import json
import os
import re
import time
import uuid
import zipfile
from collections.abc import Iterable, Iterator
from dataclasses import dataclass
from datetime import UTC, date, datetime
from pathlib import Path
from typing import BinaryIO

# Sources start with a letter: names starting with ``_`` are the archive's own (``_index``, ``_tmp``).
_SOURCE = re.compile(r"[A-Za-z][A-Za-z0-9_.-]*")
_RECORD = re.compile(r"\d{10}\.json")
_CHUNK = 1024 * 1024
_LEFTOVER_S = 3600  # no put takes this long
# Zip members carry no time of their own (it is in the record), so the same bodies give the same pack.
_ZIP_TIME = (1980, 1, 1, 0, 0, 0)


class ArchiveExists(Exception):
    """Raised when a put would archive a source, day and name a second time."""


@dataclass(frozen=True)
class Item:
    """The commit record of one archived file. ``fetched_at`` is aware UTC, in whole milliseconds."""

    seq: int
    source: str
    kind: str
    day: date
    name: str
    sha256: str
    size: int
    fetched_at: datetime
    url: str | None
    meta: dict


@dataclass(frozen=True)
class Member:
    """One response body of a pack, with where it came from and what it is about."""

    name: str
    data: bytes
    url: str | None = None
    fetched_at: datetime | None = None
    symbol: str | None = None
    entity_id: str | None = None


def _utc_ms(t: datetime | None) -> datetime:
    """``t`` (now when None; a naive time is UTC) as the record keeps it."""
    t = t or datetime.now(UTC)
    t = t.replace(tzinfo=UTC) if t.tzinfo is None else t.astimezone(UTC)
    return t.replace(microsecond=t.microsecond // 1000 * 1000)


def _iso(t: datetime) -> str:
    return t.isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _to_json(item: Item) -> bytes:
    record = {
        "seq": item.seq,
        "source": item.source,
        "kind": item.kind,
        "day": item.day.isoformat(),
        "name": item.name,
        "sha256": item.sha256,
        "size": item.size,
        "fetchedAt": _iso(item.fetched_at),
        "url": item.url,
        "meta": item.meta,
    }
    return json.dumps(record, ensure_ascii=False, allow_nan=False).encode()


def _from_json(data: bytes) -> Item:
    r = json.loads(data)
    return Item(
        seq=r["seq"],
        source=r["source"],
        kind=r["kind"],
        day=date.fromisoformat(r["day"]),
        name=r["name"],
        sha256=r["sha256"],
        size=r["size"],
        fetched_at=datetime.fromisoformat(r["fetchedAt"]),
        url=r["url"],
        meta=r["meta"],
    )


def _fsync_dir(path: Path) -> None:
    fd = os.open(path, os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def _make_dir(path: Path) -> None:
    """``mkdir -p`` that survives a power cut: each new directory's entry is synced in its parent."""
    if path.is_dir():
        return
    _make_dir(path.parent)
    path.mkdir(exist_ok=True)
    _fsync_dir(path.parent)


def _digest(path: Path) -> tuple[str, int]:
    sha, size = hashlib.sha256(), 0
    with path.open("rb") as f:
        while chunk := f.read(_CHUNK):
            sha.update(chunk)
            size += len(chunk)
    return sha.hexdigest(), size


class Archive:
    """The archive under ``<root>/raw``. Two puts of one source, day and name at the same time are the caller's
    to avoid; any other puts may run at once, in any process."""

    def __init__(self, root: Path):
        self.root = Path(root)
        self._raw = self.root / "raw"
        self._index = self._raw / "_index"
        self._tmp = self._raw / "_tmp"

    # -- writing -----------------------------------------------------------------------------

    def put(
        self,
        source: str,
        day: date,
        name: str,
        data: bytes,
        *,
        kind: str,
        url: str | None = None,
        fetched_at: datetime | None = None,
        meta: dict | None = None,
    ) -> Item:
        """Archive ``data``; ``ArchiveExists`` when that source, day and name already has an item.

        The item's ``name`` is the one asked for, unless a crashed put left other bytes there: those stay, and
        the item is ``<name>~2`` (then ``~3``, ...).
        """
        with self._temp(source, name) as tmp:
            with tmp.open("xb") as f:
                f.write(data)
                self._sync(f)
            return self._commit(tmp, source, day, name, kind, url, fetched_at, meta)

    def put_file(
        self,
        source: str,
        day: date,
        name: str,
        path: Path,
        *,
        kind: str,
        url: str | None = None,
        fetched_at: datetime | None = None,
        meta: dict | None = None,
    ) -> Item:
        """``put`` of a file on disk, copied in pieces: its size does not matter. The original is left alone."""
        with self._temp(source, name) as tmp:
            with Path(path).open("rb") as src, tmp.open("xb") as f:
                while chunk := src.read(_CHUNK):
                    f.write(chunk)
                self._sync(f)
            return self._commit(tmp, source, day, name, kind, url, fetched_at, meta)

    def put_pack(
        self,
        source: str,
        day: date,
        name: str,
        members: Iterable[Member],
        *,
        kind: str,
        url: str | None = None,
        fetched_at: datetime | None = None,
        meta: dict | None = None,
    ) -> Item:
        """Archive many bodies as one zip. ``meta["members"]`` is the archive's: one entry per member, in order."""
        if meta and "members" in meta:
            raise ValueError("meta.members is written by put_pack")
        fetched_at = _utc_ms(fetched_at)
        listed: list[dict] = []
        names: set[str] = set()
        with self._temp(source, name) as tmp:
            with tmp.open("xb") as f:
                with zipfile.ZipFile(f, "w", zipfile.ZIP_DEFLATED) as z:
                    for m in members:
                        if m.name in names:
                            raise ValueError(f"two pack members are named {m.name!r}")
                        names.add(m.name)
                        z.writestr(zipfile.ZipInfo(m.name, _ZIP_TIME), m.data, zipfile.ZIP_DEFLATED)
                        listed.append(
                            {
                                "name": m.name,
                                "url": m.url,
                                "fetchedAt": _iso(_utc_ms(m.fetched_at) if m.fetched_at else fetched_at),
                                "symbol": m.symbol,
                                "entityId": m.entity_id,
                            }
                        )
                self._sync(f)
            return self._commit(tmp, source, day, name, kind, url, fetched_at, {**(meta or {}), "members": listed})

    @contextlib.contextmanager
    def _temp(self, source: str, name: str) -> Iterator[Path]:
        """A free path in ``raw/_tmp`` (same file system, so it can be linked into place), removed on exit."""
        if not _SOURCE.fullmatch(source):
            raise ValueError(f"bad archive source: {source!r}")
        if not name or name[0] in "._" or any(c in name for c in "/\\\0"):
            raise ValueError(f"bad archive name: {name!r}")
        _make_dir(self._tmp)
        tmp = self._tmp / uuid.uuid4().hex
        try:
            yield tmp
        finally:
            tmp.unlink(missing_ok=True)

    @staticmethod
    def _sync(f: BinaryIO) -> None:
        f.flush()
        os.fsync(f.fileno())

    def _commit(
        self,
        tmp: Path,
        source: str,
        day: date,
        name: str,
        kind: str,
        url: str | None,
        fetched_at: datetime | None,
        meta: dict | None,
    ) -> Item:
        sha, size = _digest(tmp)
        placed = self._place(tmp, source, day, name, sha)
        return self._record(Item(0, source, kind, day, placed, sha, size, _utc_ms(fetched_at), url, meta or {}))

    def _place(self, tmp: Path, source: str, day: date, name: str, sha: str) -> str:
        """Link the synced bytes to their place; returns the name they got."""
        directory = self._raw / source / day.isoformat()
        _make_dir(directory)
        recorded: set[str] | None = None
        candidate, n = name, 1
        while True:
            path = directory / candidate
            try:
                os.link(tmp, path)
                _fsync_dir(directory)
                return candidate
            except FileExistsError:
                if recorded is None:
                    recorded = {i.name for i in self.items() if (i.source, i.day) == (source, day)}
                if candidate in recorded:
                    raise ArchiveExists(str(path)) from None
                # Bytes of a put that died before its record: the same ones are adopted, others are kept as
                # they are and stepped over, so a crash never blocks the retry.
                if _digest(path)[0] == sha:
                    _fsync_dir(directory)
                    return candidate
            n += 1
            candidate = f"{name}~{n}"

    def _record(self, item: Item) -> Item:
        """Write the commit record under the next free ``seq``; another process may take one first."""
        _make_dir(self._index)
        seq = self.last_seq() + 1
        while True:
            item = Item(**{**vars(item), "seq": seq})
            tmp = self._tmp / uuid.uuid4().hex
            try:
                with tmp.open("xb") as f:
                    f.write(_to_json(item))
                    self._sync(f)
                os.link(tmp, self._index / f"{seq:010d}.json")
                _fsync_dir(self._index)
                return item
            except FileExistsError:
                seq += 1
            finally:
                tmp.unlink(missing_ok=True)

    def clean(self) -> None:
        """Remove what crashed puts left in ``raw/_tmp``. A put of another process may be under way: only old files."""
        if self._tmp.is_dir():
            for path in self._tmp.iterdir():
                with contextlib.suppress(FileNotFoundError):  # that put has just ended
                    if time.time() - path.stat().st_mtime > _LEFTOVER_S:
                        path.unlink()

    # -- reading -----------------------------------------------------------------------------

    def last_seq(self) -> int:
        """The ``seq`` of the newest item; 0 without any."""
        return max(self._seqs(), default=0)

    def _seqs(self) -> list[int]:
        if not self._index.is_dir():
            return []
        return sorted(int(n[:10]) for n in os.listdir(self._index) if _RECORD.fullmatch(n))

    def items(self, after_seq: int = 0) -> list[Item]:
        """The records with a ``seq`` above ``after_seq``, in order."""
        return [_from_json((self._index / f"{s:010d}.json").read_bytes()) for s in self._seqs() if s > after_seq]

    def path(self, item: Item) -> Path:
        """Where the item's bytes are: read only, for files too large for ``read``."""
        return self._raw / item.source / item.day.isoformat() / item.name

    def read(self, item: Item) -> bytes:
        return self.path(item).read_bytes()

    def members(self, item: Item) -> Iterator[tuple[str, bytes, dict]]:
        """``(name, body, its entry of meta.members)`` for each member of a pack, in the order they were put."""
        with zipfile.ZipFile(self.path(item)) as z:
            for m in item.meta["members"]:
                yield m["name"], z.read(m["name"]), m

    def verify(self, item: Item) -> bool:
        """Whether the bytes on disk are still the ones recorded; an ``OSError`` when they cannot be read."""
        return _digest(self.path(item)) == (item.sha256, item.size)
