import json
import time
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from analysis import query as query_mod
from analysis.app import create_app
from analysis.config import Settings
from analysis.contract import RunRequest
from analysis.seed import seed
from analysis.sign import sign_request

FIXTURES = Path(__file__).parent.parent / "contract-fixtures"
SECRET = "test-secret"
OWNER = "team_7k2m9q4x1c0zab"


@pytest.fixture
def app(tmp_path):
    app = create_app(Settings(secret=SECRET, data_dir=tmp_path, mask_key="mask-key"))
    seed(app.state.catalog, FIXTURES / "entities.json")
    yield app
    app.state.ingests.close()
    app.state.runs.close()
    app.state.catalog.close()


@pytest.fixture
def client(app):
    return TestClient(app)


def start(app, key="k1"):
    body = json.loads((FIXTURES / "run-request.json").read_text())
    run = app.state.runs.start(RunRequest.model_validate({**body, "key": key}))
    assert app.state.runs.wait_idle(10)
    return app.state.runs.get(run.run_id)


def query(client, **body):
    body.setdefault("owner", OWNER)
    raw = json.dumps(body).encode()
    headers = sign_request(SECRET, "POST", "/query", raw)
    return client.post("/query", content=raw, headers={**headers, "content-type": "application/json"})


def refused(res, code, permanent=True):
    assert res.status_code == 422, res.text
    got = res.json()
    assert (got["code"], got["permanent"]) == (code, permanent), got
    return got


def test_select_works(app, client):
    run = start(app)
    res = query(client, sql="SELECT snapshot_seq, scope FROM run.run_info")
    assert res.status_code == 200, res.text
    got = res.json()
    assert got["columns"] == ["snapshot_seq", "scope"]
    assert got["rows"] == [[7, run.scope]]
    assert (got["runId"], got["baseRunId"], got["snapshotSeq"], got["truncated"]) == (run.run_id, None, 7, False)
    assert got["snapshotAt"] == "2026-12-15T22:00:00.000Z"
    n = query(client, sql="SELECT count(*) FROM cat.entities", runId=run.run_id).json()["rows"][0][0]
    assert n > 0


def test_limit_truncates(app, client):
    start(app)
    got = query(client, sql="SELECT * FROM range(10)", limit=3).json()
    assert len(got["rows"]) == 3 and got["truncated"] is True
    got = query(client, sql="SELECT * FROM range(3)", limit=3).json()
    assert len(got["rows"]) == 3 and got["truncated"] is False


def test_byte_cap_truncates(app, client):
    start(app)
    got = query(client, sql="SELECT repeat('x', 5000) AS pad FROM range(100)", limit=2000).json()
    assert got["truncated"] is True and 0 < len(got["rows"]) < 100


def test_json_safe_values(app, client):
    start(app)
    got = query(client, sql="SELECT DATE '2024-01-02', 1.5::DECIMAL(4,1)").json()
    assert got["rows"] == [["2024-01-02", 1.5]]


@pytest.mark.parametrize(
    "sql",
    [
        "CREATE TABLE t (a INT)",
        "INSERT INTO run.run_info SELECT * FROM run.run_info",
        "DELETE FROM run.run_info",
        "COPY (SELECT 1) TO '/tmp/nrvo-query-out.csv'",
        "PRAGMA database_list",
        "LOAD httpfs",
    ],
)
def test_refuses_write(app, client, sql):
    start(app)
    refused(query(client, sql=sql), "query_refused")


def test_refuses_external_access(app, client):
    start(app)
    refused(query(client, sql="SELECT * FROM read_csv('/etc/passwd')"), "query_refused")


@pytest.mark.parametrize("sql", ["SET threads = 1", "ATTACH 'x.db'", "INSTALL httpfs", "RESET threads"])
def test_refuses_set_and_attach(app, client, sql):
    start(app)
    refused(query(client, sql=sql), "query_refused")


def test_refuses_two_statements(app, client):
    start(app)
    got = refused(query(client, sql="SELECT 1; SELECT 2"), "query_refused")
    assert "one statement" in got["message"].lower()


def test_parse_error_is_invalid(app, client):
    start(app)
    refused(query(client, sql="SELEC 1"), "query_invalid")


def test_unknown_table_is_invalid(app, client):
    start(app)
    refused(query(client, sql="SELECT * FROM run.nope"), "query_invalid")


