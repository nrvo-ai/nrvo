"""The named reads of companies: whose an asset is, its names and industry codes over time, and what is missing.

Facts come from the run's frozen catalog through ``visible_attrs_sql`` and ``known_attrs_sql``, which decide what was
known by the day. An asset is linked to its company by a fact of its own (``company``), so a masked read knows the
industry of an asset only from the day on which the link was seen: nothing says that it was public before. Asked by the
company's id, the codes of its reports are there from their acceptance on. Importing this module registers the reads.
"""

from itertools import groupby
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field

from . import sic
from .contract import Id
from .reads import MASKED_ATTRS, ReadCtx, named_read, utc_iso
from .store.catalog import known_attrs_sql, live_ids_sql, visible_attrs_sql
from .store.decisions import joins_sql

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
    the names and codes of its company. ``sourceId`` says whose fact it is.

    A masked answer has the codes in their order, each once as long as it stays the same, and no day: the days of a
    company's annual reports, or only how many there were, can say who it is.
    """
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
        {"" if ctx.mask else f"LIMIT {ctx.limit + 1}"}
        """,
        [attrs],
    ).fetchall()
    if ctx.mask:
        # All that make a row but its days and basis: of those that follow each other, the first.
        rows = [next(same) for _, same in groupby(rows, key=lambda r: r[:4])][: ctx.limit + 1]
        rows = [(*r[:4], None, None, None, r[7]) for r in rows]
    return [
        {
            "entityId": asked,
            "sourceId": source,
            "attr": attr,
            "value": value,
            "validFrom": since,
            "validTo": until if until and until <= ctx.day else None,  # a later end was not known yet
            "knownAt": utc_iso(known_at) if known_at else None,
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
    """Every pair of ids that may be one security, with what was decided about it, what needs a decision first."""
    names = {
        "oldId": "old_id",
        "newId": "new_id",
        "companyId": "company_id",
        "status": "status",
        "reason": "reason",
        "since": "since",
        "decidedAt": "decided_at",
        "foundAt": "found_at",
        "oldSymbol": "old_symbol",
        "oldName": "old_name",
        "newSymbol": "new_symbol",
        "newName": "new_name",
        "leftOn": "left_on",
        "cameOn": "came_on",
        "oldClose": "old_close",
        "newClose": "new_close",
        "split": "split",
    }
    rows = ctx.live(joins_sql(ctx.day, ", ".join(names.values()), ctx.limit + 1), [])
    found = [dict(zip(names, r, strict=True)) for r in rows]
    return [r | {k: utc_iso(r[k]) if r[k] else None for k in ("decidedAt", "foundAt")} for r in found]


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
    joins = dict(ctx.live(f"SELECT status, count(*) FROM ({joins_sql(ctx.day)}) GROUP BY 1", []))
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
        "joined": joins.get("joined", 0),
        "joinsProposed": joins.get("proposed", 0),
        "joinsUnsure": joins.get("unsure", 0),
        "joinsSetAside": joins.get("set_aside", 0),
        "linkedSince": asked_on,
        "note": note,
    }
