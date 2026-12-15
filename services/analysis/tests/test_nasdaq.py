from datetime import UTC, date, datetime

import pytest

from analysis.ingest import BadAnswer
from analysis.ingest.nasdaq import Listing, parse_listings
from analysis.ingest.yahoo import yahoo_symbol

NASDAQ = """Symbol|Security Name|Market Category|Test Issue|Financial Status|Round Lot Size|ETF|NextShares
AAPL|Apple Inc. - Common Stock|Q|N|N|100|N|N
QQQ|Invesco QQQ Trust, Series 1|G|N|N|100|Y|N
ZVZZT|NASDAQ TEST STOCK|G|Y|N|100|N|N
File Creation Time: 0105202621:31|||||||
"""
OTHER = """ACT Symbol|Security Name|Exchange|CQS Symbol|ETF|Round Lot Size|Test Issue|NASDAQ Symbol
BRK.B|Berkshire Hathaway Inc. Common Stock |N|BRK.B|N|100|N|BRK.B
IMO|Imperial Oil Limited Common Stock|A|IMO|N|100|N|IMO
SPY|State Street SPDR S&P 500 ETF Trust|P|SPY|Y|100|N|SPY
CBOE|Cboe Global Markets, Inc. Common Stock|Z|CBOE|N|100|N|CBOE
ABC|Some IEX Company|V|ABC|N|100|N|ABC
TXS|Some Texas Company|F|TXS|N|100|N|TXS
NEW|On An Exchange We Do Not Know|K|NEW|N|100|N|NEW
ZZZTX|TXSE Test Stk 5 Common Stock|F|ZZZTX|N|40|Y|ZZZTX
File Creation Time: 0105202621:33||||||
"""


def parse(nasdaq=NASDAQ, other=OTHER):
    return parse_listings(nasdaq.replace("\n", "\r\n").encode(), other.replace("\n", "\r\n").encode())


def test_parses_both_files():
    listings = parse()
    assert listings.file_day == date(2026, 1, 5)
    assert listings.published_at == datetime(2026, 1, 6, 2, 33, tzinfo=UTC)
    assert listings.rows[0] == Listing("AAPL", "Apple Inc. - Common Stock", "Nasdaq", False)
    assert listings.rows[2].name == "Berkshire Hathaway Inc. Common Stock"
    assert {r.symbol: (r.exchange, r.etf) for r in listings.rows} == {
        "AAPL": ("Nasdaq", False),
        "QQQ": ("Nasdaq", True),
        "BRK.B": ("NYSE", False),
        "IMO": ("NYSE American", False),
        "SPY": ("NYSE Arca", True),
        "CBOE": ("Cboe BZX", False),
        "ABC": ("IEX", False),
        "TXS": ("Texas Stock Exchange", False),
        "NEW": ("K", False),
    }


def test_summer_time():
    listings = parse(NASDAQ.replace("01052026", "07062026"), OTHER.replace("01052026", "07062026"))
    assert listings.published_at == datetime(2026, 7, 7, 1, 33, tzinfo=UTC)


@pytest.mark.parametrize(
    ("other", "reason"),
    [
        (OTHER[: OTHER.index("File Creation")], "cut short"),
        (OTHER[: OTHER.index("21:33")], "cut short"),
        (OTHER.replace("01052026", "13452026"), "creation time"),
        (OTHER.replace("01052026", "01062026"), "two days"),
        (OTHER.replace("ACT Symbol", "Symbol"), "header"),
        ("", "header"),
        ("<html>busy</html>", "header"),
        (OTHER.replace("IMO|Imperial", "Imperial"), "fields"),
        (OTHER.replace("ABC|Some", "AAPL|Some"), "twice"),
    ],
)
def test_refuses_a_file_that_is_not_whole(other, reason):
    with pytest.raises(BadAnswer, match=reason):
        parse(other=other)


@pytest.mark.parametrize(
    ("symbol", "expected"),
    [
        ("AAPL", "AAPL"),
        ("BRK.B", "BRK-B"),
        ("MKC.V", "MKC-V"),
        ("ABR$D", "ABR-PD"),
        ("NEE$U", "NEE-PU"),
        ("ETI$", "ETI-P"),
        ("AAC.W", "AAC-WT"),
        ("AAC.U", "AAC-UN"),
        ("AIIA.R", "AIIA-RT"),
        ("ABC$A.W", None),
        ("ABC.", None),
        ("A B", None),
        ("", None),
    ],
)
def test_yahoo_symbol(symbol, expected):
    assert yahoo_symbol(symbol) == expected
