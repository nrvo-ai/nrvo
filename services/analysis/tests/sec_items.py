"""Synthetic answers of the SEC, in the shapes its real ones had in December 2026, and items made of them."""

import json

from market_items import noon

from analysis.ingest import sec
from analysis.ingest.companies import company_id
from analysis.ingest.fetch import Answer
from analysis.ingest.proposals import closes


def cik(n):
    return f"{n:010d}"


def accession(n, year, k=1):
    return f"{cik(n)}-{year % 100:02d}-{k:06d}"


def tickers_body(*rows):
    """``rows``: (cik number, name, ticker as the SEC spells it)."""
    return json.dumps(
        {"fields": ["cik", "name", "ticker", "exchange"], "data": [[n, name, t, "NYSE"] for n, name, t in rows]}
    ).encode()


def submissions_body(n, name, former=(), filings=(), pages=(), sic="3571"):
    """``former``: (name, first day, last day); ``filings``: (accession, form, day); ``pages``: (k, count, from, to)."""
    return json.dumps(
        {
            "cik": cik(n),
            "name": name,
            "sic": sic,
            "tickers": [],
            "formerNames": [
                {"name": f, "from": f"{a}T05:00:00.000Z", "to": f"{b}T05:00:00.000Z"} for f, a, b in former
            ],
            "filings": {
                "recent": page_columns(filings),
                "files": [
                    {"name": page_name(n, k), "filingCount": count, "filingFrom": a, "filingTo": b}
                    for k, count, a, b in pages
                ],
            },
        }
    ).encode()


def page_name(n, k):
    return f"CIK{cik(n)}-submissions-{k:03d}.json"


def page_columns(filings):
    return {
        "accessionNumber": [a for a, _, _ in filings],
        "form": [f for _, f, _ in filings],
        "filingDate": [d for _, _, d in filings],
    }


def page_body(filings):
    return json.dumps(page_columns(filings)).encode()


def header_body(n, acc, name, sic="3571", accepted="20250129200050", filed="20250130"):
    code = f"\t\tSTANDARD INDUSTRIAL CLASSIFICATION:\tELECTRONIC COMPUTERS [{sic}]\n" if sic else ""
    return (
        f"<SEC-DOCUMENT>{acc}.txt : {filed}\n<SEC-HEADER>{acc}.hdr.sgml : {filed}\n"
        + (f"<ACCEPTANCE-DATETIME>{accepted}\n" if accepted else "")
        + f"ACCESSION NUMBER:\t\t{acc}\nCONFORMED SUBMISSION TYPE:\t10-K\nFILED AS OF DATE:\t\t{filed}\n\n"
        f"FILER:\n\n\tCOMPANY DATA:\t\n\t\tCOMPANY CONFORMED NAME:\t\t\t{name}\n"
        f"\t\tCENTRAL INDEX KEY:\t\t\t{cik(n)}\n{code}</SEC-HEADER>\n<DOCUMENT>\n<TYPE>10-K\n"
    ).encode()


def _answer(body, at, url, status=200):
    return Answer(status, body, url, noon(at) if isinstance(at, str) else at)


def put_tickers(world, at, *rows):
    """As the source does it: with the closes around each change that the market store has by then."""
    answer = _answer(tickers_body(*rows), at, sec.TICKERS_URL)
    found = closes(world.catalog, world.market, answer.fetched_at.date())
    return sec.archive_tickers(world.archive, answer, {"closes": found})


def put_submissions(world, at, *bodies):
    """``bodies``: (cik number, body)."""
    answers = [(cik(n), company_id(cik(n)), _answer(b, at, sec.submissions_url(cik(n)))) for n, b in bodies]
    return sec.archive_submissions(world.archive, answers)


def put_pages(world, at, *bodies):
    """``bodies``: (cik number, k, body)."""
    answers = [
        (page_name(n, k), company_id(cik(n)), _answer(b, at, sec.page_url(page_name(n, k)))) for n, k, b in bodies
    ]
    return sec.archive_pages(world.archive, answers)


def put_headers(world, at, *bodies):
    """``bodies``: (cik number, accession, body)."""
    answers = [(a, company_id(cik(n)), _answer(b, at, sec.filing_url(cik(n), a))) for n, a, b in bodies]
    return sec.archive_headers(world.archive, answers)
