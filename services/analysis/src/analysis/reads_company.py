"""The named reads of companies: whose an asset is, its names and industry codes over time, and what is missing.

Facts come from the run's frozen catalog through ``visible_attrs_sql`` and ``known_attrs_sql``, which decide what was
known by the day. An asset is linked to its company by a fact of its own (``company``), so a masked read knows the
industry of an asset only from the day on which the link was seen: nothing says that it was public before. Asked by the
company's id, the codes of its reports are there from their acceptance on. Importing this module registers the reads.
"""

from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field

from . import sic
from .contract import Id
from .reads import MASKED_ATTRS, ReadCtx, named_read, utc_iso
from .store.catalog import known_attrs_sql, live_ids_sql, visible_attrs_sql

Ids = Annotated[list[Id], Field(min_length=1, max_length=20)]


class _ProfileParams(BaseModel):
    model_config = ConfigDict(extra="forbid")
    ids: Ids


def _live(ctx: ReadCtx, ids: list[str]) -> dict[str, str]:
    """``{id asked for: the live id}``, in the order the caller sees, without ids that lead to nobody."""
    merged = dict(ctx.con.execute(f"SELECT old_id, live_id FROM ({live_ids_sql(ctx.day, 'cat.aliases')})").fetchall())
    known = {
        id
        for (id,) in ctx.con.execute(
            "SELECT id FROM cat.entities WHERE id IN (SELECT unnest(?::VARCHAR[]))", [[merged.get(i, i) for i in ids]]
        ).fetchall()
    }
    live = {id: merged.get(id, id) for id in sorted(set(ids), key=ctx.shown)}
    return {id: to for id, to in live.items() if to in known}


def _visible(ctx: ReadCtx, ids: list[str]) -> dict[str, dict[str, tuple]]:
    """``{entity id: {attr: (value, known_at, known_basis)}}`` as of the day."""
    sql = visible_attrs_sql(ctx.day, masked=ctx.mask is not None, table="cat.entity_attrs")
    found: dict[str, dict[str, tuple]] = {id: {} for id in ids}
    for id, attr, *fact in ctx.con.execute(
        f"SELECT entity_id, attr, value, known_at, known_basis FROM ({sql}) "
        "WHERE entity_id IN (SELECT unnest(?::VARCHAR[]))",
        [ids],
    ).fetchall():
        found[id][attr] = tuple(fact)
    return found


def _companies(ctx: ReadCtx, ids: list[str]) -> set[str]:
    rows = ctx.con.execute(
        "SELECT id FROM cat.entities WHERE kind = 'company' AND id IN (SELECT unnest(?::VARCHAR[]))", [ids]
    ).fetchall()
    return {id for (id,) in rows}


_NOTHING = (None, None, None)


@named_read("company.profile", (), ("entityId", "companyId"))
def company_profile(ctx: ReadCtx, params: dict) -> list[dict]:
    """The company of each id and its industry, as of the day. An id that is known but has no company has a row too:
    that the link is missing is an answer."""
    live = _live(ctx, _ProfileParams.model_validate(params).ids)
    own = _visible(ctx, list(set(live.values())))
    themselves = _companies(ctx, list(own))
    company = {id: id if id in themselves else own[id].get("company", _NOTHING)[0] for id in own}
    theirs = _visible(ctx, sorted({c for c in company.values() if c}))
    rows = []
    for asked, id in live.items():
        if not own[id]:
            continue  # nothing was known of it by the day
        facts = theirs.get(company[id], {})
        code, known_at, basis = facts.get("sic", _NOTHING)
        link_basis = own[id].get("company", _NOTHING)[2]
        row = {
            "entityId": asked,
            "companyId": company[id],
            "linkBasis": link_basis,
            "cik": facts.get("cik", _NOTHING)[0],
            "name": facts.get("name", _NOTHING)[0],
            "sic": code,
            "sicKnownAt": utc_iso(known_at) if known_at else None,
            "sicBasis": basis,
            **_industry(code),
        }
        if ctx.mask:  # who it is, and when exactly it filed
            row |= {"cik": None, "name": None, "sicKnownAt": None}
        rows.append(row)
    return rows


def _industry(code: str | None) -> dict:
    i = sic.industry(code) if code else None
    return {
        "division": i and i.division,
        "divisionName": i and i.division_name,
        "majorGroup": i and i.major_group,
        "majorGroupName": i and i.major_group_name,
        "industryGroup": i and i.industry_group,
    }


class _HistoryParams(_ProfileParams):
    attrs: list[Literal["ticker", "name", "sic", "company"]] = Field(
        default=["ticker", "name", "sic", "company"], min_length=1
    )


