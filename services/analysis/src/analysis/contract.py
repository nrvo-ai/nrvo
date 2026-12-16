"""The wire contract of ``/ingests``, ``/runs``, ``/read``, ``/query``, ``/entities`` and ``/schema`` (camelCase JSON).

See ``docs/developers/market-analysis-v1.md``.
"""

import re
from datetime import date
from typing import Annotated, Literal

from pydantic import AfterValidator, BaseModel, ConfigDict, Field, StringConstraints, model_validator
from pydantic.alias_generators import to_camel


def _valid_date(v: str) -> str:
    date.fromisoformat(v)
    return v


# Ids are [a-z0-9_] so a path never needs percent-encoding; times are UTC with milliseconds.
Id = Annotated[str, StringConstraints(pattern=r"^[a-z0-9_]+$")]
# The id of an authored row on a desk (exposure, label, membership), made by the Worker: lowercase
# letters, digits, `_` and `.`, at most 128. The service does not depend on its layout. Never sent in a path.
AUTHORED_ID = r"^[a-z0-9_.]{1,128}$"
AuthoredId = Annotated[str, StringConstraints(pattern=AUTHORED_ID)]
Time = Annotated[str, StringConstraints(pattern=r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$")]
Day = Annotated[str, StringConstraints(pattern=r"^\d{4}-\d{2}-\d{2}$"), AfterValidator(_valid_date)]


class Wire(BaseModel):
    model_config = ConfigDict(alias_generator=to_camel, populate_by_name=True, extra="forbid")


class Exposure(Wire):
    id: AuthoredId
    from_id: Id
    to_id: Id
    kind: Literal["supplier", "customer", "input_cost", "competitor", "holding", "route", "other"]
    effect: Literal["positive", "negative", "unknown"]
    strength: float = Field(ge=0, le=1)
    citation_date: Day | None
    known_at: Time


class Label(Wire):
    id: AuthoredId
    name: str
    level: int = Field(ge=0)
    specialist: str
    weighting: Literal["equal"]
    known_at: Time


class Membership(Wire):
    id: AuthoredId
    label_id: AuthoredId
    member_kind: Literal["asset", "label"]
    # An entity id (`asset`) or a label's authored id (`label`).
    member_id: str
    since: Day | None
    until: Day | None
    known_at: Time

    @model_validator(mode="after")
    def _member_id_fits_kind(self):
        pattern = AUTHORED_ID if self.member_kind == "label" else r"^[a-z0-9_]+$"
        if not re.fullmatch(pattern, self.member_id):
            raise ValueError(f"memberId does not fit memberKind {self.member_kind}")
        return self


class AuthoredSnapshot(Wire):
    seq: int
    at: Time
    exposures: list[Exposure]
    labels: list[Label]
    memberships: list[Membership]
    referenced_run_ids: list[Id]


class RunRequest(Wire):
    key: Id
    # The desk the run belongs to (its team id); reads and bases never cross owners.
    owner: Id
    scope: Literal["full", "authored"]
    base_run_id: Id | None = None
    # An ingest's key: the run stays queued until that ingest has finished, whatever its result.
    after_ingest: Id | None = None
    snapshot: AuthoredSnapshot


class Orphan(Wire):
    source: Literal["exposure", "membership"]
    # The exposure's or the membership's own id.
    id: AuthoredId
    entity_id: Id


class Run(Wire):
    run_id: Id
    key: Id
    owner: Id
    scope: Literal["full", "authored"]
    base_run_id: Id | None
    snapshot_seq: int
    # The snapshot's `at`: when the authored data the run is built from was taken.
    snapshot_at: Time
    status: Literal["queued", "running", "done", "failed"]
    started_at: str
    finished_at: str | None
    error: str | None
    orphans: list[Orphan]


SourceName = Literal["listings", "drivers", "bars", "companies"]


class IngestRequest(Wire):
    key: Id
    # None: every source.
    sources: list[SourceName] | None = Field(default=None, min_length=1)
    # Tickers as the listings files spell them; None (and not all_symbols): the assets already tracked.
    symbols: list[Annotated[str, StringConstraints(min_length=1)]] | None = Field(
        default=None, min_length=1, max_length=2000
    )
    all_symbols: bool = False

    @model_validator(mode="after")
    def _one_choice_of_symbols(self):
        if self.symbols and self.all_symbols:
            raise ValueError("symbols and allSymbols do not go together")
        return self


class IngestSource(Wire):
    source: SourceName
    # unconfigured: a setting that the source needs is missing, so it was not asked; ``message`` names it.
    status: Literal["pending", "running", "done", "failed", "unconfigured"]
    started_at: Time | None
    finished_at: Time | None
    message: str | None
    # Symbols for bars, answers for companies, files for the others; ``rows`` are the rows loaded.
    requested: int
    fetched: int
    failed: int
    rows: int


class Ingest(Wire):
    ingest_id: Id
    key: Id
    # Of the sources that were asked: done: every one done; partial: some failed; failed: all failed, or none was asked.
    status: Literal["queued", "running", "done", "partial", "failed"]
    requested_at: Time
    started_at: Time | None
    finished_at: Time | None
    sources: list[IngestSource]


class ReadRequest(Wire):
    name: str = Field(min_length=1)
    owner: Id
    params: dict = Field(default_factory=dict)
    as_of: Day | None = None
    mask: Id | None = None
    run_id: Id | None = None
    limit: int = Field(default=200, ge=1, le=2000)


class ReadResult(Wire):
    run_id: Id
    base_run_id: Id | None
    snapshot_seq: int
    snapshot_at: Time
    rows: list[dict]
    truncated: bool


class QueryRequest(Wire):
    sql: str = Field(min_length=1)
    owner: Id
    run_id: Id | None = None
    mask: Id | None = None
    limit: int = Field(default=500, ge=1, le=2000)
    timeout_ms: int = Field(default=15000, ge=1, le=30000)


class QueryResult(Wire):
    run_id: Id
    base_run_id: Id | None
    snapshot_seq: int
    snapshot_at: Time
    columns: list[str]
    rows: list[list]
    truncated: bool


class EntityHit(Wire):
    id: Id
    kind: str
    ticker: str | None
    name: str | None
    score: int
    # The ticker or name shown is valid on asOf, but nothing says it was public by then.
    backfilled: bool


class SchemaColumn(Wire):
    name: str
    type: str


class SchemaTable(Wire):
    name: str
    schema_: Literal["run", "cat", "mkt"] = Field(alias="schema")
    kind: Literal["causal", "windowed", "metadata", "catalog", "market"]
    columns: list[SchemaColumn]


class SchemaResult(Wire):
    tables: list[SchemaTable]
