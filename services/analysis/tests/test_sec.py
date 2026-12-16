import json
from datetime import UTC, date, datetime

import pytest

from analysis.ingest import BadAnswer, sec
from analysis.ingest.fetch import Answer
from analysis.ingest.sec import AnnualFiling, FormerName, Page, TickerRow
from analysis.store.archive import Archive

CIK, ACCESSION = "0000000042", "0000000042-25-000007"
AT = datetime(2026, 1, 5, 21, 30, tzinfo=UTC)


# -- URLs and the archive --------------------------------------------------------------------


def test_urls():
    assert sec.submissions_url(CIK) == "https://data.sec.gov/submissions/CIK0000000042.json"
    page = "CIK0000000042-submissions-001.json"
    assert sec.page_url(page) == f"https://data.sec.gov/submissions/{page}"
    assert sec.filing_url(CIK, ACCESSION) == f"https://www.sec.gov/Archives/edgar/data/42/{ACCESSION}.txt"
    for bad in (
        lambda: sec.submissions_url("42"),
        lambda: sec.page_url("../x.json"),
        lambda: sec.filing_url(CIK, "../../x"),
    ):
        with pytest.raises(ValueError):
            bad()


def test_archive(tmp_path):
    archive = Archive(tmp_path)

    def answer(body):
        return Answer(200, body, "https://data.sec.gov/x", AT)

    item = sec.archive_tickers(archive, answer(b"{}"))
    assert (item.source, item.kind, item.day, archive.read(item)) == ("sec", "tickers", date(2026, 1, 5), b"{}")
    page = "CIK0000000042-submissions-001.json"
    packs = [
        (sec.archive_submissions, "submissions", CIK),
        (sec.archive_pages, "pages", page),
        (sec.archive_headers, "headers", ACCESSION),
    ]
    for put, kind, key in packs:
        item = put(archive, [(key, "e_one", answer(b"1"))], meta={"more": 1})
        ((_, body, entry),) = archive.members(item)
        assert (item.source, item.kind, body, item.meta["more"]) == ("sec", kind, b"1", 1)
        assert (entry["symbol"], entry["entityId"], entry["url"]) == (key, "e_one", "https://data.sec.gov/x")
        assert item.meta.get("firstBytes") == (32768 if kind == "headers" else None)
        with pytest.raises(ValueError):
            put(archive, [])


def test_one_filing_of_two_companies_fits_in_one_pack(tmp_path):
    archive = Archive(tmp_path)
    both = [(ACCESSION, id, Answer(200, id.encode(), "https://www.sec.gov/x", AT)) for id in ("e_one", "e_two")]
    item = sec.archive_headers(archive, both)
    assert [(body.decode(), m["entityId"]) for _, body, m in archive.members(item)] == [("e_one",) * 2, ("e_two",) * 2]


# -- the tickers list ------------------------------------------------------------------------


def tickers(*rows, fields=("cik", "name", "ticker", "exchange")):
    return json.dumps({"fields": fields, "data": rows}).encode()


@pytest.fixture
def short(monkeypatch):
    monkeypatch.setattr(sec, "MIN_TICKERS", 1)


def test_tickers(short):
    rows = [[42, "Alpha Corp", "ALPH", "Nasdaq"], [42, "Alpha Corp", "ALPH-PA", None], [7, "Beta Inc", "BETA", "NYSE"]]
    expected = [
        TickerRow("0000000042", "Alpha Corp", "ALPH", "Nasdaq"),
        TickerRow("0000000042", "Alpha Corp", "ALPH-PA", None),
        TickerRow("0000000007", "Beta Inc", "BETA", "NYSE"),
    ]
    assert sec.parse_tickers(tickers(*rows)) == expected
    turned = tickers(*[r[::-1] for r in rows], fields=("exchange", "ticker", "name", "cik"))
    assert sec.parse_tickers(turned) == expected


def test_tickers_repeated_missing_or_of_two_companies(short):
    body = tickers(
        [42, "Alpha Corp", "ALPH", "Nasdaq"],
        [42, "Alpha Corp", "ALPH", "Nasdaq"],
        [8, "Gamma Inc", None, None],
        [7, "Beta Inc", "BOTH", "NYSE"],
        [9, "Delta Inc", "BOTH", "NYSE"],
    )
    assert [r.ticker for r in sec.parse_tickers(body)] == ["ALPH"]


def test_a_short_tickers_list_is_refused():
    with pytest.raises(BadAnswer, match="implausibly short"):
        sec.parse_tickers(tickers([42, "Alpha Corp", "ALPH", "Nasdaq"]))


