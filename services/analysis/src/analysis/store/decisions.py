"""What an operator decides about two ids that may be one security: joined, rejected, and undone again.

The loader only proposes (``ingest/proposals.py``). A decision is a row of ``aliases``, written here and nowhere else,
only ever added, and counted by ``live_ids_sql`` from the day it was made. Nothing in ``raw/`` gives it again, so a
rebuild leaves the table alone.
"""

from datetime import UTC, date, datetime

from .catalog import Catalog, live_ids_sql

LAST_PROPOSALS = """SELECT * FROM join_proposals
    QUALIFY row_number() OVER (PARTITION BY old_id, new_id ORDER BY src_seq DESC) = 1"""


class NotDecided(ValueError):
    """The decision makes no sense now; nothing was written."""


def joins_sql(day: date) -> str:
    """One row for every pair that was proposed, doubted or decided by the end of ``day``, what needs a decision first.

    ``status`` is the last decision about it (``joined``, ``undone``, ``rejected``), or ``proposed`` or ``unsure`` as
    long as there is none. ``set_aside``: joined, but the files have listed the old id since, so the alias does not
    count (``live_ids_sql``). ``replaced``: the old id was joined to another one afterwards.
    """
    d = f"DATE '{day.isoformat()}'"
    return f"""
        WITH proposals AS (
            SELECT * FROM join_proposals WHERE CAST(found_at AS DATE) <= {d}
            QUALIFY row_number() OVER (PARTITION BY old_id, new_id ORDER BY src_seq DESC) = 1
        ), decided AS (
            SELECT *, n = max(n) FILTER (decision <> 'rejected') OVER (PARTITION BY old_id) AS holds
            FROM aliases WHERE CAST(known_at AS DATE) <= {d}
            QUALIFY row_number() OVER (PARTITION BY old_id, new_id ORDER BY n DESC) = 1
        ), pairs AS (
            SELECT coalesce(d.old_id, p.old_id) AS old_id, coalesce(d.new_id, p.new_id) AS new_id, p.company_id,
                CASE WHEN d.decision IS NULL THEN p.verdict WHEN d.decision <> 'joined' THEN d.decision
                    WHEN NOT d.holds THEN 'replaced' WHEN l.old_id IS NULL THEN 'set_aside' ELSE 'joined' END AS status,
                CASE WHEN d.decision = 'joined' AND d.holds AND l.old_id IS NULL
                    THEN 'the exchange''s files have listed the old one since, so both ids stand for themselves'
                    ELSE p.reason END AS reason,
                d.since, d.known_at AS decided_at, d.note, p.* EXCLUDE (old_id, new_id, company_id, verdict, reason)
            FROM proposals p FULL JOIN decided d ON d.old_id = p.old_id AND d.new_id = p.new_id
            LEFT JOIN ({live_ids_sql(day)}) l ON l.old_id = d.old_id AND l.new_id = d.new_id
        )
        SELECT * FROM pairs WHERE status <> 'withdrawn'
        ORDER BY list_position(['set_aside', 'proposed', 'unsure', 'joined', 'replaced', 'undone', 'rejected'], status),
            coalesce(decided_at, found_at) DESC, old_id, new_id
    """


def _last(cur, old_id: str) -> tuple[str, str] | None:
    """The decision about the old id that holds: ``(decision, new id)``."""
    return cur.execute(
        "SELECT decision, new_id FROM aliases WHERE old_id = ? AND decision <> 'rejected' ORDER BY n DESC LIMIT 1",
        [old_id],
    ).fetchone()