def test_timeout_interrupts(app, client):
    start(app)
    t0 = time.monotonic()
    res = query(client, sql="SELECT count(*) FROM range(1000000000) a, range(1000) b", timeoutMs=200)
    elapsed = time.monotonic() - t0
    refused(res, "query_timeout", permanent=False)
    assert elapsed < 2


def test_refused_with_mask(app, client):
    refused(query(client, sql="SELECT 1", mask="w1"), "query_not_in_replay")  # before any run exists
    start(app)
    refused(query(client, sql="SELECT 1", mask="w1"), "query_not_in_replay")


def test_run_selection_errors(app, client):
    refused(query(client, sql="SELECT 1"), "no_run", permanent=False)
    start(app)
    refused(query(client, sql="SELECT 1", runId="r_nope"), "unknown_run")


def test_query_sees_only_the_owners_runs(app, client):
    mine = start(app, "k_a")
    body = json.loads((FIXTURES / "run-request.json").read_text())
    theirs = app.state.runs.start(RunRequest.model_validate({**body, "key": "k_b", "owner": "team_0000000000000b"}))
    assert app.state.runs.wait_idle(10)
    assert query(client, sql="SELECT 1").json()["runId"] == mine.run_id
    refused(query(client, sql="SELECT 1", runId=theirs.run_id), "unknown_run")


def test_bounds(client):
    assert query(client, sql="SELECT 1", limit=2001).json()["code"] == "invalid_request"
    assert query(client, sql="SELECT 1", timeoutMs=30001).json()["code"] == "invalid_request"
    assert query(client, sql="").json()["code"] == "invalid_request"


def test_huge_single_value_is_truncated_without_blowup(app, client):
    start(app)
    t0 = time.monotonic()
    res = query(client, sql="SELECT repeat('x', 400000000) AS big")
    elapsed = time.monotonic() - t0
    assert res.status_code == 200, res.text
    got = res.json()
    assert got["rows"] == [] and got["truncated"] is True and got["columns"] == ["big"]
    assert elapsed < 3


def test_duplicate_column_names(app, client):
    start(app)
    got = query(client, sql="SELECT 1 AS a, 2 AS a").json()
    assert got["columns"] == ["a", "a"] and got["rows"] == [[1, 2]]


def test_wide_range_respects_timeout(app, client):
    start(app)
    t0 = time.monotonic()
    res = query(client, sql="SELECT range(20000000)", timeoutMs=2000)
    assert time.monotonic() - t0 < 10  # one value is built in one uninterruptible step
    assert res.status_code == 422 and res.json()["code"] in {"query_timeout", "query_invalid"}


def test_trailing_semicolon_and_comment(app, client):
    start(app)
    for sql, want in [
        ("SELECT 1 AS a; -- done", [[1]]),
        ("SELECT 'x--y' /* c */ ;", [["x--y"]]),
        ("/* lead */ SELECT 1 -- c", [[1]]),
    ]:
        assert query(client, sql=sql).json()["rows"] == want, sql


def test_busy_when_two_queries_run(app, client, monkeypatch):
    start(app)
    monkeypatch.setattr(query_mod, "SLOT_WAIT_S", 0.05)
    assert query_mod._SLOTS.acquire(timeout=1) and query_mod._SLOTS.acquire(timeout=1)
    try:
        res = query(client, sql="SELECT 1")
        assert res.status_code == 503
        assert (res.json()["code"], res.json()["permanent"]) == ("query_busy", False)
    finally:
        query_mod._SLOTS.release()
        query_mod._SLOTS.release()
    assert query(client, sql="SELECT 1").status_code == 200


def test_error_text_with_permission_is_invalid(app, client):
    start(app)
    refused(query(client, sql="SELECT CAST('permission denied' AS INT)"), "query_invalid")


@pytest.mark.parametrize("name", ["q", "h_len", "h_tot", "h_keep", "h_rn", "c1", "c2"])
def test_column_named_like_a_helper_does_not_bypass_sizing(app, client, name):
    start(app)
    got = query(client, sql=f"SELECT 'x' AS {name}, repeat('y', 50000000) AS big").json()
    assert got["truncated"] is True and got["rows"] == []
    assert got["columns"] == [name, "big"]


def test_wide_rows_fill_the_cap(app, client):
    start(app)
    cols = ", ".join(f"i AS {'c' * 28}{chr(97 + k)}" for k in range(21))
    got = query(client, sql=f"SELECT {cols} FROM range(2000) t(i)", limit=2000).json()
    assert len(got["rows"]) == 2000 and got["truncated"] is False
