"""Raw archive: what a source returned, kept as received. Put once, never overwritten or deleted."""

from datetime import date
from pathlib import Path


class ArchiveExists(Exception):
    """Raised when a put would overwrite an archived file."""


class Archive:
    """Layout: ``<root>/raw/<source>/<YYYY-MM-DD>/<name>``."""

    def __init__(self, root: Path):
        self.root = Path(root)

    def _path(self, source: str, day: date, name: str) -> Path:
        for part in (source, name):
            if not part or part in (".", "..") or "/" in part or "\\" in part:
                raise ValueError(f"bad archive path part: {part!r}")
        return self.root / "raw" / source / day.isoformat() / name

    def put(self, source: str, day: date, name: str, data: bytes) -> Path:
        path = self._path(source, day, name)
        path.parent.mkdir(parents=True, exist_ok=True)
        try:
            with path.open("xb") as f:  # exclusive create: atomic refusal to overwrite
                f.write(data)
        except FileExistsError as e:
            raise ArchiveExists(str(path)) from e
        return path

    def get(self, source: str, day: date, name: str) -> bytes:
        return self._path(source, day, name).read_bytes()

    def days(self, source: str) -> list[date]:
        base = self.root / "raw" / source
        if not base.is_dir():
            return []
        return sorted(date.fromisoformat(p.name) for p in base.iterdir() if p.is_dir())