def confirm(
    catalog: Catalog,
    old_id: str,
    new_id: str,
    *,
    since: date | None = None,
    anyway: bool = False,
    note: str | None = None,
    now: datetime | None = None,
) -> date:
    """``new_id`` continues ``old_id`` from ``since`` on (the day the new one came); returns that day. Only a pair that
    is ``proposed`` now, unless ``anyway``: that is the operator's own knowledge against a doubt."""
    cur = catalog.cursor()
    kinds = dict(cur.execute("SELECT id, kind FROM entities WHERE id IN (?, ?)", [old_id, new_id]).fetchall())
    for id in (old_id, new_id):
        if kinds.get(id) != "asset":
            raise NotDecided(f"{id} is not an asset of the catalog")
    if old_id == new_id:
        raise NotDecided("an id cannot continue itself")
    last = _last(cur, old_id)
    if last and last[0] == "joined":
        raise NotDecided(f"{old_id} is joined to {last[1]} already: undo that first")
    live = cur.execute(f"SELECT live_id FROM ({live_ids_sql(date.max)}) WHERE old_id = ?", [new_id]).fetchone()
    if live and live[0] in (old_id, None):
        raise NotDecided(f"{new_id} leads to {old_id}, so the two would go in a circle: undo that first")
    proposal = cur.execute(
        f"SELECT verdict, reason, came_on FROM ({LAST_PROPOSALS}) WHERE old_id = ? AND new_id = ?", [old_id, new_id]
    ).fetchone()
    if not anyway and (proposal is None or proposal[0] != "proposed"):
        why = f"{proposal[0]}: {proposal[1]}" if proposal else "nobody proposed it"
        raise NotDecided(f"the pair is not proposed ({why}). If you know better, confirm it with --anyway")
    if since is None:
        since = proposal[2] if proposal else _first_day(cur, new_id)
        if since is None:
            raise NotDecided("nothing says on which day the new one began: give it with --since")
    # What live_ids_sql would set aside at once.
    listed = cur.execute(
        "SELECT valid_from, value IS NOT NULL FROM entity_attrs WHERE entity_id = ? AND attr = 'ticker' "
        "AND src_seq IS NOT NULL ORDER BY valid_from DESC, known_at DESC NULLS LAST, recorded_at DESC, src_seq DESC",
        [old_id],
    ).fetchall()
    if listed and listed[0][1]:
        raise NotDecided(f"{old_id} is listed itself, so no other id continues it")
    if late := [day for day, has in listed if has and day >= since]:
        raise NotDecided(f"{old_id} was listed again on {late[0]}, so it cannot have ended on {since}: see --since")
    catalog.decide("joined", old_id, new_id, since, now, note)
    return since


def _first_day(cur, id: str) -> date | None:
    row = cur.execute("SELECT first_day FROM listing_state WHERE entity_id = ?", [id]).fetchone()
    return row and row[0]


def reject(catalog: Catalog, old_id: str, new_id: str, *, note: str | None = None, now: datetime | None = None) -> None:
    """The two are not one: the proposal is answered. It can still be confirmed later."""
    cur = catalog.cursor()
    if _last(cur, old_id) == ("joined", new_id):
        raise NotDecided("the two are joined: undo that")
    if not cur.execute("SELECT 1 FROM join_proposals WHERE old_id = ? AND new_id = ?", [old_id, new_id]).fetchone():
        raise NotDecided("nobody proposed this pair")
    catalog.decide("rejected", old_id, new_id, None, now, note)


def undo(catalog: Catalog, old_id: str, new_id: str, *, note: str | None = None, now: datetime | None = None) -> None:
    """Both ids stand for themselves again, for reads as of today and later ones."""
    if _last(catalog.cursor(), old_id) != ("joined", new_id):
        raise NotDecided(f"{old_id} is not joined to {new_id}")
    catalog.decide("undone", old_id, new_id, None, now, note)


def joins(catalog: Catalog, day: date | None = None) -> list[dict]:
    """``joins_sql`` as dictionaries."""
    cur = catalog.cursor().execute(joins_sql(day or datetime.now(UTC).date()))
    names = [c[0] for c in cur.description]
    return [dict(zip(names, row, strict=True)) for row in cur.fetchall()]
