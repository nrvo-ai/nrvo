from datetime import date

import duckdb
import pytest

from analysis.series import daily_sql, rollup_sql

D = date.fromisoformat


@pytest.fixture
def con():
    with duckdb.connect() as c:
        c.execute(
            "CREATE TABLE bars(entity_id VARCHAR, date DATE, open DOUBLE, high DOUBLE, low DOUBLE, close DOUBLE, "
            "volume BIGINT)"
        )
        c.execute("CREATE TABLE actions(entity_id VARCHAR, ex_date DATE, kind VARCHAR, ratio DOUBLE, amount DOUBLE)")
        yield c


def bars(con, *rows, entity="e"):
    for day, close, volume in rows:
        row = [entity, day, close, close + 1, close - 1, close, volume]
        con.execute("INSERT INTO bars VALUES (?, ?, ?, ?, ?, ?, ?)", row)


def split(con, day, ratio, entity="e"):
    con.execute("INSERT INTO actions VALUES (?, ?, 'split', ?, NULL)", [entity, day, ratio])


def dividend(con, day, amount, entity="e"):
    con.execute("INSERT INTO actions VALUES (?, ?, 'dividend', NULL, ?)", [entity, day, amount])


def daily(con, adjust, as_of, column="close", entity="e"):
    sql = daily_sql("bars", "actions", adjust, D(as_of))
    rows = con.execute(f"SELECT {column} FROM ({sql}) WHERE entity_id = ? ORDER BY date", [entity]).fetchall()
    return [r[0] if column == "volume" else pytest.approx(r[0]) for r in rows]


@pytest.fixture
def aapl(con):
    bars(con, ("2020-08-06", 455.61, 100), ("2020-08-07", 444.45, 100), ("2020-08-28", 499.23, 46907500))
    bars(con, ("2020-08-31", 129.04, 225702700), ("2020-09-01", 134.18, 151948100))
    split(con, "2020-08-31", 4.0)
    dividend(con, "2020-08-07", 0.82)
    return con


def test_split_as_of_the_day_before_on_and_after(aapl):
    raw = [455.61, 444.45, 499.23, 129.04, 134.18]
    adjusted = [113.9025, 111.1125, 124.8075, 129.04, 134.18]
    assert daily(aapl, "split", "2020-08-30") == raw[:3]  # the split is already in the table, and not looked at
    assert daily(aapl, "split", "2020-08-31") == adjusted[:4]
    assert daily(aapl, "split", "2020-09-01") == adjusted
    assert daily(aapl, "none", "2020-09-01") == raw
    assert daily(aapl, "split", "2020-08-30", "volume") == [100, 100, 46907500]
    assert daily(aapl, "split", "2020-08-31", "volume") == [400, 400, 187630000, 225702700]
    assert daily(aapl, "split", "2020-08-31", "high")[2] == 500.23 / 4


def test_full_takes_out_dividends_from_their_ex_date_on(aapl):
    kept = 1 - 0.82 / 455.61
    assert daily(aapl, "full", "2020-08-06") == [455.61]
    assert daily(aapl, "full", "2020-08-07") == [455.61 * kept, 444.45]
    assert daily(aapl, "full", "2020-09-01") == [455.61 * kept / 4, 111.1125, 124.8075, 129.04, 134.18]
    assert daily(aapl, "full", "2020-09-01", "volume") == daily(aapl, "split", "2020-09-01", "volume")


def test_two_splits_one_of_them_reverse(con):
    bars(con, ("2024-01-02", 100.0, 1000), ("2024-01-03", 50.0, 2000), ("2024-01-04", 500.0, 200))
    split(con, "2024-01-03", 2.0)
    split(con, "2024-01-04", 0.1)
    assert daily(con, "split", "2024-01-03") == [50.0, 50.0]
    assert daily(con, "split", "2024-01-04") == [500.0, 500.0, 500.0]
    assert daily(con, "split", "2024-01-04", "volume") == [200, 200, 200]


def test_dividend_on_the_ex_date_of_a_split(con):
    bars(con, ("2024-01-02", 100.0, 1), ("2024-01-03", 24.0, 4))
    split(con, "2024-01-03", 4.0)
    dividend(con, "2024-01-03", 1.0)  # per new share: 1 of the 25 a new share was worth
    assert daily(con, "full", "2024-01-03") == [24.0, 24.0]
    assert daily(con, "split", "2024-01-03") == [25.0, 24.0]


@pytest.mark.parametrize("ratio, close, amount", [(4.0, 25.0, 1.0), (0.1, 10.0, 5.0)])
def test_dividend_after_a_split_with_no_close_between(con, ratio, close, amount):
    bars(con, ("2024-01-02", close * ratio, 1), ("2024-01-04", close - amount, 1))
    split(con, "2024-01-03", ratio)
    dividend(con, "2024-01-04", amount)
    assert daily(con, "full", "2024-01-04") == [close - amount, close - amount]


def test_dividends_multiply_and_impossible_ones_are_left_out(con):
    bars(con, ("2024-01-02", 100.0, 1), ("2024-01-03", 50.0, 1), ("2024-01-04", 50.0, 1), ("2024-01-05", 1.0, 1))
    dividend(con, "2024-01-01", 5.0)  # no bar before it
    dividend(con, "2024-01-03", 10.0)
    dividend(con, "2024-01-04", 5.0)
    dividend(con, "2024-01-05", 50.0)
    assert daily(con, "full", "2024-01-05") == [81.0, 45.0, 50.0, 1.0]


