"""Price series as SQL: daily bars adjusted as of a day, and weeks and months rolled up from them.

The builders work on any two relations, named or parenthesised subqueries written by our own code, never by a caller:

- ``bars(entity_id, date, open, high, low, close, volume)``: raw, one row per entity and date;
- ``actions(entity_id, ex_date, kind, ratio, amount)``: ``split`` rows with a ratio (new shares per old), ``dividend``
  rows with the amount per share as paid. Voided actions must already be left out.

The caller has cut both to what was known on ``as_of``. The builders cut them by date again, so that a later split or
dividend can never reach an earlier day's answer. They know nothing of runs or reads.

Do not cut ``bars`` at a start date before adjusting: a dividend needs the close before it. Filter the result instead.
Rows come in no particular order.
"""

from datetime import date
from typing import Literal

Adjust = Literal["none", "split", "full"]
Interval = Literal["1w", "1mo"]


def daily_sql(bars: str, actions: str, adjust: Adjust, as_of: date) -> str:
    """A SELECT shaped like ``bars``, up to ``as_of``, in the shares (``split``) of that day.

    ``split`` divides prices and multiplies volume by the splits after each date. ``full`` also takes out of the prices
    each later dividend, as a share of the last raw close before it, so a change between two days is the total return.
    A dividend as large as that close has no such share (it would make prices zero or negative) and is left out.
    """
    day = _day(as_of)
    if adjust == "none":
        return f"SELECT entity_id, date, open, high, low, close, volume FROM {bars} WHERE date <= {day}"
    if adjust not in ("split", "full"):
        raise ValueError(f"bad adjust {adjust!r}")
    kept = "s.paid / s.prev_close" if adjust == "full" else "0"
    # series_steps: what one ex-date does. series_factors: that and everything after it, up to as_of; the bars before
    # an ex-date take the factors of the nearest one after them.
    return f"""
WITH series_bars AS (
  SELECT entity_id, date, open, high, low, close, volume FROM {bars} WHERE date <= {day}
), series_actions AS (
  SELECT entity_id, ex_date,
    coalesce(product(ratio) FILTER (kind = 'split'), 1) AS ratio,
    coalesce(sum(amount) FILTER (kind = 'dividend'), 0) AS amount
  FROM {actions} WHERE ex_date <= {day} GROUP BY entity_id, ex_date
), series_steps AS (
  -- The dividend is per share of its own day, the close before it per share before every split since that close.
  SELECT a.entity_id, a.ex_date, a.ratio, b.close AS prev_close, a.amount * product(a.ratio) OVER (
      PARTITION BY a.entity_id, b.date ORDER BY a.ex_date ROWS UNBOUNDED PRECEDING) AS paid
  FROM series_actions a ASOF LEFT JOIN series_bars b ON a.entity_id = b.entity_id AND a.ex_date > b.date
), series_factors AS (
  SELECT s.entity_id, s.ex_date, product(s.ratio) OVER later AS shares,
    product(CASE WHEN s.paid < s.prev_close THEN 1 - {kept} ELSE 1 END) OVER later AS kept
  FROM series_steps s
  WINDOW later AS (PARTITION BY s.entity_id ORDER BY s.ex_date DESC ROWS UNBOUNDED PRECEDING)
)
SELECT b.entity_id, b.date,
  b.open * coalesce(f.kept / f.shares, 1) AS open,
  b.high * coalesce(f.kept / f.shares, 1) AS high,
  b.low * coalesce(f.kept / f.shares, 1) AS low,
  b.close * coalesce(f.kept / f.shares, 1) AS close,
  CAST(round(b.volume * coalesce(f.shares, 1)) AS BIGINT) AS volume
FROM series_bars b ASOF LEFT JOIN series_factors f ON b.entity_id = f.entity_id AND b.date < f.ex_date
"""


def rollup_sql(daily: str, interval: Interval, as_of: date, latest: date | None) -> str:
    """A SELECT of one row per entity and period over ``daily_sql``'s result (pass it in parentheses).

    ``date`` is the period's first day (a Monday, or the 1st), ``through`` its last session so far and ``sessions``
    their number. ``latest`` is the last bar date of the whole store, None when it is empty. ``complete`` says the
    period's last weekday is behind both days, so no more bars can come: a holiday week is complete with fewer
    sessions, and one that ends on a holiday once the store holds a later bar.
    """
    if interval == "1w":
        start, last_weekday = "date_trunc('week', date)", "date_trunc('week', date) + INTERVAL 4 DAY"
    elif interval == "1mo":
        start = "date_trunc('month', date)"
        last_weekday = "last_day(date) - CAST(greatest(isodow(last_day(date)) - 5, 0) AS INTEGER)"
    else:
        raise ValueError(f"bad interval {interval!r}")
    day = _day(as_of)
    known = "FALSE" if latest is None else f"any_value(CAST({last_weekday} AS DATE)) <= {_day(min(as_of, latest))}"
    return f"""
SELECT entity_id, CAST({start} AS DATE) AS date,
  arg_min(open, date) AS open, max(high) AS high, min(low) AS low, arg_max(close, date) AS close,
  CAST(sum(volume) AS BIGINT) AS volume,
  max(date) AS through, CAST(count(*) AS INTEGER) AS sessions, {known} AS complete
FROM {daily} WHERE date <= {day}
GROUP BY entity_id, CAST({start} AS DATE)
"""


def _day(day: date) -> str:
    return f"DATE '{day:%Y-%m-%d}'"
