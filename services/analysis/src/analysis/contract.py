"""The wire contract of ``/runs``, ``/read`` and ``/entities`` (camelCase JSON).

See ``docs/developers/market-analysis-v1.md``.
"""

from datetime import date
from typing import Annotated, Literal

from pydantic import AfterValidator, BaseModel, ConfigDict, Field, StringConstraints
from pydantic.alias_generators import to_camel


def _valid_date(v: str) -> str:
    date.fromisoformat(v)
    return v


# Ids are [a-z0-9_] so a path never needs percent-encoding; times are UTC with milliseconds.
Id = Annotated[str, StringConstraints(pattern=r"^[a-z0-9_]+$")]
Time = Annotated[str, StringConstraints(pattern=r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$")]
Day = Annotated[str, StringConstraints(pattern=r"^\d{4}-\d{2}-\d{2}$"), AfterValidator(_valid_date)]


class Wire(BaseModel):
    model_config = ConfigDict(alias_generator=to_camel, populate_by_name=True, extra="forbid")


class Exposure(Wire):
    id: Id
    from_id: Id
    to_id: Id
    kind: Literal["supplier", "customer", "input_cost", "competitor", "holding", "route", "other"]
    effect: Literal["positive", "negative", "unknown"]
    strength: float = Field(ge=0, le=1)
    citation_date: Day | None
    known_at: Time


class Label(Wire):
    id: Id
    name: str
    level: int = Field(ge=0)
    specialist: str
    weighting: Literal["equal"]
    known_at: Time


class Membership(Wire):
    label_id: Id
    member_kind: Literal["asset", "label"]
    member_id: Id
    since: Day | None
    until: Day | None
    known_at: Time


class AuthoredSnapshot(Wire):
    seq: int
    at: Time
    exposures: list[Exposure]
    labels: list[Label]
    memberships: list[Membership]
    referenced_run_ids: list[Id]


class RunRequest(Wire):
    key: Id
    scope: Literal["full", "authored"]
    base_run_id: Id | None = None
    snapshot: AuthoredSnapshot


class Orphan(Wire):
    source: Literal["exposure", "membership"]
    id: Id
    entity_id: Id


class Run(Wire):
    run_id: Id
    key: Id
    scope: Literal["full", "authored"]
    base_run_id: Id | None
    snapshot_seq: int
    status: Literal["queued", "running", "done", "failed"]
    started_at: str
    finished_at: str | None
    error: str | None
    orphans: list[Orphan]


class ReadRequest(Wire):
    name: str = Field(min_length=1)
    params: dict = Field(default_factory=dict)
    as_of: Day | None = None
    mask: Id | None = None
    run_id: Id | None = None
    limit: int = Field(default=200, ge=1, le=2000)


class ReadResult(Wire):
    run_id: Id
    base_run_id: Id | None
    snapshot_seq: int
    rows: list[dict]
    truncated: bool


class QueryRequest(Wire):
    sql: str = Field(min_length=1)
    run_id: Id | None = None
    mask: Id | None = None
    limit: int = Field(default=500, ge=1, le=2000)
    timeout_ms: int = Field(default=15000, ge=1, le=30000)


class QueryResult(Wire):
    run_id: Id
    base_run_id: Id | None
    snapshot_seq: int
    columns: list[str]
    rows: list[list]
    truncated: bool


class EntityHit(Wire):
    id: Id
    kind: str
    ticker: str | None
    name: str | None
    score: int
