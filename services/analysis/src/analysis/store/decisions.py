"""What an operator decides about two ids that may be one security: joined, rejected, and undone again.

The loader only proposes (``ingest/proposals.py``). A decision is a row of ``aliases``, written here and nowhere else,
only ever added, and counted by ``live_ids_sql`` from the UTC day it was made on. Nothing in ``raw/`` gives it again,
so a rebuild leaves the table alone.
"""

from collections.abc import Callable, Mapping, Sequence
from datetime import UTC, date, datetime, timedelta

from .catalog import Catalog, live_ids_sql

LAST_PROPOSALS = """SELECT * FROM join_proposals
    QUALIFY row_number() OVER (PARTITION BY old_id, new_id ORDER BY src_seq DESC) = 1"""


# The days of the stored bars of an id, in order (``MarketStore.bar_days``).
BarDays = Callable[[str], Sequence[date]]


class NotDecided(ValueError):
    """The decision makes no sense now; nothing was written."""


def joins_sql(day: date, columns: str = "*", limit: int | None = None) -> str:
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
        SELECT {columns} FROM pairs WHERE status <> 'withdrawn'
        ORDER BY list_position(['set_aside', 'proposed', 'unsure', 'joined', 'replaced', 'undone', 'rejected'], status),
            coalesce(decided_at, found_at) DESC, old_id, new_id
        {f"LIMIT {limit}" if limit else ""}
    """


def _last(cur, old_id: str) -> tuple[str, str] | None:
    """The decision about the old id that holds: ``(decision, new id)``."""
    return cur.execute(
        "SELECT decision, new_id FROM aliases WHERE old_id = ? AND decision <> 'rejected' ORDER BY n DESC LIMIT 1",
        [old_id],
    ).fetchone()


def _joined(cur) -> dict[str, str]:
    """``{old id: new id}`` of the joins that hold, also of those set aside now: they can count again."""
    return dict(
        cur.execute(
            "SELECT old_id, new_id FROM (SELECT * FROM aliases WHERE decision <> 'rejected' "
            "QUALIFY row_number() OVER (PARTITION BY old_id ORDER BY n DESC) = 1) WHERE decision = 'joined'"
        ).fetchall()
    )


def confirm(
    catalog: Catalog,
    old_id: str,
    new_id: str,
    *,
    bar_days: BarDays,
    since: date | None = None,
    anyway: bool = False,
    hide_bars: bool = False,
    note: str | None = None,
    now: datetime | None = None,
) -> date:
    """``new_id`` continues ``old_id`` from ``since`` on (the day the new one came); returns that day. Only a pair that
    is ``proposed`` now, unless ``anyway``: that is the operator's own knowledge against a doubt.

    Each day of a joined history is of one id, so a join that would hide real prices is refused. ``hide_bars`` lets the
    new id lose its own from before ``since``, as it must when an old id comes back after a temporary one, and the old
    id those that the source still gave after it had left the files.
    """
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
    joined = _joined(cur)
    chain = [new_id]
    while (after := joined.get(chain[-1])) and after not in chain:
        chain.append(after)
    if old_id in chain or after:
        raise NotDecided(f"{new_id} leads to {after or old_id}, so the ids would go in a circle: undo that first")
    if others := sorted(old for old, new in joined.items() if new == new_id):
        raise NotDecided(
            f"{new_id} continues {others[0]} already, and two old ids would hide each other's prices. If {old_id} "
            f"came before {others[0]}, join it to that one; else undo that join first"
        )
    if funds := cur.execute(
        "SELECT entity_id FROM listing_state WHERE etf AND entity_id IN (?, ?)", [old_id, new_id]
    ).fetchall():
        raise NotDecided(f"{funds[0][0]} is a fund, and funds are not joined: read the two ids one after the other")
    proposal = cur.execute(
        f"SELECT verdict, reason, came_on FROM ({LAST_PROPOSALS}) WHERE old_id = ? AND new_id = ?", [old_id, new_id]
    ).fetchone()
    if not anyway and (proposal is None or proposal[0] != "proposed"):
        why = f"{proposal[0]}: {proposal[1]}" if proposal else "nobody proposed it"
        raise NotDecided(f"the pair is not proposed ({why}). If you know better, confirm it with --anyway")
    if since is None:
        since = proposal[2] if proposal else _listed(cur, new_id)[0]
        if since is None:
            raise NotDecided("nothing says on which day the new one began: give it with --since")
    if since > (now or datetime.now(UTC)).date():
        raise NotDecided(f"{since} is still to come")
    # What live_ids_sql would set aside at once, in its order.
    listed = cur.execute(
        "SELECT value IS NOT NULL AND src_seq IS NOT NULL FROM entity_attrs WHERE entity_id = ? "
        "AND attr = 'ticker' ORDER BY valid_from DESC, known_at DESC NULLS LAST, recorded_at DESC, "
        "src_seq DESC NULLS LAST LIMIT 1",
        [old_id],
    ).fetchone()
    if listed and listed[0]:
        raise NotDecided(f"{old_id} is listed itself, so no other id continues it")
    last_listed = _listed(cur, old_id)[1]
    if last_listed and since <= last_listed:
        raise NotDecided(
            f"{old_id} was listed until {last_listed}, so its prices from {since} on would be hidden: "
            f"give --since {last_listed + timedelta(days=1)} or later"
        )
    first_day = _listed(cur, new_id)[0]
    hidden = hidden_days(catalog, old_id, new_id, since, bar_days)
    if not hide_bars:
        why = []
        if first_day and first_day < since:
            why.append(f"{new_id} was listed itself before {since}, from {first_day} on")
        elif (own := _own_days(cur, new_id, bar_days)) and own[0] < since:
            why.append(f"{new_id} has prices of its own before {since}, from {own[0]} on")
        if old_id in hidden:
            why.append(f"{old_id} has prices on {since} or later, although it was not listed any more")
        if why:
            raise NotDecided(
                f"{'; '.join(why)}. If {since} is not the day on which the new id took over, give that day with "
                f"--since. If it is, add --hide-bars: a joined history then leaves out {told(hidden)}"
            )
    catalog.decide("joined", old_id, new_id, since, now, note)
    return since


def told(hidden: Mapping[str, Sequence[date]]) -> str:
    bars = [f"{len(days)} bars of {id} ({days[0]} to {days[-1]})" for id, days in hidden.items()]
    return " and ".join(bars) or "no bar that is stored now"


def _listed(cur, id: str) -> tuple[date | None, date | None]:
    """The first and the last day on which the exchange's files had the id."""
    row = cur.execute("SELECT first_day, last_day FROM listing_state WHERE entity_id = ?", [id]).fetchone()
    return row or (None, None)


