"""Whose days are whose in the history of a joined asset.

When one id continues another (an alias), the source can have bars of the same days for both: under the new symbol the
company's own from another market, or those of an earlier company with that symbol. So before the new id began, the old
one's days are the old one's alone. Everything is decided from day to day, so no row has to be compared with another.
"""

from collections.abc import Iterable, Mapping, Sequence
from dataclasses import dataclass
from datetime import date, timedelta

Window = tuple[str, date, date]  # an id with its first and last day, both included
_DAY = timedelta(days=1)


@dataclass(frozen=True)
class Alias:
    """``new_id`` continues ``old_id`` from ``since`` on; ``live_id`` is the last id of the chain, None in a circle."""

    old_id: str
    new_id: str
    since: date
    live_id: str | None


def last_days(aliases: Iterable[Alias]) -> dict[str, date]:
    """The last day that can still be an old id's: the one before it, or whatever came after it, was continued."""
    by_old = {a.old_id: a for a in aliases if a.live_id}

    def last(id: str) -> date:
        a = by_old[id]
        return min(a.since - _DAY, last(a.new_id)) if a.new_id in by_old else a.since - _DAY

    return {id: last(id) for id in by_old}


def all_windows(aliases: Sequence[Alias], spans: Mapping[str, tuple[date, date]]) -> list[tuple[str, str, date, date]]:
    """``(live id, id, first day, last day)`` for every id of the joined assets. ``spans``: the first and last bar of
    each old id up to its last day. An id in a circle has no day."""
    olds: dict[str, list[str]] = {}
    for a in sorted(aliases, key=lambda a: (a.since, a.old_id)):
        olds.setdefault(a.new_id, []).append(a.old_id)
    lives = {a.live_id for a in aliases if a.live_id}
    always = {**spans, **dict.fromkeys(lives, (date.min, date.max))}
    found = [(live, *w) for live in sorted(lives) for w in windows(live, olds, always)]
    return found + [(a.old_id, a.old_id, date.max, date.min) for a in aliases if not a.live_id]


def windows(id: str, olds: Mapping[str, Sequence[str]], spans: Mapping[str, tuple[date, date]]) -> list[Window]:
    """The days from the first to the last one of the history that ends with ``id``, each in one window.

    ``olds``: the ids that each id continues, oldest first. They take their days, as their own history has them, and
    ``id`` has all others.
    """
    taken: list[Window] = []
    for old in olds.get(id, ()):
        for window in windows(old, olds, spans):
            taken += _outside(window, taken)
    days = [*spans.get(id, ()), *(day for _, first, last in taken for day in (first, last))]
    return taken + _outside((id, min(days), max(days)), taken) if days else []


def _outside(window: Window, taken: Sequence[Window]) -> list[Window]:
    """What is left of ``window`` outside of those ``taken``."""
    id, first, last = window
    left = []
    for _, start, end in sorted(taken, key=lambda w: w[1]):
        left.append((id, first, min(last, start - _DAY)))
        first = max(first, end + _DAY)
    return [w for w in [*left, (id, first, last)] if w[1] <= w[2]]
