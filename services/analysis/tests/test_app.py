import pytest
from fastapi import Request
from fastapi.testclient import TestClient

from analysis.app import create_app
from analysis.config import Settings
from analysis.sign import sign_request

SECRET = "test-secret"


@pytest.fixture
def app(tmp_path):
    return create_app(Settings(secret=SECRET, data_dir=tmp_path, mask_key="mask"))


@pytest.fixture
def client(app):
    return TestClient(app)


def test_healthz_unsigned(client):
    res = client.get("/healthz")
    assert res.status_code == 200
    assert res.json() == {"ok": True}


def test_unsigned_route_401(client):
    res = client.post("/runs", content=b"{}")
    assert res.status_code == 401
    body = res.json()
    assert body["code"] == "bad_signature"
    assert body["permanent"] is True
    assert isinstance(body["message"], str)


def test_wrong_secret_401(client):
    headers = sign_request("wrong", "POST", "/runs", b"{}")
    assert client.post("/runs", content=b"{}", headers=headers).status_code == 401


def test_signed_request_reaches_route_with_body_intact(app, client):
    @app.post("/echo")
    async def echo(request: Request):
        return {"body": (await request.body()).decode()}

    body = b'{"a":1}'
    headers = sign_request(SECRET, "POST", "/echo", body)
    res = client.post("/echo?x=1", content=body, headers=headers)
    assert res.status_code == 200
    assert res.json() == {"body": '{"a":1}'}


def test_schema_lists_registered_tables(client):
    from analysis.store.tables import TableSpec, register, registry_scope

    with registry_scope():
        register(TableSpec("fake_causal", "causal", {"entity_id": "VARCHAR", "value": "DOUBLE"}, ("entity_id",)))
        register(TableSpec("fake_windowed", "windowed", {"score": "INTEGER"}))
        res = client.get("/schema", headers=sign_request(SECRET, "GET", "/schema", b""))
    assert res.status_code == 200
    tables = {t["name"]: t for t in res.json()["tables"]}
    cols = lambda n: [(c["name"], c["type"]) for c in tables[n]["columns"]]  # noqa: E731
    assert (tables["run.fake_causal"]["schema"], tables["run.fake_causal"]["kind"]) == ("run", "causal")
    assert cols("run.fake_causal") == [
        ("entity_id", "VARCHAR"),
        ("value", "DOUBLE"),
        ("run_id", "VARCHAR"),
        ("data_through", "DATE"),
    ]
    assert tables["run.fake_windowed"]["kind"] == "windowed"
    assert cols("run.fake_windowed")[-3:] == [("run_id", "VARCHAR"), ("data_through", "DATE"), ("pit_date", "DATE")]
    assert tables["run.run_info"]["kind"] == "metadata"
    run_info = ["run_id", "scope", "base_run_id", "snapshot_seq", "snapshot_at", "market_seq"]
    assert [c for c, _ in cols("run.run_info")] == run_info
    assert tables["run.snapshot"]["kind"] == "metadata"
    for n in ("entities", "entity_attrs", "aliases"):
        assert (tables[f"cat.{n}"]["schema"], tables[f"cat.{n}"]["kind"]) == ("cat", "catalog")
    assert [c for c, _ in cols("cat.aliases")] == [
        "old_id", "new_id", "since", "known_at", "known_basis", "recorded_at", "src_seq",
    ]  # fmt: skip
    assert "cat.runs" not in tables
    for n in ("bars", "bar_revisions", "corporate_actions", "driver_values", "series"):
        assert (tables[f"mkt.{n}"]["schema"], tables[f"mkt.{n}"]["kind"]) == ("mkt", "market")
    prices = ["entity_id", "date", "open", "high", "low", "close", "volume", "known_on", "src_seq"]
    assert [c for c, _ in cols("mkt.bars")] == [c for c, _ in cols("mkt.bar_revisions")] == prices


def test_schema_needs_signature(client):
    assert client.get("/schema").status_code == 401


def test_schema_json_matches_the_workers_copy():
    """The Worker commits this answer (for market.query's description); regenerate with
    `python -m analysis.schema > workers/markets/src/analysis/schema.json` from services/analysis."""
    import json
    from pathlib import Path

    from analysis.schema import describe_schema

    committed = Path(__file__).parents[3] / "workers/markets/src/analysis/schema.json"
    assert json.loads(committed.read_text()) == describe_schema().model_dump(mode="json", by_alias=True)
