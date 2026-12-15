import io
from datetime import date

import pytest
import xlwt

from analysis.ingest import BadAnswer
from analysis.ingest.gscpi import parse_gscpi

ROWS = [("31-Jan-2024", -0.25), ("29-Feb-2024", 0.1), ("31-Mar-2024", 0.5)]


def workbook(rows=ROWS, sheet="GSCPI Monthly Data", header=("Date", "GSCPI")):
    book = xlwt.Workbook()
    s = book.add_sheet(sheet)
    for i, row in [(0, header), *enumerate(rows, start=5)]:
        for j, value in enumerate(row):
            s.write(i, j, value)
    out = io.BytesIO()
    book.save(out)
    return out.getvalue()


def test_parses_months():
    assert parse_gscpi(workbook()) == [(date(2024, 1, 31), -0.25), (date(2024, 2, 29), 0.1), (date(2024, 3, 31), 0.5)]


@pytest.mark.parametrize(
    ("body", "reason"),
    [
        (b"<html>", "not an .xls"),
        (workbook(sheet="Data"), "no sheet"),
        (workbook(header=("Date", "Index")), "header"),
        (workbook(rows=[]), "no values"),
        (workbook(rows=[("2024-01-31", 1.0)]), "not a date"),
        (workbook(rows=[(45322.0, 1.0)]), "not a date"),
        (workbook(rows=[("31-Feb-2024", 1.0)]), "no such day"),
        (workbook(rows=[("30-Jan-2024", 1.0)]), "end of a month"),
        (workbook(rows=[("31-Jan-2024", "n/a")]), "not a number"),
        (workbook(rows=[ROWS[0], ROWS[2]]), "does not follow"),
        (workbook(rows=[ROWS[0], ("", ""), ROWS[1]]), "not a number"),
    ],
)
def test_refuses_another_layout(body, reason):
    with pytest.raises(BadAnswer, match=reason):
        parse_gscpi(body)
