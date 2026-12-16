"""Bars: Yahoo's chart answer for one symbol, turned back into what was traded.

The answer is adjusted for every split up to today: prices, volumes and dividend amounts alike. Kept that way, each
new split would silently change all history, and an old day would show a price nobody saw then. So the splits after
each date, which the same answer lists, are taken out again here. That is only right when the source did apply them;
where the bars say it did not, or cannot say, the answer is rejected rather than guessed.

The source rounds what it has adjusted, and that rounding would tell of the later split: a close of 29.6249 where 29.625
was traded, or volumes that are all multiples of 8. So a price or a dividend becomes the simplest number the answer can
stand for, by one rule for every asset, and a volume any of those it can stand for. What the source has rounded away is
lost all the same: the more, the larger the splits since.
"""

import json
import math
import re
import zlib
from collections.abc import Sequence
from dataclasses import dataclass, field
from datetime import UTC, date, datetime, timedelta
from typing import Any, Literal
from urllib.parse import quote
from zoneinfo import ZoneInfo

from ..store.archive import Archive, Item, Member
from . import BadAnswer, item_name, storable
from .fetch import Answer

SOURCE, KIND = "yahoo", "bars"
PACK = 50  # answers per archive item

Window = Literal["1mo", "3mo", "1y", "full"]

# For some symbols Yahoo refuses daily bars of more than 100 years in one request. The oldest we know of are of 1962.
_FULL = timedelta(days=99 * 365)
# Splits at least this large move a close more than a normal day does, so the closes show whether they were applied.
_CHECK_UP, _CHECK_DOWN = 1.5, 0.67

_SOURCE_STEP = 0.6e-6  # half of the 6th decimal, to which the source rounds adjusted prices and dividends, and some
_ROUNDING = 1e-4  # how far prices of one bar may be out of order by rounding

# An error that is about us, whatever the status: codes and descriptions like "Unauthorized" and "Invalid Crumb".
_REFUSAL = re.compile(r"unauthori|forbidden|denied|crumb|cookie|too many|rate.?limit|unable to access|log.?in", re.I)
# What makes one of a bad request about the symbol: no data for the days asked for.
_NO_DATA = re.compile(r"\bdata\b", re.I)

_SYMBOL = re.compile(r"([A-Z]+)(?:([.$])([A-Z]?))?")
_SUFFIXES = {"W": "WT", "U": "UN", "R": "RT"}


class NoData(Exception):
    """Yahoo does not know the symbol."""


@dataclass
class Bars:
    """Raw daily bars as equally long columns, by date. Only ``close`` is never null. A price is above 0, and open and
    close are between low and high where there are both."""

    date: list[date] = field(default_factory=list)
    open: list[float | None] = field(default_factory=list)
    high: list[float | None] = field(default_factory=list)
    low: list[float | None] = field(default_factory=list)
    close: list[float] = field(default_factory=list)
    volume: list[int | None] = field(default_factory=list)


@dataclass(frozen=True)
class Split:
    """``ratio`` is new shares per old share: 4.0 for a 4:1 split, 0.1 for a 1:10 reverse split."""

    ex_date: date
    ratio: float


@dataclass(frozen=True)
class Dividend:
    """``amount`` per share as paid, in shares of the ex-date (after a split on that same day)."""

    ex_date: date
    amount: float


@dataclass(frozen=True)
class Chart:
    """``skipped`` counts the source's rows without a close. ``bars`` can be empty: a known symbol with no trades."""

    symbol: str
    currency: str | None
    first_trade_date: date | None
    bars: Bars
    splits: list[Split]
    dividends: list[Dividend]
    skipped: int


def yahoo_symbol(symbol: str) -> str | None:
    """Yahoo's spelling of a symbol from the listings files; None when there is no known one."""
    match = _SYMBOL.fullmatch(symbol)
    if not match:
        return None
    root, mark, suffix = match.groups()
    if mark is None:
        return root
    if mark == "$":
        return f"{root}-P{suffix}"
    return f"{root}-{_SUFFIXES.get(suffix, suffix)}" if suffix else None


