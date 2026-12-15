"""The shared contract fixtures end to end: the real app over HTTP, every request signed.

The fixtures in ``contract-fixtures/`` are the ones the Worker's tests read, so this pins that what
the Worker sends is what the service accepts, and that the service's answers parse as its own models.
"""

import json
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from analysis.app import create_app
from analysis.config import Settings
from analysis.contract import EntityHit, ReadResult, Run
from analysis.seed import seed
from analysis.sign import sign_request

FIXTURES = Path(__file__).parent.parent / "contract-fixtures"
SECRET = "test-secret"


def fixture(name: str) -> bytes:
    return (FIXTURES / name).read_bytes()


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


def signed(client, method: str, path: str, body: bytes = b""):
    headers = sign_request(SECRET, method, path.split("?")[0], body)
    return client.request(method, path, content=body, headers={**headers, "content-type": "application/json"})


def ok(res):
    assert res.status_code == 200, res.text
    return res.json()


def test_full_run_then_its_orphans_and_attrs(app, client):
    request = json.loads(fixture("run-request.json"))
    run = Run.model_validate(ok(signed(client, "POST", "/runs", fixture("run-request.json"))))
    assert (run.key, run.owner, run.scope, run.snapshot_seq, run.snapshot_at) == (
        request["key"],
        request["owner"],
        "full",
        request["snapshot"]["seq"],
        request["snapshot"]["at"],
    )

    assert app.state.runs.wait_idle(10)
    done = Run.model_validate(ok(signed(client, "GET", f"/runs/{run.run_id}")))
    assert (done.run_id, done.status, done.error, done.base_run_id) == (run.run_id, "done", None, None)
    assert done.finished_at is not None
    # The one exposure to an id the catalog does not know (exposure c, toId e_unknownq3m7x2c5vb).
    orphan = {
        "source": "exposure",
        "id": "exp_desk.team_7k2m9q4x1c0zab.0000000000000c",
        "entityId": "e_unknownq3m7x2c5vb",
    }
    assert [o.model_dump(by_alias=True) for o in done.orphans] == [orphan]

    body = json.dumps({"name": "run.orphans", "owner": request["owner"], "runId": run.run_id}).encode()
    orphans = ReadResult.model_validate(ok(signed(client, "POST", "/read", body)))
    assert (orphans.run_id, orphans.base_run_id, orphans.snapshot_seq) == (run.run_id, None, 7)
    assert orphans.snapshot_at == request["snapshot"]["at"]
    assert (orphans.rows, orphans.truncated) == ([orphan], False)

    attrs = ReadResult.model_validate(ok(signed(client, "POST", "/read", fixture("read-request.json"))))
    assert (attrs.run_id, attrs.snapshot_seq, attrs.truncated) == (run.run_id, 7, False)
    # As of 2022-01-03: Meta already renamed, still trading as FB.
    got = {(r["entityId"], r["attr"]): r["value"] for r in attrs.rows}
    assert got[("e_metaj7s4c2vbxu3m", "ticker")] == "FB"
    assert got[("e_metaj7s4c2vbxu3m", "name")] == "Meta Platforms"
    assert got[("e_zimkfjw3qhd7a2bn", "ticker")] == "ZIM"


def test_authored_run_builds_on_the_full_run(app, client):
    full = Run.model_validate(ok(signed(client, "POST", "/runs", fixture("run-request.json"))))
    assert app.state.runs.wait_idle(10)

    request = json.loads(fixture("run-request.json"))
    request.update(key="fixture_run_2", scope="authored")
    request["snapshot"]["seq"] = 8
    authored = Run.model_validate(ok(signed(client, "POST", "/runs", json.dumps(request).encode())))
    assert app.state.runs.wait_idle(10)
    done = Run.model_validate(ok(signed(client, "GET", f"/runs/{authored.run_id}")))
    assert (done.status, done.scope, done.base_run_id, done.snapshot_seq) == ("done", "authored", full.run_id, 8)


def test_entities_lookup_of_fixture_ids(client):
    hits = [
        EntityHit.model_validate(h)
        for h in ok(signed(client, "GET", "/entities?ids=e_zimkfjw3qhd7a2bn,e_wmtcg5r2xv4pl7ya"))
    ]
    assert [(h.id, h.ticker) for h in hits] == [("e_zimkfjw3qhd7a2bn", "ZIM"), ("e_wmtcg5r2xv4pl7ya", "WMT")]
