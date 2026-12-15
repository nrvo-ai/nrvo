"""``python -m analysis.seed <file.json> [catalog.duckdb]``: load entities for dev and tests.

The file is ``[{id?, kind, attrs: [{attr, value, valid_from, valid_to?, known_at?}]}]`` (see
``contract-fixtures/entities.json``). ``known_at`` is when the fact was public (an ISO time or day, UTC); a fact
without it is backfilled: scored reads never see it.
"""

import json
import sys
from pathlib import Path

from analysis.config import Settings
from analysis.store.catalog import Catalog


def seed(catalog: Catalog, file: Path) -> list[str]:
    return [catalog.add_entity(e["kind"], e.get("attrs", []), e.get("id")) for e in json.loads(Path(file).read_text())]


def main(argv: list[str]) -> int:
    if not argv or len(argv) > 2:
        print("usage: python -m analysis.seed <entities.json> [catalog.duckdb]", file=sys.stderr)
        return 2
    path = Path(argv[1]) if len(argv) == 2 else Settings.from_env().data_dir / "catalog.duckdb"
    catalog = Catalog(path)
    ids = seed(catalog, Path(argv[0]))
    catalog.close()
    print(f"seeded {len(ids)} entities into {path}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