@pytest.mark.parametrize(
    "body",
    [
        b"<html>",
        b"[]",
        b"{}",
        tickers(),
        tickers([42, "Alpha Corp", "ALPH", None], fields=("cik", "name", "ticker", "market")),
        tickers([42, "Alpha Corp", "ALPH"]),
        tickers(["x", "Alpha Corp", "ALPH", None]),
        tickers([True, "Alpha Corp", "ALPH", None]),
        tickers([42, None, "ALPH", None]),
        tickers([42, "Alpha \ud800", "ALPH", None]),
    ],
)
def test_unknown_tickers_lists_are_refused(short, body):
    with pytest.raises(BadAnswer):
        sec.parse_tickers(body)


@pytest.mark.parametrize(
    ("theirs", "ours"),
    [
        ("AAPL", "AAPL"),
        ("BRK-B", "BRK.B"),
        ("ABR-PD", "ABR$D"),
        ("ABR-PAA", "ABR$AA"),
        ("ABR-P", "ABR$"),
        # A warrant, unit or right, or a class with the same letter: not certain.
        ("ABC-WT", None),
        ("ABC-UN", None),
        ("ABC-U", None),
        ("ABC-W", None),
        ("ABC-R", None),
        ("ABC-RI", None),
        ("ABC-B-C", None),
        ("abc", None),
        ("ABC.B", None),
        ("", None),
    ],
)
def test_our_symbol(theirs, ours):
    assert sec.our_symbol(theirs) == ours


# -- submissions -----------------------------------------------------------------------------


def columns(*rows):
    names = ("accessionNumber", "filingDate", "form")
    return {**{n: [r[i] for r in rows] for i, n in enumerate(names)}, "items": [""] * len(rows)}


FILINGS = columns(
    ("0000000042-25-000009", "2025-03-01", "10-K/A"),
    (ACCESSION, "2025-01-30", "10-K"),
    ("0000000042-24-000008", "2024-10-30", "10-Q"),
    ("0000000042-24-000001", "2024-01-31", "20-F"),
)
PAGE = {
    "name": "CIK0000000042-submissions-001.json",
    "filingCount": 12,
    "filingFrom": "2004-02-03",
    "filingTo": "2024-01-02",
}


def submissions(**changes):
    body = {
        "cik": CIK,
        "name": "Alpha Platforms, Inc.",
        "sic": "7370",
        "tickers": ["ALPH", "ALPHM"],
        "formerNames": [
            {"name": "Alphabook Inc", "from": "2005-07-01T04:00:00.000Z", "to": "2021-12-02T05:00:00.000Z"}
        ],
        "filings": {"recent": FILINGS, "files": [PAGE]},
    }
    return json.dumps({**body, **changes}).encode()


def test_submissions():
    got = sec.parse_submissions(submissions(), CIK)
    assert (got.cik, got.name, got.sic, got.tickers) == (CIK, "Alpha Platforms, Inc.", "7370", ["ALPH", "ALPHM"])
    assert got.former_names == [FormerName("Alphabook Inc", date(2005, 7, 1), date(2021, 12, 2))]
    assert got.filings == [
        AnnualFiling("0000000042-24-000001", "20-F", date(2024, 1, 31)),
        AnnualFiling(ACCESSION, "10-K", date(2025, 1, 30)),
    ]
    assert got.pages == [Page(PAGE["name"], 12, date(2004, 2, 3), date(2024, 1, 2))]
    assert got.first_filed == date(2004, 2, 3)


def test_the_days_of_former_names_are_new_yorks():
    names = [{"name": "Old", "from": "2005-07-01T03:59:59.000Z", "to": "2021-12-02T04:59:59.000Z"}]
    (old,) = sec.parse_submissions(submissions(formerNames=names), CIK).former_names
    assert (old.since, old.until) == (date(2005, 6, 30), date(2021, 12, 1))


def test_submissions_with_little_in_them():
    for none in ("", "0000", None):
        assert sec.parse_submissions(submissions(sic=none), CIK).sic is None
    got = sec.parse_submissions(submissions(filings={"recent": FILINGS, "files": []}), CIK)
    assert got.pages == [] and got.first_filed == date(2024, 1, 31)
    got = sec.parse_submissions(
        submissions(filings={"recent": columns(), "files": []}, tickers=[], formerNames=[]), CIK
    )
    assert (got.filings, got.first_filed, got.tickers, got.former_names) == ([], None, [], [])


