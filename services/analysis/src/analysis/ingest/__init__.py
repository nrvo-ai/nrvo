"""Ingest: one module per source, each split into a fetch (network to archive) and a pure parse (bytes to rows)."""


class BadAnswer(Exception):
    """A source's answer that is not what its adapter knows. The whole item is rejected, never partly guessed."""

    def __init__(self, reason: str):
        super().__init__(reason)
        self.reason = reason
