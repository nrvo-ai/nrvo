"""Settings, read from the environment once at start."""

import os
from dataclasses import dataclass
from pathlib import Path


@dataclass(frozen=True)
class Settings:
    secret: str
    mask_key: str
    data_dir: Path = Path("/data")
    port: int = 8791
    run_retention: int = 30

    def __post_init__(self) -> None:
        if self.run_retention < 1:
            raise ValueError(f"RUN_RETENTION must be at least 1 (full runs kept per owner), got {self.run_retention}")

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
        )
