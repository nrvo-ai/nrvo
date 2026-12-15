"""Catalog: reference entities with dated attributes, and aliases.

Ids are the service's own (``e_`` + 16 base32 chars), permanent and never a ticker. Rows of
``entities`` are never deleted, so an id is never reused; a merged entity is marked through
``aliases`` instead. Attributes are bitemporal and append-only: ``valid_from``/``valid_to`` (``valid_to``
exclusive, NULL = open) say when a value held, ``known_at`` when it was public, and ``known_basis`` how we know:
``published`` (the source gives the date), ``observed`` (we saw it then) or ``backfilled`` (history filled in
later, no date: ``known_at`` is NULL). ``recorded_at`` is when the row was written. A row without a value says
the attribute ended. The tables themselves are in ``migrations.py``.

One read-write DuckDB connection per file per process: ATTACH of an already-open file from another
connection fails. Later tasks (the runs table, a READ_ONLY ``cat`` attach in a run file) therefore get
``Catalog.cursor()``, a cursor on this same connection, rather than reopening the file. Writes are
serialized behind a lock.
"""

import re
import secrets
import threading
from collections.abc import Sequence
from dataclasses import dataclass
from datetime import UTC, date, datetime
from pathlib import Path

import duckdb

from .migrations import open_catalog

# The CHECKs of the tables say the same (migrations.py): a new kind or attribute needs a migration.
KINDS = ("asset", "company", "sector", "driver", "filing")
ATTRS = ("ticker", "name", "sic", "exchange", "listed", "delisted", "delist_reason")
_ALPHABET = "abcdefghijklmnopqrstuvwxyz234567"
_ID = re.compile(r"e_[a-z2-7]{16}")


def visible_attrs_sql(day: date, masked: bool = False, table: str = "entity_attrs") -> str:
    """SQL for the attributes visible as of ``day``: ``entity_id, attr, value, known_at, known_basis``.

    The one rule for the live catalog and the frozen ones (``table`` ``cat.entity_attrs``). ``day`` means the end
    of that UTC day: a fact with a ``known_at`` counts only once it was known by then. A backfilled fact (nobody
    knows when it was public) counts by valid time, and its ``known_basis`` says so; ``masked`` leaves it out.

    One fact per entity and attribute wins: valid on the day, then the latest ``valid_from``, then the latest
    ``known_at``, then the last recorded. When that fact has no value the attribute has ended: no row.
    """
    known = f"CAST(known_at AS DATE) <= DATE '{day.isoformat()}'"
    if not masked:
        known = f"(known_basis = 'backfilled' OR {known})"
    return f"""
    SELECT entity_id, attr, value, known_at, known_basis FROM (
        SELECT * FROM {table}
        WHERE valid_from <= DATE '{day.isoformat()}' AND (valid_to IS NULL OR DATE '{day.isoformat()}' < valid_to)
            AND {known}
        QUALIFY row_number() OVER (
            PARTITION BY entity_id, attr
            ORDER BY valid_from DESC, known_at DESC NULLS LAST, recorded_at DESC, src_seq DESC NULLS LAST
        ) = 1
    ) WHERE value IS NOT NULL
"""


def handovers_sql(day: date, table: str = "entity_attrs") -> str:
    """``(entity_id, since, former_id, taken, seen)``: the entities that had, by ``day``, a symbol another one had
    before. Also after they left it: the source may carry the bars of a symbol over to the next one.

    ``since`` is the day the last such symbol came to it and ``former_id`` who had it until then. ``taken`` lists
    every earlier holder of its symbols as ``{id, since}``, with the first day that one's symbol was here. A seeded
    ticker may be from long before another asset had the symbol: what counts is the first file that shows it.
    ``seen``: the listings files showed the change. Otherwise the symbol was already here in the first file, and when
    it changed hands is not known. An id merged into this one by an alias is no other holder.
    """
    aliases = table.rpartition(".")[0]
    aliases = f"{aliases}.aliases" if aliases else "aliases"
    return f"""
        WITH changes AS (
            SELECT entity_id, value, valid_from, valid_to, recorded_at, src_seq FROM {table}
            WHERE attr = 'ticker' AND valid_from <= DATE '{day.isoformat()}'
                AND (known_at IS NULL OR CAST(known_at AS DATE) <= DATE '{day.isoformat()}')
            WINDOW facts AS (PARTITION BY entity_id ORDER BY valid_from, recorded_at, src_seq NULLS FIRST)
            QUALIFY value IS DISTINCT FROM lag(value) OVER facts OR lag(entity_id) OVER facts IS NULL
                OR (src_seq IS NOT NULL AND lag(src_seq) OVER facts IS NULL)
        ), held AS (
            SELECT entity_id, value, valid_from, coalesce(valid_to, lead(valid_from) OVER (
                PARTITION BY entity_id ORDER BY valid_from, recorded_at, src_seq NULLS FIRST)) AS until
            FROM changes
        ), pairs AS (
            -- Once per holding of the former one: the first day after it, also when a delisting is taken back later.
            SELECT h.entity_id, f.entity_id AS former_id, f.until, min(h.valid_from) AS since
            FROM held h JOIN held f ON f.value = h.value AND f.entity_id <> h.entity_id
                AND f.until <= h.valid_from
            WHERE NOT EXISTS (SELECT 1 FROM {aliases} a WHERE a.old_id = f.entity_id AND a.new_id = h.entity_id)
            GROUP BY ALL
        )
        SELECT entity_id, max(since) AS since, arg_max(former_id, (since, until, former_id)) AS former_id,
            list_sort(list(DISTINCT {{'id': former_id, 'since': first}})) AS taken,
            coalesce(max(since) > (
                SELECT min(valid_from) FROM {table} WHERE attr = 'ticker' AND src_seq IS NOT NULL), false) AS seen
        FROM (SELECT *, min(since) OVER (PARTITION BY entity_id, former_id) AS first FROM pairs)
        GROUP BY entity_id
    """