@named_read("company.history", (), ("entityId", "sourceId"))
def company_history(ctx: ReadCtx, params: dict) -> list[dict]:
    """Every version known by the day of the tickers and names of an asset (with those of the ids merged into it) and of
    the names and codes of its company. ``sourceId`` says whose fact it is."""
    p = _HistoryParams.model_validate(params)
    live = _live(ctx, p.ids)
    ctx.con.execute(
        "CREATE TEMP TABLE asked AS SELECT unnest($1::VARCHAR[]) AS asked, unnest($2::VARCHAR[]) AS entity_id, "
        "unnest(range(len($1))) AS n",
        [list(live), list(live.values())],
    )
    known = known_attrs_sql(ctx.day, masked=ctx.mask is not None, table="cat.entity_attrs")
    attrs = [a for a in p.attrs if not ctx.mask or a in MASKED_ATTRS]
    rows = ctx.con.execute(
        f"""
        WITH known AS MATERIALIZED ({known}), merged AS (
            SELECT asked, n, entity_id FROM asked
            UNION SELECT a.asked, a.n, m.old_id FROM asked a
            JOIN ({live_ids_sql(ctx.day, "cat.aliases")}) m ON m.live_id = a.entity_id
        ), sources AS (
            SELECT * FROM merged
            UNION SELECT m.asked, m.n, k.value FROM merged m
            JOIN known k ON k.entity_id = m.entity_id AND k.attr = 'company' AND k.value IS NOT NULL
        )
        SELECT s.asked, k.entity_id, k.attr, k.value, k.valid_from, k.valid_to, k.known_at, k.known_basis
        FROM sources s JOIN known k ON k.entity_id = s.entity_id
        WHERE k.attr IN (SELECT unnest(?::VARCHAR[]))
        ORDER BY s.n, k.attr, k.valid_from, k.known_at NULLS FIRST, k.recorded_at, k.value
        LIMIT {ctx.limit + 1}
        """,
        [attrs],
    ).fetchall()
    return [
        {
            "entityId": asked,
            "sourceId": source,
            "attr": attr,
            "value": value,
            "validFrom": since,
            "validTo": until,
            "knownAt": utc_iso(known_at) if known_at and not ctx.mask else None,
            "knownBasis": basis,
        }
        for asked, source, attr, value, since, until, known_at, basis in rows
    ]


class _CoverageParams(BaseModel):
    model_config = ConfigDict(extra="forbid")
    by: Literal["summary", "joins"] = "summary"


@named_read("company.coverage", (), ("oldId", "newId", "companyId"), live=True)
def company_coverage(ctx: ReadCtx, params: dict) -> list[dict]:
    """What is known of companies and what is missing: the service's state now, as ``ingest.status``."""
    if _CoverageParams.model_validate(params).by == "joins":
        return _joins(ctx)
    return [_summary(ctx)]


def _joins(ctx: ReadCtx) -> list[dict]:
    """The last verdict on each pair, the doubtful ones first."""
    rows = ctx.live(
        """
        SELECT j.old_id, j.new_id, j.company_id, j.verdict, j.reason, a.since, j.decided_at FROM (
            SELECT * FROM company_joins WHERE CAST(decided_at AS DATE) <= ?
            QUALIFY row_number() OVER (PARTITION BY old_id, new_id ORDER BY src_seq DESC) = 1
        ) j LEFT JOIN aliases a ON j.verdict = 'joined' AND a.old_id = j.old_id AND a.new_id = j.new_id
        ORDER BY j.verdict DESC, j.decided_at DESC, j.old_id, j.new_id
        LIMIT ?
        """,
        [ctx.day, ctx.limit + 1],
    )
    names = ("oldId", "newId", "companyId", "verdict", "reason", "since", "decidedAt")
    return [{**dict(zip(names, r, strict=True)), "decidedAt": utc_iso(r[-1])} for r in rows]


def _summary(ctx: ReadCtx) -> dict:

    ((listed, etfs, linked, linked_etfs),) = ctx.live(
        f"""
        SELECT count(*), count(*) FILTER (l.etf), count(c.value), count(c.value) FILTER (l.etf)
        FROM listing_state l LEFT JOIN (
            SELECT entity_id, value FROM ({visible_attrs_sql(ctx.day)}) WHERE attr = 'company'
        ) c ON c.entity_id = l.entity_id
        WHERE l.symbol <> '' AND NOT l.gone
        """,
        [],
    )
    ((companies, read, failed, oldest),) = ctx.live(
        "SELECT count(*), count(submissions_on), count(error), min(submissions_on) FROM companies", []
    )
    ((with_sic, since),) = ctx.live(
        "SELECT count(DISTINCT entity_id), min(valid_from) FROM entity_attrs "
        "WHERE attr = 'sic' AND known_basis = 'published' AND src_seq IS NOT NULL",
        [],
    )
    states = {
        table: dict(ctx.live(f"SELECT coalesce(state, 'waiting'), count(*) FROM {table} GROUP BY 1", []))
        for table in ("company_filings", "company_pages")
    }
    filings, pages = states["company_filings"], states["company_pages"]
    ((joined, unsure),) = ctx.live(
        """
        SELECT count(*) FILTER (verdict = 'joined'), count(*) FILTER (verdict = 'unsure') FROM (
            SELECT * FROM company_joins
            QUALIFY row_number() OVER (PARTITION BY old_id, new_id ORDER BY src_seq DESC) = 1)
        """,
        [],
    )
    ((asked_on,),) = ctx.live(
        "SELECT min(CAST(known_at AS DATE)) FROM entity_attrs WHERE attr = 'company' AND known_basis = 'observed'", []
    )
    if asked_on is None:
        note = "The SEC's list of companies has not been loaded: no asset has a company, an industry code or a join."
    else:
        note = (
            f"Assets have been linked to companies since {asked_on}; what their links were before is filled in later. "
            "An asset without a company is not in the SEC's list, or is there under another name."
        )
        if read < companies or filings.get("waiting") or pages.get("waiting"):
            note += " Not all reports have been read, so industry codes of earlier years can be missing."
    return {
        "listed": listed,
        "listedEtfs": etfs,
        "withCompany": linked,
        "etfsWithCompany": linked_etfs,
        "companies": companies,
        "companiesRead": read,
        "companiesFailed": failed,
        "oldestRead": oldest,
        "companiesWithReportedSic": with_sic,
        "firstReportedSic": since,
        "reportsRead": filings.get("loaded", 0),
        "reportsWaiting": filings.get("waiting", 0),
        "reportsFailed": filings.get("failed", 0),
        "pagesWaiting": pages.get("waiting", 0),
        "pagesFailed": pages.get("failed", 0),
        "joined": joined,
        "unsure": unsure,
        "linkedSince": asked_on,
        "note": note,
    }
