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


def rollup_sql(daily: str, interval: Interval, as_of: date, sessions: str) -> str:
    """A SELECT of one row per entity and period over ``daily_sql``'s result (pass it in parentheses).

    ``date`` is the period's first day (a Monday, or the 1st), ``first`` and ``through`` its first and last session so
    far and ``sessions`` their number. A value that a day needs and does not have makes the period's null.

    ``sessions`` (the argument) is a relation with the column ``date``: the days on which anything traded, as known on
    ``as_of``. ``complete`` says that no more bars can come: the period's last weekday is behind ``as_of`` and the last
    of those days, and the entity has a bar on the period's last session, or a later one. So a holiday week is complete
    with fewer sessions, and a week after which the entity's bars stop early is not.
    """
    if interval == "1w":
        period, last_weekday = "date_trunc('week', date)", "date_trunc('week', date) + INTERVAL 4 DAY"
    elif interval == "1mo":
        period = "date_trunc('month', date)"
        last_weekday = "last_day(date) - CAST(greatest(isodow(last_day(date)) - 5, 0) AS INTEGER)"
    else:
        raise ValueError(f"bad interval {interval!r}")
    day, start = _day(as_of), f"CAST({period} AS DATE)"

    def whole(aggregate: str, column: str) -> str:
        return f"CASE WHEN count({column}) = count(*) THEN {aggregate}({column}) END"

    return f"""
WITH period_sessions AS (
  SELECT {start} AS period, max(date) AS last, max(max(date)) OVER () AS newest
  FROM {sessions} WHERE date <= {day} GROUP BY ALL
), period_days AS (
  SELECT *, {start} AS period, CAST({last_weekday} AS DATE) AS last_weekday,
    max(date) OVER (PARTITION BY entity_id) AS own_last
  FROM {daily} WHERE date <= {day}
)
SELECT entity_id, period AS date, first(open ORDER BY date) AS open, {whole("max", "high")} AS high,
  {whole("min", "low")} AS low, arg_max(close, date) AS close, CAST({whole("sum", "volume")} AS BIGINT) AS volume,
  min(date) AS first, max(date) AS through, CAST(count(*) AS INTEGER) AS sessions,
  coalesce(any_value(last_weekday) <= least({day}, any_value(newest))
    AND any_value(own_last) >= any_value(last), FALSE) AS complete
FROM period_days LEFT JOIN period_sessions USING (period)
GROUP BY entity_id, period
"""


def _day(day: date) -> str:
    return f"DATE '{day:%Y-%m-%d}'"
