"""Ingest: one module per source, each split into a fetch (network to archive) and a pure parse (bytes to rows)."""

from datetime import UTC, datetime


class BadAnswer(Exception):
    """A source's answer that is not what its adapter knows. The whole item is rejected, never partly guessed."""

    def __init__(self, reason: str):
        super().__init__(reason)
        self.reason = reason


def storable(text: object) -> str:
    """``text`` as a reason to keep and show: short, and without the lone surrogates that JSON can carry and neither
    DuckDB nor UTF-8 can."""
    text = str(text).encode("utf-8", "replace").decode()
    return text if len(text) <= 300 else text[:299] + "…"


def item_name(fetched_at: datetime, what: str) -> str:
    """An archive name that is unique within its day and sorts by time: ``213305123Z-listings.zip``."""
    t = fetched_at.astimezone(UTC)
    return f"{t:%H%M%S}{t.microsecond // 1000:03d}Z-{what}"
