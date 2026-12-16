"""Settings, read from the environment once at start."""

import math
import os
from dataclasses import dataclass, field
from pathlib import Path


@dataclass(frozen=True)
class Settings:
    secret: str
    mask_key: str
    data_dir: Path = Path("/data")
    port: int = 8791
    run_retention: int = 30
    ingest_interval_s: float = 1.0
    # Sent to one source each, by its Fetcher, and shown nowhere.
    sec_contact: str | None = field(default=None, repr=False)
    fred_api_key: str | None = field(default=None, repr=False)

    def __post_init__(self) -> None:
        if self.run_retention < 1:
            raise ValueError(f"RUN_RETENTION must be at least 1 (full runs kept per owner), got {self.run_retention}")
        if not 0.5 <= self.ingest_interval_s < math.inf:
            raise ValueError(
                f"INGEST_INTERVAL_S must be at least 0.5 (seconds between requests to a source), "
                f"got {self.ingest_interval_s}"
            )
        for name, value in (("SEC_CONTACT", self.sec_contact), ("FRED_API_KEY", self.fred_api_key)):
            if value is not None and not (value.isascii() and value.isprintable()):
                raise ValueError(f"{name} must be printable ASCII")  # without the value: this ends up in a log

    @classmethod
    def from_env(cls, env: dict[str, str] | None = None) -> "Settings":
        e = os.environ if env is None else env
        for name in ("ANALYSIS_SECRET", "ANALYSIS_MASK_KEY"):
            if not e.get(name):
                raise RuntimeError(f"{name} is required")
        return cls(
            secret=e["ANALYSIS_SECRET"],
            mask_key=e["ANALYSIS_MASK_KEY"],
            data_dir=Path(e.get("ANALYSIS_DATA_DIR") or "/data"),
            port=int(e.get("PORT") or 8791),
            run_retention=int(e.get("RUN_RETENTION") or 30),
            ingest_interval_s=float(e.get("INGEST_INTERVAL_S") or 1.0),
            sec_contact=(e.get("SEC_CONTACT") or "").strip() or None,
            fred_api_key=(e.get("FRED_API_KEY") or "").strip() or None,
        )