@pytest.mark.parametrize(
    "changes",
    [
        {"cik": "0000000043"},
        {"name": ""},
        {"sic": "73x0"},
        {"tickers": "ALPH"},
        {"tickers": [None]},
        {"formerNames": [{"name": "Old", "from": "2005-07-01T04:00:00", "to": "2021-12-02T05:00:00.000Z"}]},
        {"formerNames": None},
        {"filings": {"recent": {**FILINGS, "items": []}, "files": []}},
        {"filings": {"recent": {"form": []}, "files": []}},
        {"filings": {"recent": columns(("x", "2025-01-30", "10-K")), "files": []}},
        {"filings": {"recent": columns((ACCESSION, "", "10-Q")), "files": []}},
        {"filings": {"recent": FILINGS, "files": [{**PAGE, "name": "CIK0000000043-submissions-001.json"}]}},
        {"filings": {"recent": FILINGS, "files": [{**PAGE, "filingCount": "12"}]}},
        {"filings": {"recent": FILINGS}},
    ],
)
def test_unknown_submissions_are_refused(changes):
    with pytest.raises(BadAnswer):
        sec.parse_submissions(submissions(**changes), CIK)


def test_pages():
    assert [f.form for f in sec.parse_page(json.dumps(FILINGS).encode())] == ["20-F", "10-K"]
    every = ["10-K", "10-K405", "10-KSB", "10-KSB40", "10-KT", "20-F", "40-F"]
    rows = [(ACCESSION, "2000-01-01", form) for form in [*every, *(f"{f}/A" for f in every), "8-K", "NT 10-K"]]
    assert [f.form for f in sec.parse_page(json.dumps(columns(*rows)).encode())] == every
    for bad in (b"", b"[]", b"{}", submissions(), json.dumps({**FILINGS, "form": ["10-K"]}).encode()):
        with pytest.raises(BadAnswer):
            sec.parse_page(bad)


# -- headers ---------------------------------------------------------------------------------


def company(cik=CIK, name="Alpha Platforms, Inc.", sic="SERVICES-COMPUTER PROGRAMMING [7370]", role="FILER", former=""):
    """One party of a filing, as the SEC writes it."""
    code = f"\t\tSTANDARD INDUSTRIAL CLASSIFICATION:\t{sic}\n" if sic is not None else ""
    return (
        f"{role}:\n\n\tCOMPANY DATA:\t\n\t\tCOMPANY CONFORMED NAME:\t\t\t{name}\n"
        f"\t\tCENTRAL INDEX KEY:\t\t\t{cik}\n{code}"
        "\t\tIRS NUMBER:\t\t\t\t\n\t\tFISCAL YEAR END:\t\t\t1231\n\n"
        "\tFILING VALUES:\n\t\tFORM TYPE:\t\t10-K\n\n\tBUSINESS ADDRESS:\t\n\t\tCITY:\t\t\tSPRINGFIELD\n"
        + (
            f"\n\tFORMER COMPANY:\t\n\t\tFORMER CONFORMED NAME:\t{former}\n\t\tDATE OF NAME CHANGE:\t20050909\n"
            if former
            else ""
        )
        + "\n"
    )


def header(*companies, accepted="20250129200050", filed="20250130", tag="SEC-HEADER", end=True, before=""):
    time = f"<ACCEPTANCE-DATETIME>{accepted}\n" if accepted is not None else ""
    text = (
        f"{before}<{tag}>{ACCESSION}.hdr.sgml : {filed}\n{time}ACCESSION NUMBER:\t\t{ACCESSION}\n"
        f"CONFORMED SUBMISSION TYPE:\t10-K\nFILED AS OF DATE:\t\t{filed}\n\n{''.join(companies or [company()])}"
    )
    return (text + (f"</{tag}>\n<DOCUMENT>\n<TYPE>10-K\n" if end else "")).encode("latin-1")


def read(body):
    got = sec.parse_header(body, CIK, ACCESSION)
    return got.name, got.sic, got.known_at


def test_header():
    time = datetime(2025, 1, 30, 21, 0, 50, tzinfo=UTC)
    assert read(header(accepted="20250130160050")) == ("Alpha Platforms, Inc.", "7370", time)
    summer = header(accepted="20250729160050", filed="20250729")
    assert read(summer)[2] == datetime(2025, 7, 29, 20, 0, 50, tzinfo=UTC)
    # An hour that came twice: the later one, so that nothing is known too early.
    assert read(header(accepted="20251102013000", filed="20251101"))[2] == datetime(2025, 11, 2, 6, 30, tzinfo=UTC)
    assert read(header(company(name="Caf\xe9  Alpha")))[0] == "Caf\xe9 Alpha"


