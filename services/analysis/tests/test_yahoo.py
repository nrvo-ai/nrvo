import json
import struct
from datetime import UTC, date, datetime, timedelta
from zoneinfo import ZoneInfo

import pytest

from analysis.ingest import BadAnswer
from analysis.ingest.fetch import Answer
from analysis.ingest.yahoo import Dividend, NoData, Split, chart_url, is_wide, judge, parse_chart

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
    assert abs(chart.bars.volume[0] - 1000) <= 5 and chart.bars.volume[1] == 70
    assert chart.bars.low == [0.495, round(5.1234561 * 0.99, 4)]
    tiny = parse_chart(answer([("2025-03-03", 0.12345678, 1)]), LATER)
    assert tiny.bars.close == [0.123457]


def test_old_prices_and_dividends_are_what_was_traded():
    """As the source gives them, adjusted and rounded to 6 decimals (and 32 bits), for 224 new shares per old one. An
    old price of 29.6249, or a dividend of 0.120064, would tell that a split came later."""
    traded = [28.75, 29.625, 30.875, 31.0, 28.8125, 35.0, 34.5156]
    days = [f"1987-05-{d:02}" for d in range(4, 4 + len(traded))]
    bars = [
        (d, struct.unpack("f", struct.pack("f", round(c / 224, 6)))[0], 224) for d, c in zip(days, traded, strict=True)
    ]
    bars.append(("2020-08-31", 129.0399932861328, 1))
    splits = [("1987-06-16", 2, 1), ("2000-06-21", 4, 1), ("2014-06-09", 7, 1), ("2020-08-31", 4, 1)]
    paid = [(days[0], round(0.12 / 224, 6)), (days[1], round(0.3333 / 224, 6)), (days[2], round(1.5 / 224, 6))]
    chart = parse_chart(answer(bars, splits, paid), LATER)
    assert chart.bars.close[:-1] == traded and chart.bars.volume[:-1] == [1] * len(traded)
    assert [d.amount for d in chart.dividends] == [0.12, 0.3333, 1.5]


def in_32_bits(price, factor=1):
    """As the source gives a price that it has adjusted."""
    return struct.unpack("f", struct.pack("f", round(price / factor, 6)))[0]


# In ticks of 1/32 and 1/64, in cents, and below a dollar in hundredths of a cent.
TRADED = [
    *(20 + k / 32 for k in range(32)),
    *(37 + k / 64 for k in range(64)),
    *(101 + k / 100 for k in range(0, 100, 7)),
    *(k / 64 for k in range(9, 64)),
    *(round(0.1003 + k * 0.0331, 4) for k in range(27)),
]


@pytest.mark.parametrize("factor", [2, 7, 60, 112, 224])
def test_old_prices_do_not_show_whether_a_split_came_later(factor):
    """The same trading, of an asset that was split later and of one that never was: the same stored prices."""
    days = [str(date(1998, 1, 1) + timedelta(days=i)) for i in range(len(TRADED))]
    later = ("2020-08-31", 50.0, 1)
    plain = parse_chart(answer([*((d, in_32_bits(p), 1) for d, p in zip(days, TRADED, strict=True)), later]), LATER)
    given = [(d, in_32_bits(p, factor), factor) for d, p in zip(days, TRADED, strict=True)]
    split = parse_chart(answer([*given, later], [("2020-08-31", factor, 1)]), LATER)
    exact = len(TRADED) if factor < 100 else len(TRADED) - 27  # the last 27: see the next test
    assert split.bars.close[:exact] == plain.bars.close[:exact] and split.bars.open[:exact] == plain.bars.open[:exact]
    assert all(round(p, 4 if p >= 1 else 6) == p for p in split.bars.close)


def test_a_price_is_only_as_exact_as_the_source():
    """After 1000 new shares for one, the source's 6th decimal is a tenth of a cent: that cannot be told back. Prices
    below a dollar lose their 4th decimal after 100 for one."""
    days = ["1998-01-05", "1998-01-06"]
    given = [(d, in_32_bits(p, 1000), 1) for d, p in zip(days, (10.1237, 0.7306), strict=True)]
    bars = parse_chart(answer([*given, ("2020-08-31", 50.0, 1)], [("2020-08-31", 1000, 1)]), LATER).bars
    assert bars.close[:2] == [10.124, 0.731]


@pytest.mark.parametrize("factor", [2, 3, 4, 7, 8, 28])
def test_old_dividends_do_not_show_whether_a_split_came_later(factor):
    """Amounts with 2 to 6 decimals, halves and 32nds: the same stored ones, all in 4 decimals at most."""
    paid = [0.0425, 0.12, 0.15625, 0.21875, 0.16875, 0.171875, 0.3333, 1.993107, 0.083333, 0.416667, 0.123456, 0.00003]
    days = [str(date(1998, 1, 1) + timedelta(days=i)) for i in range(len(paid))]
    bars = [*((d, 10.0, 1) for d in days), ("2020-08-31", 10.0, 1)]

    def amounts(f, splits):
        given = [(d, round(a / f, 6)) for d, a in zip(days, paid, strict=True) if round(a / f, 6)]
        return [d.amount for d in parse_chart(answer(bars, splits, given), LATER).dividends]

    plain = amounts(1, [])
    assert plain == [0.0425, 0.12, 0.1562, 0.2188, 0.1688, 0.1719, 0.3333, 1.9931, 0.0833, 0.4167, 0.1235, 0.0001]
    split = amounts(factor, [("2020-08-31", factor, 1)])
    assert len(split) >= len(paid) - 1  # the smallest can be 0 at the source
    off = 0 if factor < 10 else 1.01e-4  # from there on the source's rounding can tip the last decimal
    assert all(abs(a - b) <= off and round(a, 4) == a for a, b in zip(split, plain, strict=False))


