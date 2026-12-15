import json
from datetime import UTC, date, datetime
from zoneinfo import ZoneInfo

import pytest

from analysis.ingest import BadAnswer
from analysis.ingest.yahoo import Dividend, NoData, Split, chart_url, parse_chart

NEW_YORK = ZoneInfo("America/New_York")
LATER = datetime(2026, 1, 5, 23, tzinfo=UTC)


def at(day, hour=9, minute=30):
    return int(datetime.fromisoformat(day).replace(hour=hour, minute=minute, tzinfo=NEW_YORK).timestamp())


def answer(bars, splits=(), dividends=(), session="2026-01-05", **meta):
    """``bars``: (day, close, volume), with open, high and low derived from the close."""
    closes = [b[1] for b in bars]

    def times(k):
        return [None if c is None else c * k for c in closes]

    quote = {"open": closes, "high": times(1.01), "low": times(0.99), "close": closes, "volume": [b[2] for b in bars]}
    result = {
        "meta": {
            "symbol": "AAPL",
            "currency": "USD",
            "firstTradeDate": 345479400,
            "exchangeTimezoneName": "America/New_York",
            "dataGranularity": "1d",
            "currentTradingPeriod": {"regular": {"start": at(session), "end": at(session, 16, 0)}},
            **meta,
        },
        "timestamp": [at(b[0]) for b in bars],
        "events": {
            "splits": {str(at(d)): {"date": at(d), "numerator": n, "denominator": m} for d, n, m in splits},
            "dividends": {str(at(d)): {"date": at(d), "amount": a} for d, a in dividends},
        },
        "indicators": {"quote": [quote]},
    }
    return json.dumps({"chart": {"result": [result], "error": None}}).encode()


AAPL = [
    ("2020-08-07", 111.11250305175781, 198045600),
    ("2020-08-28", 124.80750274658203, 187630000),
    ("2020-08-31", 129.0399932861328, 225702700),
]


def test_split_and_dividend_are_taken_out():
    chart = parse_chart(answer(AAPL, [("2020-08-31", 4, 1)], [("2020-08-07", 0.205)]), LATER)
    assert (chart.symbol, chart.currency, chart.first_trade_date) == ("AAPL", "USD", date(1980, 12, 12))
    assert chart.bars.date == [date(2020, 8, 7), date(2020, 8, 28), date(2020, 8, 31)]
    assert chart.bars.close == [444.45, 499.23, 129.04]
    assert chart.bars.open == chart.bars.close
    assert chart.bars.volume == [49511400, 46907500, 225702700]
    assert chart.splits == [Split(date(2020, 8, 31), 4.0)]
    assert chart.dividends == [Dividend(date(2020, 8, 7), 0.82)]
    assert chart.skipped == 0


def test_two_splits_multiply():
    bars = [("2014-06-06", 20.0, 2800), ("2014-06-09", 21.0, 400), ("2020-08-28", 25.0, 400), ("2020-08-31", 25.5, 90)]
    chart = parse_chart(answer(bars, [("2020-08-31", 4, 1), ("2014-06-09", 7, 1)], [("2014-06-06", 0.1)]), LATER)
    assert chart.bars.close == [560.0, 84.0, 100.0, 25.5]
    assert chart.bars.volume == [100, 100, 100, 90]
    assert [s.ratio for s in chart.splits] == [7.0, 4.0]
    assert chart.dividends == [Dividend(date(2014, 6, 6), 2.8)]


def test_reverse_split_and_small_prices():
    bars = [("2025-03-03", 5.0, 100), ("2025-03-04", 5.1234561, 70)]
    chart = parse_chart(answer(bars, [("2025-03-04", 1, 10)]), LATER)
    assert chart.bars.close == [0.5, 5.1235]
    assert chart.bars.volume == [1000, 70]
    assert chart.bars.low == [0.495, round(5.1234561 * 0.99, 4)]
    tiny = parse_chart(answer([("2025-03-03", 0.12345678, 1)]), LATER)
    assert tiny.bars.close == [0.123457]


def test_dividend_on_the_ex_date_of_a_split_is_per_new_share():
    bars = [("2025-03-03", 25.0, 400), ("2025-03-04", 25.0, 400)]
    chart = parse_chart(answer(bars, [("2025-03-04", 4, 1)], [("2025-03-04", 0.25)]), LATER)
    assert chart.dividends == [Dividend(date(2025, 3, 4), 0.25)]


