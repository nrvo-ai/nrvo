"""What every loader of archive items shares: what became of an item, and how entities get their ids."""

import hashlib
from base64 import b32encode
from collections.abc import Sequence
from dataclasses import dataclass
from datetime import UTC, date, datetime

import duckdb

from ..store.archive import Item


@dataclass(frozen=True)
class Rejected:
    """One answer of a pack that was not loaded."""

    symbol: str | None
    entity_id: str | None
    reason: str


@dataclass(frozen=True)
class Outcome:
    """One item in one store."""

    status: str
    error: str | None = None
    rows: int = 0
    rejected: tuple[Rejected, ...] = ()


def pack_outcome(size: int, rejected: Sequence[Rejected], rows: int) -> Outcome:
    """A pack of ``size`` answers: ``partial`` when some were rejected, ``failed`` when all were."""
    if not rejected:
        return Outcome("loaded", rows=rows)
    error = "; ".join(f"{r.symbol}: {r.reason}" for r in rejected)
    return Outcome("failed" if len(rejected) == size else "partial", error, rows, tuple(rejected))


def stable_id(*parts: str) -> str:
    """An entity id made from what the entity is, so that a rebuild gives the same one."""
    digest = hashlib.sha256("|".join(parts).encode()).digest()
    return "e_" + b32encode(digest).decode().lower()[:16]


def naive(t: datetime) -> datetime:
    """``t`` as the catalog's TIMESTAMPs hold it (UTC)."""
    return t.astimezone(UTC).replace(tzinfo=None)


def utc_day(t: datetime) -> date:
    return t.astimezone(UTC).date()


def add_entities(con: duckdb.DuckDBPyConnection, kind: str, ids: Sequence[str], item: Item) -> None:
    """Make sure the entities exist. After a rebuild they do; from ``raw/`` alone even the adopted ones do not."""
    con.execute(
        "INSERT INTO entities (id, kind, created_at) SELECT unnest(?::VARCHAR[]), ?, ? ON CONFLICT DO NOTHING",
        [list(ids), kind, naive(item.fetched_at)],
    )
