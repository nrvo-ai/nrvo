"""Catalog: reference entities with dated attributes, and aliases.

Ids are the service's own (``e_`` + 16 base32 chars), permanent and never a ticker. Rows of
``entities`` are never deleted, so an id is never reused; a merged entity is marked through
``aliases`` instead. Attributes are bitemporal: ``valid_from``/``valid_to`` (``valid_to`` exclusive,
NULL = open) say when a value held, ``known_at`` when the catalog learned it.

One read-write DuckDB connection per file per process: ATTACH of an already-open file from another
connection fails. Later tasks (the runs table, a READ_ONLY ``cat`` attach in a run file) therefore get
``Catalog.cursor()``, a cursor on this same connection, rather than reopening the file. Writes are
serialized behind a lock.
"""

import re
import secrets
import threading
from dataclasses import dataclass
from datetime import UTC, date, datetime
from pathlib import Path

import duckdb

KINDS = ("asset", "company", "sector", "driver", "filing")
ATTRS = ("ticker", "name", "sic", "exchange", "listed", "delisted", "delist_reason")
_ALPHABET = "abcdefghijklmnopqrstuvwxyz234567"
_ID = re.compile(r"e_[a-z2-7]{16}")

CATALOG_DDL = f"""
CREATE TABLE IF NOT EXISTS entities (
    id VARCHAR PRIMARY KEY,
    kind VARCHAR NOT NULL CHECK (kind IN ({", ".join(repr(k) for k in KINDS)})),
    created_at TIMESTAMP NOT NULL
);
CREATE TABLE IF NOT EXISTS entity_attrs (
    entity_id VARCHAR NOT NULL,
    attr VARCHAR NOT NULL CHECK (attr IN ({", ".join(repr(a) for a in ATTRS)})),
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
"""
_SCHEMA = (
    CATALOG_DDL
    + """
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
)


def valid_attrs_sql(schema: str | None = None) -> str:
    """SQL for the value of each attr valid on the day ``$1``: the latest valid_from, then the latest known_at.

    ``schema`` prefixes ``entity_attrs`` (``cat`` reads a run's frozen copy), so the live catalog and a
    frozen one answer the same way.
    """
    table = f"{schema}.entity_attrs" if schema else "entity_attrs"
    return f"""
    SELECT entity_id, attr, arg_max(value, (valid_from, known_at)) AS value
    FROM {table}
    WHERE valid_from <= $1 AND (valid_to IS NULL OR $1 < valid_to)
    GROUP BY entity_id, attr
"""


_VALID = valid_attrs_sql()


@dataclass(frozen=True)
class EntityHit:
    id: str
    kind: str
    ticker: str | None
    name: str | None
    score: int


def _now() -> datetime:
    return datetime.now(UTC).replace(tzinfo=None)


def _draw_id() -> str:
    return "e_" + "".join(secrets.choice(_ALPHABET) for _ in range(16))


def _day(d: date | str) -> date:
    return d if isinstance(d, date) else date.fromisoformat(d)


class Catalog:
    def __init__(self, path: Path):
        self.path = Path(path)
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self._con = duckdb.connect(str(self.path))
        self._lock = threading.Lock()
        self._con.execute(_SCHEMA)
        # No migrations before a deployment: a catalog made before runs had owners is refused, not patched.
        cols = {
            r[0]
            for r in self._con.execute(
                "SELECT column_name FROM information_schema.columns WHERE table_name = 'runs'"
            ).fetchall()
        }
        if not {"owner", "snapshot_at"} <= cols:
            self._con.close()
            raise RuntimeError(
                f"{self.path} predates run owners: start the service on an empty ANALYSIS_DATA_DIR (no migration)."
            )

    def cursor(self) -> duckdb.DuckDBPyConnection:
        """A cursor on the open connection, for reads and for later tables (never reattach the file)."""
        return self._con.cursor()

    @property
    def lock(self) -> threading.Lock:
        """The write lock: hold it for multi-statement writes and for ATTACH/DETACH on the connection."""
        return self._lock

    def close(self) -> None:
        self._con.close()

    def new_entity_id(self, kind: str) -> str:
        """A fresh random id not present in ``entities`` (kind is validated by ``add_entity``)."""
        with self._lock:
            return self._fresh_id()

    def _fresh_id(self) -> str:
        while True:
            candidate = _draw_id()
            if not self._con.execute("SELECT 1 FROM entities WHERE id = ?", [candidate]).fetchone():
                return candidate

    def add_entity(self, kind: str, attrs: list[dict], id: str | None = None) -> str:
        """Create an entity with dated attrs ``{attr, value, valid_from, valid_to?}``; returns its id.

        ``id`` (fixtures only) must have the id format and be unused; by default a fresh one is drawn.
        """
        if id is not None and not _ID.fullmatch(id):
            raise ValueError(f"bad entity id {id!r}; expected e_ plus 16 characters of a-z2-7")
        if kind not in KINDS:
            raise ValueError(f"unknown entity kind {kind!r}; expected one of {KINDS}")
        for a in attrs:
            if a["attr"] not in ATTRS:
                raise ValueError(f"unknown attr {a['attr']!r}; expected one of {ATTRS}")
        known_at = _now()
        with self._lock:
            self._con.begin()
            try:
                while True:
                    eid = id or _draw_id()
                    # ON CONFLICT keeps the transaction alive on a primary-key collision; draw again.
                    inserted = self._con.execute(
                        "INSERT INTO entities VALUES (?, ?, ?) ON CONFLICT DO NOTHING RETURNING id",
                        [eid, kind, known_at],
                    ).fetchone()
                    if inserted:
                        break
                    if id is not None:
                        raise ValueError(f"entity id {id!r} is already used")
                for a in attrs:
                    to = a.get("valid_to")
                    self._con.execute(
                        "INSERT INTO entity_attrs VALUES (?, ?, ?, ?, ?, ?)",
                        [eid, a["attr"], str(a["value"]), _day(a["valid_from"]), _day(to) if to else None, known_at],
                    )
                self._con.commit()
            except BaseException:
                self._con.rollback()
                raise
        return eid

    def add_alias(self, old_id: str, new_id: str) -> None:
        with self._lock:
            self._con.execute("INSERT INTO aliases VALUES (?, ?, ?)", [old_id, new_id, _now()])

    def resolve(self, id: str) -> str | None:
        """Follow aliases to the live id; None when the id was never issued."""
        seen: set[str] = set()
        cur = self._con.cursor()
        while id not in seen:
            seen.add(id)
            row = cur.execute("SELECT new_id FROM aliases WHERE old_id = ?", [id]).fetchone()
            if row is None:
                found = cur.execute("SELECT 1 FROM entities WHERE id = ?", [id]).fetchone()
                return id if found else None
            id = row[0]
        return None  # alias cycle

    def attrs_as_of(self, id: str, as_of: date | None) -> dict[str, str]:
        day = as_of or datetime.now(UTC).date()
        rows = self.cursor().execute(f"SELECT attr, value FROM ({_VALID}) WHERE entity_id = $2", [day, id]).fetchall()
        return dict(rows)

    def search(self, text: str, as_of: date | None, limit: int = 10) -> list[EntityHit]:
        """Ticker (exact, 3), name prefix (2), name contains (1); values valid on ``as_of`` (today if None)."""
        day = as_of or datetime.now(UTC).date()
        q = text.strip().lower()
        if not q:
            return []
        like = q.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
        rows = (
            self.cursor()
            .execute(
                f"""
            WITH v AS ({_VALID}),
            t AS (SELECT entity_id, value FROM v WHERE attr = 'ticker'),
            n AS (SELECT entity_id, value FROM v WHERE attr = 'name')
            SELECT * FROM (
                SELECT e.id, e.kind, t.value AS ticker, n.value AS name,
                    CASE WHEN lower(t.value) = $2 THEN 3
                         WHEN lower(n.value) LIKE $3 || '%' ESCAPE '\\' THEN 2
                         WHEN lower(n.value) LIKE '%' || $3 || '%' ESCAPE '\\' THEN 1
                         ELSE 0 END AS score
                FROM entities e
                LEFT JOIN t ON t.entity_id = e.id
                LEFT JOIN n ON n.entity_id = e.id
            ) WHERE score > 0
            ORDER BY score DESC, name, id
            LIMIT $4
            """,
                [day, q, like, limit],
            )
            .fetchall()
        )
        return [EntityHit(*r) for r in rows]

    def lookup(self, ids: list[str], as_of: date | None) -> list[EntityHit]:
        """One hit per known id, in the given order, aliases followed (the hit carries the live id); score 0.

        Unknown ids are left out. Ticker and name are the values valid on ``as_of`` (today if None).
        """
        day = as_of or datetime.now(UTC).date()
        hits = []
        for requested in ids:
            eid = self.resolve(requested)
            if eid is None:
                continue
            kind = self.cursor().execute("SELECT kind FROM entities WHERE id = ?", [eid]).fetchone()[0]
            attrs = self.attrs_as_of(eid, day)
            hits.append(EntityHit(eid, kind, attrs.get("ticker"), attrs.get("name"), 0))
        return hits

    def listed_as_of(self, day: date) -> list[str]:
        """Entities with a ``listed`` date <= day and no ``delisted`` date <= day (dates are attr values)."""
        rows = (
            self.cursor()
            .execute(
                """
            SELECT entity_id FROM entity_attrs
            WHERE attr IN ('listed', 'delisted')
            GROUP BY entity_id
            HAVING min(CASE WHEN attr = 'listed' THEN CAST(value AS DATE) END) <= $1
               AND (min(CASE WHEN attr = 'delisted' THEN CAST(value AS DATE) END) IS NULL
                    OR $1 < min(CASE WHEN attr = 'delisted' THEN CAST(value AS DATE) END))
            ORDER BY entity_id
            """,
                [day],
            )
            .fetchall()
        )
        return [r[0] for r in rows]