def chart_url(symbol: str, now: datetime, window: Window) -> str:
    """``symbol`` is Yahoo's. ``full`` names its period: ``range=max`` may answer in weeks or months."""
    if window == "full":
        period = f"period1={int((now - _FULL).timestamp())}&period2={int(now.timestamp())}"
    else:
        period = f"range={window}"
    path = quote(symbol, safe="")
    return f"https://query1.finance.yahoo.com/v8/finance/chart/{path}?{period}&interval=1d&events=div,splits"


def is_wide(url: str | None) -> bool:
    """Whether the answer to ``url`` covers a year or more."""
    return bool(url) and ("range=1y" in url or "period1=" in url)


def judge(answer: Answer) -> Literal["chart", "nothing", "refused", "other"]:
    """What kind of answer it is, before anything is made of it: a chart; the source's word that it has nothing for this
    symbol; its word that it does not want us; or something else (a consent page, an error we do not know), which may
    mean either."""
    try:
        told = json.loads(answer.body)
        if answer.status == 200 and not told.get("finance") and not (chart := told["chart"]).get("error"):
            return "chart" if chart["result"] else "nothing"
        error = (told.get("chart") or told.get("finance"))["error"]
        code, description = str(error["code"]), str(error.get("description") or "")
    except (ValueError, KeyError, TypeError, AttributeError, RecursionError):
        return "other"
    if _REFUSAL.search(f"{code} {description}"):
        return "refused"
    if code == "Not Found" or (code in ("Bad Request", "Unprocessable Entity") and _NO_DATA.search(description)):
        return "nothing"
    return "other"


def complaint(answer: Answer) -> str:
    """Why an answer that is no chart is none, in a few words: the status, and the source's own if it is an error of
    the known form."""
    try:
        error = next(iter(json.loads(answer.body).values()))["error"]
        return storable(f"status {answer.status}: {error['code']}: {error['description']}")
    except (ValueError, KeyError, TypeError, AttributeError, RecursionError, StopIteration):
        return f"status {answer.status}"


def _not_found(error: Any) -> bool:
    return isinstance(error, dict) and error.get("code") == "Not Found"


def archive_bars(archive: Archive, answers: Sequence[tuple[str, str, Answer]], meta: dict | None = None) -> Item:
    """Archive up to ``PACK`` answers, as received, in one pack: ``(symbol, entity id, answer)``, the symbol as in
    the listings files."""
    if not 1 <= len(answers) <= PACK:
        raise ValueError(f"a pack holds 1 to {PACK} answers, not {len(answers)}")
    at = max(a.fetched_at for _, _, a in answers)
    members = [Member(f"{id}.json", a.body, a.url, a.fetched_at, symbol, id) for symbol, id, a in answers]
    day, name = at.astimezone(UTC).date(), item_name(at, "bars.zip")
    return archive.put_pack(SOURCE, day, name, members, kind=KIND, fetched_at=at, meta=meta)


def parse_chart(body: bytes, fetched_at: datetime) -> Chart:
    """The answer, unadjusted. ``fetched_at`` (aware) decides whether the last session had finished."""
    try:
        chart = json.loads(body)["chart"]
        error, results = chart.get("error"), chart.get("result")
    except (ValueError, KeyError, TypeError, AttributeError) as e:
        raise BadAnswer("not a chart answer") from e
    if error:
        code = error.get("code") if isinstance(error, dict) else error
        if _not_found(error):
            raise NoData(str(error.get("description") or code))
        raise BadAnswer(f"the source answered an error: {code}")
    try:
        (result,) = results
        return _parse(result, fetched_at)
    except (ValueError, KeyError, IndexError, TypeError, AttributeError, OverflowError, OSError) as e:
        raise BadAnswer(f"unexpected chart answer: {type(e).__name__}: {e}") from e


