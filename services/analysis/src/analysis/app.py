"""The FastAPI app: every route but /healthz sits behind the request signature."""

from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse

from .config import Settings
from .sign import verify_request

UNSIGNED_PATHS = {"/healthz"}


def error_response(status: int, code: str, message: str, permanent: bool) -> JSONResponse:
    """The error shape of the contract: 422 for permanent refusals, 503 for transient ones."""
    return JSONResponse(status_code=status, content={"code": code, "message": message, "permanent": permanent})


def create_app(settings: Settings) -> FastAPI:
    app = FastAPI(title="analysis", docs_url=None, redoc_url=None, openapi_url=None)
    app.state.settings = settings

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

    return app


def main() -> FastAPI:
    """`uvicorn analysis.app:main --factory --host 0.0.0.0 --port $PORT`."""
    return create_app(Settings.from_env())