@pytest.mark.parametrize(
    ("before", "after", "split"),
    [(499.23, 129.04, (4, 1)), (0.5, 5.1, (1, 10)), (30.0, 20.5, (3, 2))],
)
def test_split_not_applied_is_rejected(before, after, split):
    bars = [("2025-03-03", before, 1), ("2025-03-04", None, None), ("2025-03-05", after, 1)]
    with pytest.raises(BadAnswer, match="not applied"):
        parse_chart(answer(bars, [("2025-03-04", *split)]), LATER)


def test_small_split_is_not_judged_by_the_closes():
    bars = [("2025-03-03", 10.0, 105), ("2025-03-04", 9.5, 100)]
    chart = parse_chart(answer(bars, [("2025-03-04", 21, 20)]), LATER)
    assert chart.bars.close == [10.5, 9.5]


def test_split_without_a_bar_after_it_is_rejected():
    with pytest.raises(BadAnswer, match="no bar on or after"):
        parse_chart(answer(AAPL[:2], [("2020-08-31", 4, 1)]), LATER)


def test_split_before_the_window_changes_nothing():
    chart = parse_chart(answer(AAPL[2:], [("2020-08-31", 4, 1)]), LATER)
    assert chart.bars.close == [129.04]


@pytest.mark.parametrize("granularity", ["1wk", "1mo", "3mo", None])
def test_coarse_granularity_is_refused(granularity):
    with pytest.raises(BadAnswer, match="not daily"):
        parse_chart(answer(AAPL, dataGranularity=granularity), LATER)


def test_unfinished_session_is_dropped():
    bars = [("2026-01-02", 10.0, 1), ("2026-01-05", 11.0, 1)]
    before, after = date(2026, 1, 2), date(2026, 1, 5)

    def days(hour, minute=0, **kwargs):
        now = datetime(2026, 1, 5, hour, minute, tzinfo=NEW_YORK)
        return parse_chart(answer(bars, **kwargs), now).bars.date

    assert days(15, 59) == [before]
    assert days(16) == [before, after]
    assert days(20, session="2026-01-06") == [before, after]  # the source already shows the next session
    assert days(20, currentTradingPeriod=None) == [before]
    with pytest.raises(BadAnswer, match="after the download"):
        parse_chart(answer(bars), datetime(2026, 1, 4, 12, tzinfo=UTC))


def test_an_unfinished_session_still_shows_that_the_split_is_applied():
    bars = [("2026-01-02", 25.0, 400), ("2026-01-05", 26.0, 1)]
    chart = parse_chart(answer(bars, [("2026-01-05", 4, 1)]), datetime(2026, 1, 5, 12, tzinfo=NEW_YORK))
    assert chart.bars.close == [100.0]
    assert chart.splits == [Split(date(2026, 1, 5), 4.0)]


def test_null_closes_and_a_repeated_last_date():
    bars = [("2025-03-03", 10.0, 1), ("2025-03-04", None, None), ("2025-03-05", 11.0, 1), ("2025-03-05", 12.0, None)]
    chart = parse_chart(answer(bars), LATER)
    assert chart.bars.close == [10.0, 12.0]
    assert chart.bars.volume == [1, None]
    assert chart.skipped == 1


@pytest.mark.parametrize("last", ["2025-03-05", "2025-03-04"])
def test_dates_out_of_order_are_rejected(last):
    bars = [("2025-03-03", 10.0, 1), ("2025-03-05", 11.0, 1), ("2025-03-05", 12.0, 1), (last, 12.0, 1)]
    with pytest.raises(BadAnswer, match="out of order"):
        parse_chart(answer(bars), LATER)


def test_known_symbol_without_bars():
    body = json.loads(answer([]))
    del body["chart"]["result"][0]["timestamp"], body["chart"]["result"][0]["events"]
    body["chart"]["result"][0]["indicators"]["quote"] = [{}]
    assert parse_chart(json.dumps(body).encode(), LATER).bars.date == []


def test_no_data_and_bad_answers():
    def error(code):
        return json.dumps({"chart": {"result": None, "error": {"code": code, "description": "why"}}}).encode()

    with pytest.raises(NoData, match="why"):
        parse_chart(error("Not Found"), LATER)
    one = answer([("2025-03-03", 0.0, 1)])
    bad = [error("Internal"), b"<html>", b"[]", b'{"chart":{"result":[],"error":null}}', one]
    for body in bad:
        with pytest.raises(BadAnswer):
            parse_chart(body, LATER)


def test_chart_url():
    now = datetime(2026, 1, 5, tzinfo=UTC)
    base = "https://query1.finance.yahoo.com/v8/finance/chart/"
    tail = "&interval=1d&events=div,splits"
    assert chart_url("BRK-B", now, "full") == f"{base}BRK-B?period1=-2208988800&period2=1767571200{tail}"
    assert chart_url("A/B", now, "3mo") == f"{base}A%2FB?range=3mo{tail}"