def _parse(result: dict[str, Any], fetched_at: datetime) -> Chart:
    meta = result["meta"]
    if meta.get("dataGranularity") != "1d":
        raise BadAnswer(f"bars are {meta.get('dataGranularity')!r}, not daily")
    zone = ZoneInfo(meta["exchangeTimezoneName"])

    def day(seconds: int) -> date:
        return datetime.fromtimestamp(seconds, UTC).astimezone(zone).date()

    events = result.get("events") or {}
    splits = _splits([(day(e["date"]), e) for e in (events.get("splits") or {}).values()])
    paid: dict[date, float] = {}
    for e in (events.get("dividends") or {}).values():
        ex_date, amount = day(e["date"]), _number(e["amount"])
        if amount is None or amount <= 0:
            raise BadAnswer(f"dividend of {e['amount']} on {ex_date}")
        paid[ex_date] = paid.get(ex_date, 0.0) + amount  # a regular and a special one on the same day

    rows, skipped = _rows(result, day)
    _check_applied(rows, splits)
    if rows and not _finished(rows[-1][0], meta, fetched_at, day):
        rows.pop()

    bars = Bars()
    for d, *prices, volume in rows:
        f = _factor(splits, d)
        open_, high, low, close = _in_order(*(_price(p, f) for p in prices))
        if not close:
            raise BadAnswer(f"a close of almost nothing on {d}")
        bars.date.append(d)
        bars.open.append(open_)
        bars.high.append(high)
        bars.low.append(low)
        bars.close.append(close)
        bars.volume.append(_shares(volume, f, f"{meta['symbol']}|{d}"))
    first, currency = meta.get("firstTradeDate"), meta.get("currency")
    if currency is not None and not re.fullmatch("[A-Za-z]{3}", currency):
        raise BadAnswer(f"currency {currency!r}")
    return Chart(
        symbol=meta["symbol"],
        currency=currency,
        first_trade_date=None if first is None else day(first),
        bars=bars,
        splits=splits,
        dividends=[Dividend(d, _amount(paid[d], _factor(splits, d))) for d in sorted(paid)],
        skipped=skipped,
    )


def _number(value: Any) -> float | None:
    if value is None:
        return None
    if isinstance(value, bool) or not isinstance(value, int | float) or not math.isfinite(value):
        raise BadAnswer(f"not a number: {value!r}")
    return float(value)


def _volume(value: Any) -> float | None:
    number = _number(value)
    if number is not None and number < 0:
        raise BadAnswer(f"a volume of {number:g}")
    return number


def _splits(events: list[tuple[date, dict[str, Any]]]) -> list[Split]:
    splits: dict[date, Split] = {}
    for ex_date, e in events:
        numerator, denominator = _number(e["numerator"]), _number(e["denominator"])
        if not numerator or not denominator or numerator < 0 or denominator < 0:
            raise BadAnswer(f"split {e['numerator']}:{e['denominator']} on {ex_date}")
        if ex_date in splits:
            raise BadAnswer(f"two splits on {ex_date}: one may be a repeat")
        ratio = numerator / denominator
        if not 1e-6 < ratio < 1e6:
            raise BadAnswer(f"split {e['numerator']}:{e['denominator']} on {ex_date}")
        splits[ex_date] = Split(ex_date, ratio)
    return [splits[d] for d in sorted(splits)]


def _rows(result: dict[str, Any], day) -> tuple[list[tuple], int]:
    """(date, open, high, low, close, volume) as sent, by date, without the rows that have no close."""
    stamps = result.get("timestamp") or []
    (quotes,) = result["indicators"]["quote"]
    columns = [quotes.get(name) or [] for name in ("open", "high", "low", "close", "volume")]
    if any(len(c) != len(stamps) for c in columns):
        raise BadAnswer("the columns are not equally long")
    rows: list[tuple] = []
    skipped = 0
    repeated = False
    for stamp, *values in zip(stamps, *columns, strict=True):
        d = day(stamp)
        row = (d, *map(_number, values[:4]), _volume(values[4]))
        if row[4] is None:
            skipped += 1
            continue
        if row[4] <= 0:
            raise BadAnswer(f"close of {row[4]} on {d}")
        if repeated or (rows and d < rows[-1][0]):
            raise BadAnswer(f"dates out of order at {d}")
        if rows and d == rows[-1][0]:  # a live session can come as a second row of the last date
            rows.pop()
            repeated = True
        rows.append(row)
    return rows, skipped