@pytest.mark.parametrize(
    ("accepted", "filed", "public"),
    [
        # Friday evening, filed as of Monday: EDGAR gives it out when it opens on Monday, at six in New York.
        ("20250131181000", "20250203", datetime(2025, 2, 3, 11, 0, tzinfo=UTC)),
        ("20250711181000", "20250714", datetime(2025, 7, 14, 10, 0, tzinfo=UTC)),
        ("20250131172900", "20250131", datetime(2025, 1, 31, 22, 29, tzinfo=UTC)),
        # The forms that may come until ten in the evening keep their day, and so their time.
        ("20250131213000", "20250131", datetime(2025, 2, 1, 2, 30, tzinfo=UTC)),
    ],
)
def test_a_late_filing_is_public_on_its_filing_date(accepted, filed, public):
    assert read(header(accepted=accepted, filed=filed))[2] == public


def test_header_of_the_nineties():
    pem = "-----BEGIN PRIVACY-ENHANCED MESSAGE-----\nProc-Type: 2001,MIC-CLEAR\nOriginator-Name: x\n\n"
    body = header(accepted=None, filed="19941213", tag="IMS-HEADER", before=pem)
    assert read(body) == ("Alpha Platforms, Inc.", "7370", datetime(1994, 12, 14, 4, 59, 59, tzinfo=UTC))


def test_header_without_a_code():
    for sic in (None, "", "SERVICES", "UNKNOWN SIC - 0000 [0000]"):
        assert read(header(company(sic=sic)))[1] is None


def test_header_of_several_companies():
    other = company("0000000007", "Beta Inc", "DRUGS [2834]", "SUBJECT COMPANY", former="Alpha Platforms")
    ours = company(role="FILED BY", former="Alphabook Inc")
    for body in (header(other, ours), header(ours, other)):
        assert read(body)[:2] == ("Alpha Platforms, Inc.", "7370")
    with pytest.raises(BadAnswer, match="no company"):
        read(header(other))


def test_header_that_is_cut_short():
    other = company("0000000007", "Beta Inc", "DRUGS [2834]")
    assert read(header(company(), other, end=False))[:2] == ("Alpha Platforms, Inc.", "7370")
    body = header(other, company(), end=False)
    assert read(body)[:2] == ("Alpha Platforms, Inc.", "7370")  # our block is whole
    for cut in (b"[7370]", b"FILING VALUES", b"IRS NUMBER"):
        with pytest.raises(BadAnswer, match="cut short"):
            read(body[: body.rindex(cut)])


@pytest.mark.parametrize(
    "body",
    [
        b"",
        b"<html>Not Found</html>",
        header().replace(b"ACCESSION NUMBER:\t\t0000000042-25", b"ACCESSION NUMBER:\t\t0000000042-24"),
        header().replace(b"ACCESSION NUMBER", b"NUMBER"),
        header(company(name="")),
        header(accepted="20251329200050"),
        header(accepted="2025"),
        header(accepted=None, filed="soon"),
    ],
)
def test_unknown_headers_are_refused(body):
    with pytest.raises(BadAnswer):
        read(body)


# -- names -----------------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("theirs", "listed", "same"),
    [
        ("Meta Platforms, Inc.", "Meta Platforms, Inc. - Class A Common Stock", True),
        ("JPMORGAN CHASE & CO", "JP Morgan Chase & Co. Common Stock", True),
        ("AT&T INC.", "AT&T Inc.", True),
        ("3M CO", "3M Company Common Stock", True),
        ("3M CO /DE/", "3M Company Common Stock", True),
        ("MCDONALDS CORP", "McDonald's Corporation Common Stock", True),
        ("BANK OF AMERICA CORP /DE/", "Bank of America Corporation Common Stock", True),
        ("Block, Inc.", "Square, Inc. Class A", False),
        ("Alpha Holdings", "Beta Corp", False),
        ("Ford Motor Co", "Ford Credit Trust", False),
        ("Ally", "Allyance", False),
        ("Ally Inc", "Allyance Corp", False),
        ("Holdings Co, Inc.", "Holdings Co, Inc. Common Stock", False),
        ("", "Beta Corp", False),
        ("Alpha Corp", "", False),
    ],
)
def test_same_name(theirs, listed, same):
    assert sec.same_name(theirs, listed) is same