def error(status, code, description, kind="chart"):
    return Answer(status, json.dumps({kind: {"result": None, "error": {"code": code, "description": description}}})
                  .encode(), "u", LATER)  # fmt: skip


# Yahoo's own words, of December 2026.
TOO_LONG = (
    "1d data not available for startTime=-2208988800 and endTime=1797385736. Only 100 years worth of day granularity "
    "data are allowed to be fetched per request."
)


@pytest.mark.parametrize(
    ("given", "kind"),
    [
        (Answer(200, answer([("2025-03-03", 1.0, 1)]), "u", LATER), "chart"),
        (Answer(200, b'{"chart":{"result":[],"error":null}}', "u", LATER), "nothing"),
        (Answer(200, b'{"chart":{"result":null,"error":null}}', "u", LATER), "nothing"),
        (error(404, "Not Found", "No data found, symbol may be delisted"), "nothing"),
        (error(400, "Bad Request", "Data doesn't exist for startDate = 1, endDate = 2"), "nothing"),
        (error(422, "Unprocessable Entity", TOO_LONG), "nothing"),
        (error(400, "Bad Request", 'Missing value for the "interval" argument'), "other"),
        (error(500, "Internal Server Error", "data store"), "other"),
        (error(200, "Unauthorized", "Invalid Crumb", "finance"), "refused"),
        (error(400, "Bad Request", "Invalid cookie, no data for you"), "refused"),
        (error(200, "Too Many Requests", "Rate limited"), "refused"),
        (error(404, "Unauthorized", "User is unable to access this feature"), "refused"),
        (Answer(200, b"<html>", "u", LATER), "other"),
        (Answer(200, b"[]", "u", LATER), "other"),
        (Answer(200, b"null", "u", LATER), "other"),
    ],
)
def test_judge(given, kind):
    assert judge(given) == kind


def test_volumes_do_not_show_a_later_reverse_split():
    days = [str(date(2024, 1, 1) + timedelta(days=i)) for i in range(200)]
    bars = [(d, 8.0, 1000 + 7 * i) for i, d in enumerate(days)]
    read = [parse_chart(answer([*bars, ("2025-03-04", 8.0, 1)], [("2025-03-04", 1, 8)]), LATER) for _ in range(2)]
    assert read[0] == read[1]
    volumes = read[0].bars.volume[:-1]
    assert {v % 8 for v in volumes} == set(range(8))
    # Each is one that the source's number stands for.
    assert all(abs(v - 8 * given) <= 4 for v, (_, _, given) in zip(volumes, bars, strict=True))


def test_prices_that_cannot_be_are_left_out():
    def parse(**values):
        body = json.loads(answer([("2025-03-03", 10.0, 5), ("2025-03-04", 10.0, 5)]))
        body["chart"]["result"][0]["indicators"]["quote"][0] |= {k: [v, 10.0] for k, v in values.items()}
        bars = parse_chart(json.dumps(body).encode(), LATER).bars
        return bars.open[0], bars.high[0], bars.low[0], bars.close[0]

    assert parse(open=0, high=0, low=0) == (None, None, None, 10.0)
    assert parse(low=-1) == (10.0, 10.1, None, 10.0)
    assert parse(high=9.0) == (10.0, None, 9.9, 10.0)
    assert parse(low=11.0) == (10.0, 10.1, None, 10.0)
    assert parse(open=12.0) == (None, 10.1, 9.9, 10.0)
    assert parse(open=10.0004, high=9.9996, low=10.0003) == (10.0004, 10.0004, 10.0, 10.0)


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
    assert chart_url("BRK-B", now, "full") == f"{base}BRK-B?period1=-1354492800&period2=1767571200{tail}"
    assert chart_url("A/B", now, "3mo") == f"{base}A%2FB?range=3mo{tail}"


@pytest.mark.parametrize("year", [2026, 2027, 2040, 2055])
def test_the_full_window_is_shorter_than_100_years_and_has_all_there_is(year):
    now = datetime(year, 12, 31, 23, 59, tzinfo=UTC)
    url = chart_url("KO", now, "full")
    start = datetime.fromtimestamp(int(url.partition("period1=")[2].partition("&")[0]), UTC)
    assert now.replace(year=year - 100) + timedelta(days=300) < start < datetime(1962, 1, 1, tzinfo=UTC)
    assert is_wide(url)