@dataclass(frozen=True)
class AttrFact:
    """One row of ``entity_attrs``. ``value`` None: no value from ``valid_from`` on. ``known_at`` is None exactly
    when ``known_basis`` is ``backfilled``; ``src_seq`` is the archive item it came from."""

    entity_id: str
    attr: str
    value: str | None
    valid_from: date
    valid_to: date | None = None
    known_at: datetime | None = None
    known_basis: str = "backfilled"
    src_seq: int | None = None


def insert_attrs(con: duckdb.DuckDBPyConnection, facts: Sequence[AttrFact], recorded_at: datetime) -> None:
    """Append ``facts`` in one statement. The caller holds ``Catalog.lock`` and the transaction."""
    con.execute(
        """
        INSERT INTO entity_attrs (entity_id, attr, value, valid_from, valid_to, known_at, known_basis, src_seq,
            recorded_at)
        SELECT unnest(?::VARCHAR[]), unnest(?::VARCHAR[]), unnest(?::VARCHAR[]), unnest(?::DATE[]),
            unnest(?::DATE[]), unnest(?::TIMESTAMP[]), unnest(?::VARCHAR[]), unnest(?::BIGINT[]), ?
        """,
        [
            [f.entity_id for f in facts],
            [f.attr for f in facts],
            [f.value for f in facts],
            [f.valid_from for f in facts],
            [f.valid_to for f in facts],
            [_naive_utc(f.known_at) if f.known_at else None for f in facts],
            [f.known_basis for f in facts],
            [f.src_seq for f in facts],
            recorded_at,
        ],
    )


@dataclass(frozen=True)
class EntityHit:
    id: str
    kind: str
    ticker: str | None
    name: str | None
    score: int
    # The ticker or the name shown is a backfilled fact: valid on the day, not known to have been public by it.
    backfilled: bool


def _naive_utc(t: datetime) -> datetime:
    """``t`` as the catalog's TIMESTAMPs hold it; a naive time already is UTC."""
    return t.astimezone(UTC).replace(tzinfo=None) if t.tzinfo else t


def _now() -> datetime:
    return _naive_utc(datetime.now(UTC))


def _today() -> date:
    return datetime.now(UTC).date()


def _draw_id() -> str:
    return "e_" + "".join(secrets.choice(_ALPHABET) for _ in range(16))


def _day(d: date | str) -> date:
    return d if isinstance(d, date) else date.fromisoformat(d)


def _seed_fact(entity_id: str, a: dict) -> AttrFact:
    value, to, known = a["value"], a.get("valid_to"), a.get("known_at")
    return AttrFact(
        entity_id,
        a["attr"],
        None if value is None else str(value),
        _day(a["valid_from"]),
        _day(to) if to else None,
        datetime.fromisoformat(known) if known else None,
        "published" if known else "backfilled",
    )


