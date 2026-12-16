"""``python -m analysis.ingest``: the operator's commands.

``start`` and ``status`` ask the running service over signed HTTP, because it alone may open the catalog. ``rebuild``
works on the data folder itself, so it needs the service stopped. The ``stooq-*`` commands are in ``analysis.stooq``.
"""

import argparse
import json
import os
import sys
import time
from collections import Counter
from collections.abc import Callable, Mapping
from datetime import UTC, datetime

import duckdb
import httpx

from .. import stooq
from ..config import Settings
from ..sign import sign_request
from ..store.archive import Archive
from ..store.catalog import Catalog
from ..store.market import MarketStore
from .load import Loader
from .manager import SOURCES

_POLL_S = 5.0
_FINISHED = ("done", "partial", "failed")


class _Refused(Exception):
    """The service could not be asked, or said no; the text says why."""


def _ask(args: argparse.Namespace, settings: Settings, method: str, path: str, body: dict | None = None) -> dict:
    url = (args.url or f"http://127.0.0.1:{settings.port}").rstrip("/")
    data = b"" if body is None else json.dumps(body).encode()
    headers = {**sign_request(settings.secret, method, path, data), "content-type": "application/json"}
    try:
        # No proxy from the environment: the service is on this host.
        with httpx.Client(transport=args.transport, timeout=30.0, trust_env=False) as client:
            response = client.request(method, url + path, content=data, headers=headers)
            answer = response.json()
    except (httpx.HTTPError, httpx.InvalidURL) as e:
        raise _Refused(f"the service at {url} did not answer: {type(e).__name__}: {e}") from e
    except ValueError as e:
        raise _Refused(f"{url} answered status {response.status_code} and no JSON: is it the analysis service?") from e
    if response.status_code != 200:
        raise _Refused(f"{answer.get('code')}: {answer.get('message')}")
    return answer


def _show(ingest: dict) -> None:
    print(f"{ingest['ingestId']}  {ingest['key']}  {ingest['status']}")
    for s in ingest["sources"]:
        counts = f"{s['fetched']}/{s['requested']} fetched, {s['failed']} failed, {s['rows']} rows"
        print(f"  {s['source']:<9} {s['status']:<8} {counts}" + (f"  {s['message']}" if s["message"] else ""))
    sys.stdout.flush()


def _list(text: str) -> list[str]:
    values = [v.strip() for v in text.split(",") if v.strip()]
    if not values:
        raise argparse.ArgumentTypeError("the list is empty")
    return values


def _sources(text: str) -> list[str]:
    values = _list(text)
    if unknown := [v for v in values if v not in SOURCES]:
        raise argparse.ArgumentTypeError(f"unknown source {', '.join(unknown)}; they are {', '.join(SOURCES)}")
    return values


def _start(args: argparse.Namespace, settings: Settings) -> int:
    body = {
        "key": args.key or f"manual_{datetime.now(UTC):%Y%m%dt%H%M%S}",
        "sources": args.sources,
        "symbols": args.symbols,
        "allSymbols": args.all,
    }
    ingest = _ask(args, settings, "POST", "/ingests", body)
    _show(ingest)
    if not args.wait:
        return 0
    path = f"/ingests/{ingest['ingestId']}"
    while ingest["status"] not in _FINISHED:
        args.sleep(_POLL_S)
        before = ingest
        try:
            ingest = _ask(args, settings, "GET", path)
        except _Refused as e:
            raise _Refused(f"{e}\nThe ingest goes on without us; ask again with: status {before['ingestId']}") from e
        if ingest != before:
            _show(ingest)
    return 0 if ingest["status"] == "done" else 1


def _status(args: argparse.Namespace, settings: Settings) -> int:
    _show(_ask(args, settings, "GET", f"/ingests/{args.id}"))
    return 0


def _rebuild(args: argparse.Namespace, settings: Settings) -> int:
    root = settings.data_dir
    archive = Archive(root)
    if not archive.items():
        raise _Refused(f"there is no archived item in {root}/raw, so there is nothing to rebuild from")
    try:
        catalog = Catalog(root / "catalog.duckdb")
    except duckdb.IOException as e:
        if "lock" not in str(e).lower():
            raise
        raise _Refused(
            f"another process holds {root}/catalog.duckdb, most likely the running service: only one may have it open. "
            "Stop the service, run this again and start it. Nothing was changed.\n"
            "(To rebuild the market store alone: stop the service, delete market/ and start it.)"
        ) from e
    try:
        results = Loader(archive, catalog, MarketStore(root)).rebuild()
    finally:
        catalog.close()
    counts = Counter(r.status for r in results)
    summary = ", ".join(f"{n} {status}" for status, n in counts.items())
    print(f"rebuilt from {len(results)} archived items ({summary}): {sum(r.rows for r in results)} rows")
    for r in results:
        if r.error:
            print(f"  item {r.seq} ({r.source}) {r.status}: {r.error}")
    return 0


def _parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="python -m analysis.ingest", description="Download and load market data.")
    commands = parser.add_subparsers(required=True, metavar="command")
    service = argparse.ArgumentParser(add_help=False)
    service.add_argument("--url", help="the running service (default: http://127.0.0.1:$PORT)")

    p = commands.add_parser("start", parents=[service], help="start an ingest on the running service")
    p.add_argument("--key", help="[a-z0-9_]; a key used before starts nothing (default: made from the time)")
    p.add_argument("--sources", type=_sources, metavar="A,B", help=f"of {', '.join(SOURCES)} (default: all)")
    which = p.add_mutually_exclusive_group()
    which.add_argument(
        "--symbols",
        type=_list,
        metavar="A,B",
        help="for bars and companies, as in the listings files ('BRK.B,ABR$D', quoted: the shell reads $); they are "
        "tracked from then on (default: the assets already tracked)",
    )
    which.add_argument("--all", action="store_true", help="for bars and companies: every listed symbol")
    p.add_argument("--wait", action="store_true", help="follow it to its end; exit 1 unless every source is done")
    p.set_defaults(run=_start)

    p = commands.add_parser("status", parents=[service], help="show an ingest of the running service")
    p.add_argument("id", help="the ingest id that start printed")
    p.set_defaults(run=_status)

    p = commands.add_parser(
        "rebuild", help="with the service stopped: drop what was loaded and load the raw archive again"
    )
    p.set_defaults(run=_rebuild)
    stooq.add_commands(commands)
    return parser


def main(
    argv: list[str] | None = None,
    *,
    env: Mapping[str, str] | None = None,
    transport: httpx.BaseTransport | None = None,
    sleep: Callable[[float], None] = time.sleep,
) -> int:
    args = _parser().parse_args(argv)
    args.transport, args.sleep = transport, sleep
    try:
        settings = Settings.from_env(dict(os.environ if env is None else env))
    except (RuntimeError, ValueError) as e:
        print(e, file=sys.stderr)
        return 2
    try:
        return args.run(args, settings)
    except _Refused as e:
        print(e, file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
