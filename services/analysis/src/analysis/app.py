"""The FastAPI app: every route but /healthz sits behind the request signature."""

import re
from collections.abc import Callable
from contextlib import asynccontextmanager
from datetime import date, datetime
from typing import Annotated

import httpx
from fastapi import FastAPI, Query, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse

from . import reads_company, reads_market  # noqa: F401  (registers their reads)
from .config import Settings
from .contract import Day, EntityHit, Ingest, IngestRequest, QueryRequest, ReadRequest, Run, RunRequest
from .ingest.fetch import SourceRefused
from .ingest.manager import IngestManager
from .query import execute_query
from .reads import ReadError, execute_read
from .runs import KeyOwnerMismatch, RunManager, UnknownIngest
from .schema import describe_schema
from .sign import verify_request
from .store.catalog import Catalog

UNSIGNED_PATHS = {"/healthz"}
# GET /entities?ids=: at most this many ids per call.
MAX_IDS = 50
ID_PATTERN = re.compile(r"[a-z0-9_]+")


def error_response(status: int, code: str, message: str, permanent: bool) -> JSONResponse:
    """The error shape of the contract. ``permanent`` in the body, not the status, says whether a retry can help."""
    return JSONResponse(status_code=status, content={"code": code, "message": message, "permanent": permanent})


class NoNetwork(httpx.BaseTransport):
    """The transport of an app that was given none: each source is refused at once, before any request."""

    def handle_request(self, request: httpx.Request) -> httpx.Response:
        raise SourceRefused(f"this app has no network access, so {request.url.host} was not asked")


def create_app(
    settings: Settings,
    *,
    transport: httpx.BaseTransport | None = None,
    clock: Callable[[], datetime] | None = None,
    sleep: Callable[[float], None] | None = None,
) -> FastAPI:
    """``transport`` carries the ingests' downloads. Without one nothing can be downloaded, so that only ``main``
    reaches the real sources; ``clock`` and ``sleep`` are the ingests' too (the real ones when absent)."""
    catalog = Catalog(settings.data_dir / "catalog.duckdb")
    runs = RunManager(settings, catalog, loading=True)
    ingests = IngestManager(
        settings,
        catalog,
        transport or NoNetwork(),
        on_finished=runs.ingest_finished,
        on_loaded=runs.market_loaded,
        clock=clock,
        sleep=sleep,
    )

    @asynccontextmanager
    async def lifespan(_: FastAPI):
        yield
        ingests.close()
        runs.close()
        catalog.close()

    app = FastAPI(title="analysis", docs_url=None, redoc_url=None, openapi_url=None, lifespan=lifespan)
    app.state.settings = settings
    app.state.catalog = catalog
    app.state.runs = runs
    app.state.ingests = ingests

    @app.exception_handler(RequestValidationError)
    async def invalid_request(_: Request, exc: RequestValidationError):
        first = exc.errors()[0]
        where = ".".join(str(p) for p in first["loc"] if p != "body")
        return error_response(422, "invalid_request", f"{where or 'body'}: {first['msg']}", True)

    @app.middleware("http")
    async def require_signature(request: Request, call_next):
        if request.url.path in UNSIGNED_PATHS:
            return await call_next(request)
        # The path without the query string, as the Worker signs url.pathname. request.body()
        # caches the bytes, so the route can read them again.
        body = await request.body()
        if not verify_request(settings.secret, request.method, request.url.path, body, request.headers):
            return error_response(401, "bad_signature", "The request signature is missing or invalid.", True)
        return await call_next(request)

    @app.get("/healthz")
    async def healthz():
        return {"ok": True}

    def wire(answer: Run | Ingest) -> JSONResponse:
        return JSONResponse(answer.model_dump(mode="json", by_alias=True))

    @app.post("/ingests")
    def start_ingest(req: IngestRequest):
        return wire(ingests.start(req))

    @app.get("/ingests/{ingest_id}")
    def get_ingest(ingest_id: str):
        ingest = ingests.get(ingest_id)
        if ingest is None:
            return error_response(404, "unknown_ingest", "No ingest with that id.", True)
        return wire(ingest)

    @app.post("/runs")
    def start_run(req: RunRequest):
        try:
            return wire(runs.start(req))
        except KeyOwnerMismatch as e:
            return error_response(422, "invalid_request", str(e), True)
        except UnknownIngest:
            return error_response(422, "unknown_ingest", "afterIngest: no ingest with that key.", True)

    @app.get("/runs/{run_id}")
    def get_run(run_id: str):
        run = runs.get(run_id)
        if run is None:
            return error_response(404, "unknown_run", "No run with that id.", True)
        return wire(run)

    @app.post("/read")
    def read(req: ReadRequest):
        try:
            result = execute_read(settings, runs, catalog, req)
        except ReadError as e:
            return error_response(e.status, e.code, str(e), e.permanent)
        return JSONResponse(result.model_dump(mode="json", by_alias=True))

    @app.post("/query")
    def query(req: QueryRequest):
        try:
            result = execute_query(settings, runs, req)
        except ReadError as e:
            return error_response(e.status, e.code, str(e), e.permanent)
        return JSONResponse(result.model_dump(mode="json", by_alias=True))

    @app.get("/schema")
    def schema():
        return JSONResponse(describe_schema().model_dump(mode="json", by_alias=True))

    @app.get("/entities")
    def entities(
        q: Annotated[str | None, Query(min_length=1)] = None,
        ids: Annotated[str | None, Query()] = None,
        as_of: Annotated[Day | None, Query(alias="asOf")] = None,
        limit: Annotated[int, Query(ge=1, le=50)] = 10,
    ):
        if (q is None) == (ids is None):
            return error_response(422, "invalid_request", "Pass exactly one of q and ids.", True)
        day = date.fromisoformat(as_of) if as_of else None
        if ids is not None:
            wanted = ids.split(",")
            if len(wanted) > MAX_IDS or not all(ID_PATTERN.fullmatch(i) for i in wanted):
                return error_response(
                    422, "invalid_request", f"ids: 1 to {MAX_IDS} comma-separated ids of [a-z0-9_].", True
                )
            found = catalog.lookup(wanted, day)
        else:
            found = catalog.search(q, day, limit)
        hits = [EntityHit(**vars(h)) for h in found]
        return JSONResponse([h.model_dump(mode="json", by_alias=True) for h in hits])

    return app


def main() -> FastAPI:
    """`uvicorn analysis.app:main --factory --host 0.0.0.0 --port $PORT`."""
    return create_app(Settings.from_env(), transport=httpx.HTTPTransport())
