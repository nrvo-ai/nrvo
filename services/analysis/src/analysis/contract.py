"""The wire contract of ``/runs`` (camelCase JSON); see ``docs/developers/market-analysis-v1.md``."""

from datetime import datetime
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator
from pydantic.alias_generators import to_camel


class Wire(BaseModel):
    model_config = ConfigDict(alias_generator=to_camel, populate_by_name=True, extra="forbid")


class Exposure(Wire):
    id: str
    from_id: str
    to_id: str
    kind: Literal["supplier", "customer", "input_cost", "competitor", "holding", "route", "other"]
    effect: Literal["positive", "negative", "unknown"]
    strength: float = Field(ge=0, le=1)
    citation_date: str | None
    known_at: str


class Label(Wire):
    id: str
    name: str
    level: int = Field(ge=0)
    specialist: str
    weighting: Literal["equal"]
    known_at: str


class Membership(Wire):
    label_id: str
    member_kind: Literal["asset", "label"]
    member_id: str
    since: str | None
    until: str | None
    known_at: str


class AuthoredSnapshot(Wire):
    seq: int
    at: str
    exposures: list[Exposure]
    labels: list[Label]
    memberships: list[Membership]
    referenced_run_ids: list[str]

    @field_validator("at")
    @classmethod
    def _at_is_iso(cls, v: str) -> str:
        datetime.fromisoformat(v)
        return v


class RunRequest(Wire):
    key: str = Field(min_length=1)
    scope: Literal["full", "authored"]
    base_run_id: str | None = None
    snapshot: AuthoredSnapshot


class Orphan(Wire):
    source: Literal["exposure", "membership"]
    id: str
    entity_id: str


class Run(Wire):
    run_id: str
    key: str
    scope: Literal["full", "authored"]
    base_run_id: str | None
    snapshot_seq: int
    status: Literal["queued", "running", "done", "failed"]
    started_at: str
    finished_at: str | None
    error: str | None
    orphans: list[Orphan]