class Catalog:
    def __init__(self, path: Path):
        self.path = Path(path)
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self._con = open_catalog(self.path)
        self._lock = threading.Lock()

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
        """Create an entity with dated attrs ``{attr, value, valid_from, valid_to?, known_at?}``; returns its id.

        ``known_at`` (an ISO time or day, UTC) is when the fact was public; without it the fact is backfilled.
        ``id`` (fixtures only) must have the id format and be unused; by default a fresh one is drawn.
        """
        if id is not None and not _ID.fullmatch(id):
            raise ValueError(f"bad entity id {id!r}; expected e_ plus 16 characters of a-z2-7")
        if kind not in KINDS:
            raise ValueError(f"unknown entity kind {kind!r}; expected one of {KINDS}")
        for a in attrs:
            if a["attr"] not in ATTRS:
                raise ValueError(f"unknown attr {a['attr']!r}; expected one of {ATTRS}")
        now = _now()
        with self._lock:
            self._con.begin()
            try:
                while True:
                    eid = id or _draw_id()
                    # ON CONFLICT keeps the transaction alive on a primary-key collision; draw again.
                    inserted = self._con.execute(
                        "INSERT INTO entities VALUES (?, ?, ?) ON CONFLICT DO NOTHING RETURNING id",
                        [eid, kind, now],
                    ).fetchone()
                    if inserted:
                        break
                    if id is not None:
                        raise ValueError(f"entity id {id!r} is already used")
                insert_attrs(self._con, [_seed_fact(eid, a) for a in attrs], now)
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

    def _visible(self, id: str, day: date) -> dict[str, tuple[str, bool]]:
        """``{attr: (value, backfilled)}`` of one entity."""
        rows = self.cursor().execute(
            f"SELECT attr, value, known_basis = 'backfilled' FROM ({visible_attrs_sql(day)}) WHERE entity_id = ?", [id]
        )
        return {attr: (value, backfilled) for attr, value, backfilled in rows.fetchall()}

    def attrs_as_of(self, id: str, as_of: date | None) -> dict[str, str]:
        return {attr: value for attr, (value, _) in self._visible(id, as_of or _today()).items()}

    def search(self, text: str, as_of: date | None, limit: int = 10) -> list[EntityHit]:
        """Ticker (exact, 3), name prefix (2), name contains (1); values visible as of ``as_of`` (today if None)."""
        q = text.strip().lower()
        if not q:
            return []
        like = q.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
        rows = (
            self.cursor()
            .execute(
                f"""
            WITH v AS ({visible_attrs_sql(as_of or _today())}),
            t AS (SELECT entity_id, value, known_basis FROM v WHERE attr = 'ticker'),
            n AS (SELECT entity_id, value, known_basis FROM v WHERE attr = 'name')
            SELECT * FROM (
                SELECT e.id, e.kind, t.value AS ticker, n.value AS name,
                    CASE WHEN lower(t.value) = $1 THEN 3
                         WHEN lower(n.value) LIKE $2 || '%' ESCAPE '\\' THEN 2
                         WHEN lower(n.value) LIKE '%' || $2 || '%' ESCAPE '\\' THEN 1
                         ELSE 0 END AS score,
                    'backfilled' IN (coalesce(t.known_basis, ''), coalesce(n.known_basis, '')) AS backfilled
                FROM entities e
                LEFT JOIN t ON t.entity_id = e.id
                LEFT JOIN n ON n.entity_id = e.id
            ) WHERE score > 0
            ORDER BY score DESC, name, id
            LIMIT $3
            """,
                [q, like, limit],
            )
            .fetchall()
        )
        return [EntityHit(*r) for r in rows]

    def lookup(self, ids: list[str], as_of: date | None) -> list[EntityHit]:
        """One hit per known id, in the given order, aliases followed (the hit carries the live id); score 0.

        Unknown ids are left out. Ticker and name are the values visible as of ``as_of`` (today if None).
        """
        day = as_of or _today()
        hits = []
        for requested in ids:
            eid = self.resolve(requested)
            if eid is None:
                continue
            kind = self.cursor().execute("SELECT kind FROM entities WHERE id = ?", [eid]).fetchone()[0]
            attrs = self._visible(eid, day)
            ticker, name = (attrs.get(a, (None, False)) for a in ("ticker", "name"))
            hits.append(EntityHit(eid, kind, ticker[0], name[0], 0, ticker[1] or name[1]))
        return hits

    def listed_as_of(self, day: date) -> list[str]:
        """Entities whose attributes visible as of ``day`` say listed by then and not delisted by then (the dates
        are attr values; a delisting that was taken back is an ended ``delisted``)."""
        rows = (
            self.cursor()
            .execute(
                f"""
            SELECT entity_id FROM ({visible_attrs_sql(day)})
            WHERE attr IN ('listed', 'delisted') AND CAST(value AS DATE) <= $1
            GROUP BY entity_id
            HAVING bool_or(attr = 'listed') AND NOT bool_or(attr = 'delisted')
            ORDER BY entity_id
            """,
                [day],
            )
            .fetchall()
        )
        return [r[0] for r in rows]