def _own_days(cur, id: str, bar_days: BarDays) -> list[date]:
    """The days of its bars, without those from before a listing that the files showed begin: the source gives them
    under a new symbol too (``beforeListing``), and they are not taken for its own."""
    first, began = cur.execute(
        "SELECT max(first_day) FILTER (entity_id = ?), min(first_day) FROM listing_state", [id]
    ).fetchone()
    return [day for day in bar_days(id) if first is None or first == began or day >= first]


def hidden_days(catalog: Catalog, old_id: str, new_id: str, since: date, bar_days: BarDays) -> dict[str, list[date]]:
    """``{id: days}`` of the bars that a joined history does not show (``joins.py``): those of the old id from ``since``
    on, and the new id's own on the days that the old one, or one that this continues, covers."""
    cur = catalog.cursor()
    joined, olds = _joined(cur), [old_id]
    for id in olds:
        olds += [old for old, new in joined.items() if new == id and old not in olds]
    covered = [day for id in olds for day in bar_days(id) if day < since]
    hidden = {
        old_id: [day for day in bar_days(old_id) if day >= since],
        new_id: [day for day in _own_days(cur, new_id, bar_days) if covered and min(covered) <= day <= max(covered)],
    }
    return {id: days for id, days in hidden.items() if days}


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
    """``joins_sql`` as dictionaries, with ``companies``: of each company of the two ``(cik, [(name, from, to)])``, the
    SEC's names with their days, ``to`` exclusive and None for the one it has now."""
    cur = catalog.cursor().execute(joins_sql(day or datetime.now(UTC).date()))
    names = [c[0] for c in cur.description]
    found = [dict(zip(names, row, strict=True)) for row in cur.fetchall()]
    for j in found:
        j["companies"] = _companies(catalog.cursor(), j)
    return found


def _companies(cur, join: dict) -> list[tuple[str, list[tuple[str, date, date | None]]]]:
    rows = cur.execute(
        """
        SELECT c.cik, n.value, n.valid_from, n.valid_to FROM companies c LEFT JOIN (
            SELECT entity_id, value, valid_from, valid_to FROM entity_attrs
            WHERE attr = 'name' AND value IS NOT NULL AND known_basis = 'backfilled' AND valid_to IS NOT NULL
            UNION
            SELECT * FROM (SELECT entity_id, value, valid_from, valid_to FROM entity_attrs
                WHERE attr = 'name' AND value IS NOT NULL AND valid_to IS NULL
                QUALIFY row_number() OVER (PARTITION BY entity_id ORDER BY valid_from DESC, known_at DESC NULLS LAST,
                    src_seq DESC) = 1)
        ) n ON n.entity_id = c.company_id
        WHERE c.company_id = $1 OR c.company_id IN (
            SELECT value FROM entity_attrs WHERE attr = 'company' AND entity_id IN ($2, $3))
        ORDER BY c.cik, n.valid_from, n.value
        """,
        [join["company_id"], join["old_id"], join["new_id"]],
    ).fetchall()
    found: dict[str, list] = {}
    for cik, name, since, until in rows:
        found.setdefault(cik, []).extend([(name, since, until)] if name else [])
    return list(found.items())