def _check_applied(rows: list[tuple], splits: list[Split]) -> None:
    """Refuse a split that the closes around it do not carry (nearer 1/ratio than 1), or that no bar follows yet."""
    if not rows:
        return
    gaps: dict[int, float] = {}  # splits between the same two bars count as one: the bars show only their product
    for s in splits:
        if s.ex_date <= rows[0][0]:
            continue
        after = next((i for i, row in enumerate(rows) if row[0] >= s.ex_date), None)
        if after is None:
            raise BadAnswer(f"no bar on or after the split of {s.ex_date}, so it may not be applied yet")
        gaps[after] = gaps.get(after, 1.0) * s.ratio
    for after, ratio in gaps.items():
        if _CHECK_DOWN < ratio < _CHECK_UP:
            continue
        moved = math.log(rows[after][4] / rows[after - 1][4])
        if abs(moved + math.log(ratio)) < abs(moved):
            raise BadAnswer(f"the split before {rows[after][0]} (ratio {ratio:g}) is not applied to the bars")


def _finished(last: date, meta: dict[str, Any], fetched_at: datetime, day) -> bool:
    """Whether the session of the last bar was over when the answer was made. Unknown counts as not over."""
    today = day(fetched_at.timestamp())
    if last > today:
        raise BadAnswer(f"a bar of {last}, after the download on {today}")
    if last < today:
        return True
    regular = (meta.get("currentTradingPeriod") or {}).get("regular")
    if not regular:
        return False
    session = day(regular["start"])
    return session > last or (session == last and fetched_at.timestamp() >= regular["end"])


def _factor(splits: list[Split], d: date) -> float:
    return math.prod(s.ratio for s in splits if s.ex_date > d)


def _shares(volume: float | None, factor: float, bar: str) -> int | None:
    """The shares traded. After a reverse split the source's number stands for several: of those one is drawn, always
    the same for a ``bar``, so that the numbers do not all share a factor."""
    if volume is None:
        return None
    raw = volume / factor
    if factor < 1 and volume:
        raw += (zlib.crc32(bar.encode()) / 2**32 - 0.5) / factor
    if raw >= 2**62:
        raise BadAnswer(f"a volume of {raw:g}")
    return round(raw)


def _price(value: float | None, factor: float) -> float | None:
    """The simplest price near the source's number: in cents, then in the fractions of a dollar that prices were in
    until 2001, then in ever more decimals. 4 of them at most from 1 up (the rest is noise of the source's 32-bit
    floats) and 6 below. The rule is the same for every ``factor``, only what is near is not."""
    if value is None:
        return None
    raw = value * factor
    if not math.isfinite(raw):
        raise BadAnswer(f"a price of {raw}")
    if raw <= 0:
        return None
    off, most = _SOURCE_STEP * factor + 1e-7 * raw, 4 if raw >= 1 else 6
    for near in (round(raw, 2), round(raw * 64) / 64, *(round(raw, n) for n in range(3, most))):
        if near > 0 and abs(near - raw) <= off:
            return round(near, most)
    return round(raw, most)


def _amount(value: float, factor: float) -> float:
    """A dividend as paid, in 4 decimals: the number with the fewest that the source's 6 can stand for. More would be
    there only when no split came later. One too small for them is 0.0001, not nothing."""
    raw = value * factor
    if not math.isfinite(raw):
        raise BadAnswer(f"a dividend of {raw}")
    # The 5th decimal is only there to round a half like 0.15625 the same way whatever the factor.
    near = (round(raw, n) for n in range(6))
    simple = next((x for x in near if x > 0 and abs(x - raw) <= _SOURCE_STEP * factor), raw)
    return max(round(simple, 4), 0.0001)


def _in_order(open_: float | None, high: float | None, low: float | None, close: float) -> tuple:
    """Open, high, low and close, without those that contradict the close: it is the one value every bar has. What is
    off by rounding only is put right."""
    if high is not None and high < close:
        high = close if high >= close * (1 - _ROUNDING) else None
    if low is not None and low > close:
        low = close if low <= close * (1 + _ROUNDING) else None
    if open_ is not None:
        if high is not None and open_ > high:
            high, open_ = (open_, open_) if open_ <= high * (1 + _ROUNDING) else (high, None)
        elif low is not None and open_ < low:
            low, open_ = (open_, open_) if open_ >= low * (1 - _ROUNDING) else (low, None)
    return open_, high, low, close