def test_entities_do_not_mix(con):
    bars(con, ("2024-01-02", 100.0, 1), ("2024-01-03", 50.0, 2))
    bars(con, ("2024-01-02", 7.0, 1), ("2024-01-03", 8.0, 1), entity="other")
    split(con, "2024-01-03", 2.0)
    dividend(con, "2024-01-03", 3.5, entity="other")
    assert daily(con, "full", "2024-01-03") == [50.0, 50.0]
    assert daily(con, "full", "2024-01-03", entity="other") == [3.5, 8.0]


def rollup(con, interval, as_of, latest, adjust="split", entity="e"):
    """``latest``: the last session of the store, where the bars say nothing later."""
    sessions = (
        f"(SELECT date FROM bars UNION ALL SELECT DATE '{latest}')" if latest else "(SELECT date FROM bars LIMIT 0)"
    )
    sql = rollup_sql(f"({daily_sql('bars', 'actions', adjust, D(as_of))})", interval, D(as_of), sessions)
    rows = con.execute(
        f"SELECT * EXCLUDE (entity_id, first) FROM ({sql}) WHERE entity_id = ? ORDER BY date", [entity]
    ).fetchall()
    return [(str(r[0]), *r[1:6], str(r[6]), *r[7:]) for r in rows]


@pytest.fixture
def easter(con):
    """Two weeks around Good Friday 2024-03-29 (closed), with a 2:1 split on the Tuesday after."""
    bars(con, ("2024-03-25", 10.0, 1), ("2024-03-26", 14.0, 2), ("2024-03-27", 8.0, 3), ("2024-03-28", 12.0, 4))
    bars(con, ("2024-04-01", 12.0, 5), ("2024-04-02", 7.0, 6))
    split(con, "2024-04-02", 2.0)
    return con


def test_weeks_are_built_from_adjusted_days(easter):
    holiday_week = ("2024-03-25", 5.0, 7.5, 3.5, 6.0, 20, "2024-03-28", 4, True)
    partial_week = ("2024-04-01", 6.0, 8.0, 5.5, 7.0, 16, "2024-04-02", 2, False)
    assert rollup(easter, "1w", "2024-04-02", "2024-04-02") == [holiday_week, partial_week]


def test_complete_needs_the_last_weekday_behind_as_of_and_the_store(easter):
    def complete(as_of, latest, interval="1w"):
        return [r[-1] for r in rollup(easter, interval, as_of, latest)]

    assert complete("2024-03-28", "2024-04-02") == [False]
    assert complete("2024-03-29", "2024-03-28") == [False]  # the store cannot tell a holiday from a missing bar yet
    assert complete("2024-04-02", None) == [False, False]
    bars(easter, ("2024-04-05", 7.0, 1))
    assert complete("2024-04-30", "2024-04-05") == [True, True]


def test_months(easter):
    march = ("2024-03-01", 5.0, 7.5, 3.5, 6.0, 20, "2024-03-28", 4)
    april = ("2024-04-01", 6.0, 8.0, 5.5, 7.0, 16, "2024-04-30", 3)
    bars(easter, ("2024-04-30", 7.0, 0))
    # March 2024 ends on a Sunday: its last weekday is Friday the 29th.
    assert [r[-1] for r in rollup(easter, "1mo", "2024-04-29", "2024-04-29")] == [True, False]
    assert rollup(easter, "1mo", "2024-04-30", "2024-04-30") == [(*march, True), (*april, True)]
    assert rollup(easter, "1mo", "2024-03-28", "2024-03-28")[0][-1] is False


def test_a_period_that_the_assets_own_bars_stop_in_is_not_complete(con):
    """Others traded on to the Friday. Once it has a later bar too, the gap is one, and nothing is still to come."""
    bars(con, ("2024-03-04", 10.0, 1), ("2024-03-05", 11.0, 2))
    bars(con, ("2024-03-04", 5.0, 1), ("2024-03-08", 5.0, 1), ("2024-03-11", 5.0, 1), entity="other")
    assert [r[-1] for r in rollup(con, "1w", "2024-03-11", "2024-03-11")] == [False]
    assert [r[-1] for r in rollup(con, "1w", "2024-03-11", "2024-03-11", entity="other")] == [True, False]
    bars(con, ("2024-03-11", 11.0, 2))
    assert [r[-1] for r in rollup(con, "1w", "2024-03-11", "2024-03-11")] == [True, False]


def test_a_missing_value_is_missing_from_its_period(con):
    bars(con, ("2024-03-04", 10.0, 1), ("2024-03-05", 11.0, 2), ("2024-03-12", 11.0, 2), ("2024-03-13", 12.0, 3))
    con.execute("UPDATE bars SET open = NULL, volume = NULL WHERE date = '2024-03-04'")
    con.execute("UPDATE bars SET open = NULL, high = NULL WHERE date = '2024-03-13'")
    first, second = (r[1:6] for r in rollup(con, "1w", "2024-03-15", "2024-03-15"))
    assert first == (None, 12.0, 9.0, 11.0, None)
    assert second == (11.0, None, 10.0, 12.0, 5)


def test_bad_arguments():
    with pytest.raises(ValueError):
        daily_sql("bars", "actions", "dividends", D("2024-01-01"))
    with pytest.raises(ValueError):
        rollup_sql("bars", "1d", D("2024-01-01"), "bars")
