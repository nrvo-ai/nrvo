"""Drivers: the New York Fed's Global Supply Chain Pressure Index, a legacy .xls with one value a month.

Each release restates the whole history, so a release that is laid out differently must fail here and not load as a
revision of everything.
"""

import io
import re
from datetime import UTC, date, timedelta

import xlrd

from ..store.archive import Archive, Item
from . import BadAnswer, item_name
from .fetch import Answer

SOURCE, KIND = "nyfed", "gscpi"
NAME = "NY Fed Global Supply Chain Pressure Index (GSCPI)"

GSCPI_URL = "https://www.newyorkfed.org/medialibrary/research/interactives/gscpi/downloads/gscpi_data.xlsx"

_SHEET = "GSCPI Monthly Data"
_HEADER = ["Date", "GSCPI"]
_DATE = re.compile(r"(\d{2})-([A-Z][a-z]{2})-(\d{4})")
_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]


def archive_gscpi(archive: Archive, answer: Answer, meta: dict | None = None) -> Item:
    at = answer.fetched_at
    day, name = at.astimezone(UTC).date(), item_name(at, "gscpi.xls")
    return archive.put(SOURCE, day, name, answer.body, kind=KIND, url=answer.url, fetched_at=at, meta=meta)


def parse_gscpi(body: bytes) -> list[tuple[date, float]]:
    """``(month end, value)`` for every month in the file, oldest first."""
    try:
        book = xlrd.open_workbook(file_contents=body, logfile=io.StringIO())
    except Exception as e:  # xlrd fails in many ways on bytes that are not a workbook
        raise BadAnswer(f"not an .xls workbook: {type(e).__name__}: {e}") from e
    if _SHEET not in book.sheet_names():
        raise BadAnswer(f"no sheet {_SHEET!r}, only {book.sheet_names()}")
    sheet = book.sheet_by_name(_SHEET)
    rows = [[c for c in sheet.row(i)] for i in range(sheet.nrows)]
    if not rows or [c.value for c in rows[0]] != _HEADER:
        raise BadAnswer(f"unexpected header {[c.value for c in rows[0]] if rows else []}")
    filled = [i for i, row in enumerate(rows) if i and any(c.value != "" for c in row)]
    if not filled:
        raise BadAnswer("no values")
    values: list[tuple[date, float]] = []
    # Blank rows are expected between the header and the first month, and harmless at the end; a gap is not.
    for i in range(filled[0], filled[-1] + 1):
        when, value = rows[i]
        if value.ctype != xlrd.XL_CELL_NUMBER:
            raise BadAnswer(f"row {i + 1}: {value.value!r} is not a number")
        month_end = _month_end(when, i + 1)
        if values and month_end != _next_month_end(values[-1][0]):
            raise BadAnswer(f"row {i + 1}: {month_end} does not follow {values[-1][0]}")
        values.append((month_end, float(value.value)))
    return values


def _month_end(cell: xlrd.sheet.Cell, row: int) -> date:
    match = _DATE.fullmatch(cell.value) if cell.ctype == xlrd.XL_CELL_TEXT else None
    if not match or match[2] not in _MONTHS:
        raise BadAnswer(f"row {row}: {cell.value!r} is not a date like 31-Jan-1998")
    try:
        day = date(int(match[3]), _MONTHS.index(match[2]) + 1, int(match[1]))
    except ValueError as e:
        raise BadAnswer(f"row {row}: no such day {cell.value!r}") from e
    if (day + timedelta(days=1)).day != 1:
        raise BadAnswer(f"row {row}: {cell.value!r} is not the end of a month")
    return day


def _next_month_end(day: date) -> date:
    return (day + timedelta(days=32)).replace(day=1) - timedelta(days=1)
