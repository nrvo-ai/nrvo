import json
import logging
import threading
from datetime import datetime
from pathlib import Path

import duckdb
import httpx
import pytest
from fake_sources import Gate, Service
from fastapi.testclient import TestClient

from analysis.app import create_app
from analysis.config import Settings
from analysis.contract import RunRequest
from analysis.ingest.load import Loader
from analysis.runs import RunManager
from analysis.seed import seed
from analysis.sign import sign_request
from analysis.store.catalog import Catalog
from analysis.store.market import MarketStore
from analysis.store.tables import cat_file, run_file

FIXTURES = Path(__file__).parent.parent / "contract-fixtures"
SECRET = "test-secret"
# The fixture exposure from META to an entity the catalog does not know.
META_UNKNOWN_X = "exp_desk.team_7k2m9q4x1c0zab.0000000000000c"
# Two desks: the fixture's and another.
OWNER = "team_7k2m9q4x1c0zab"
OTHER = "team_0000000000000b"


def snapshot_json(**over) -> dict:
    return {**json.loads((FIXTURES / "snapshot.json").read_text()), **over}


def request(key: str, snapshot: dict, scope="full", base=None, owner=OWNER) -> RunRequest:
    return RunRequest.model_validate(
        {"key": key, "owner": owner, "scope": scope, "baseRunId": base, "snapshot": snapshot}
    )


@pytest.fixture
def settings(tmp_path):
    return Settings(secret=SECRET, data_dir=tmp_path, mask_key="mask")


@pytest.fixture
def catalog(settings):
    c = Catalog(settings.data_dir / "catalog.duckdb")
    c.seeded_ids = seed(c, FIXTURES / "entities.json")
    yield c
    c.close()


@pytest.fixture
def manager(settings, catalog):
    m = RunManager(settings, catalog)
    yield m
    m.close()


def finish(manager, req):
    run = manager.start(req)
    assert manager.wait_idle(10)
    return manager.get(run.run_id)


def test_start_is_idempotent_by_key(manager):
    first = manager.start(request("k1", snapshot_json()))
    again = manager.start(request("k1", snapshot_json(seq=99)))
    assert again.run_id == first.run_id
    assert first.run_id.startswith("r_") and len(first.run_id) == 18
    assert manager.wait_idle(10)
    assert manager.get(first.run_id).snapshot_seq == 7


def test_runs_are_serialized(manager):
    a = manager.start(request("a", snapshot_json()))
    b = manager.start(request("b", snapshot_json()))
    assert manager.wait_idle(10)
    a, b = manager.get(a.run_id), manager.get(b.run_id)
    assert a.status == b.status == "done"
    assert b.started_at >= a.finished_at
    assert a.finished_at.endswith("Z") and len(a.finished_at) == len("2026-12-15T22:30:00.000Z")


def test_orphans_listed(manager):
    run = finish(manager, request("o", snapshot_json()))
    assert run.status == "done"
    assert [(o.source, o.id, o.entity_id) for o in run.orphans] == [("exposure", META_UNKNOWN_X, "e_unknownq3m7x2c5vb")]


def test_alias_is_not_an_orphan(manager, catalog):
    gone = catalog.add_entity("asset", [])
    catalog.add_alias(gone, catalog.seeded_ids[0])
    snap = snapshot_json()
    snap["memberships"][0]["memberId"] = gone
    assert [o.id for o in finish(manager, request("al", snap)).orphans] == [META_UNKNOWN_X]


def test_authored_needs_base(manager):
    run = finish(manager, request("auth", snapshot_json(), scope="authored"))
    assert run.status == "failed"
    assert run.error == "no_base_run"


def test_authored_uses_latest_done_full_run_or_the_named_one(manager):
    full1 = finish(manager, request("f1", snapshot_json()))
    full2 = finish(manager, request("f2", snapshot_json()))
    assert finish(manager, request("a1", snapshot_json(), scope="authored")).base_run_id == full2.run_id
    assert (
        finish(manager, request("a2", snapshot_json(), scope="authored", base=full1.run_id)).base_run_id == full1.run_id
    )
    bad = finish(manager, request("a3", snapshot_json(), scope="authored", base="r_nope"))
    assert (bad.status, bad.error) == ("failed", "unknown_base_run")


def test_run_files(manager, settings):
    run = finish(manager, request("files", snapshot_json()))
    for path in (run_file(settings.data_dir, run.run_id), cat_file(settings.data_dir, run.run_id)):
        assert path.stat().st_mode & 0o222 == 0
    con = duckdb.connect(":memory:")
    con.execute(f"ATTACH '{run_file(settings.data_dir, run.run_id)}' AS run (READ_ONLY)")
    con.execute(f"ATTACH '{cat_file(settings.data_dir, run.run_id)}' AS cat (READ_ONLY)")
    assert con.execute("SELECT run_id, scope, base_run_id, snapshot_seq, snapshot_at FROM run.run_info").fetchall() == [
        (run.run_id, "full", None, 7, datetime(2026, 12, 15, 22, 0))
    ]
    assert (run.owner, run.snapshot_at) == (OWNER, "2026-12-15T22:00:00.000Z")
    assert json.loads(con.execute("SELECT snapshot FROM run.snapshot").fetchone()[0])["seq"] == 7
    assert con.execute("SELECT count(*) FROM cat.entities").fetchone()[0] == 5
    assert con.execute("SELECT count(*) FROM cat.entity_attrs").fetchone()[0] > 5
    con.close()


def test_run_file_read_only(manager, settings):
    run = finish(manager, request("ro", snapshot_json()))
    assert run_file(settings.data_dir, run.run_id).stat().st_mode & 0o222 == 0


def test_catalog_copy_is_frozen(manager, settings, catalog):
    run = finish(manager, request("frz", snapshot_json()))
    catalog.add_entity("asset", [])
    con = duckdb.connect(str(cat_file(settings.data_dir, run.run_id)), read_only=True)
    assert con.execute("SELECT count(*) FROM entities").fetchone()[0] == 5
    con.close()


def test_prune_keeps_referenced(manager, settings):
    ids = [finish(manager, request(f"p{i}", snapshot_json())).run_id for i in range(5)]
    manager.prune(2, {ids[0]})
    assert [manager.get(i) is not None for i in ids] == [True, False, False, True, True]
    assert [run_file(settings.data_dir, i).exists() for i in ids] == [True, False, False, True, True]
    assert [cat_file(settings.data_dir, i).exists() for i in ids] == [True, False, False, True, True]


def test_prune_keeps_authored_while_base_kept(manager):
    full1 = finish(manager, request("f1", snapshot_json()))
    auth = finish(manager, request("a1", snapshot_json(), scope="authored", base=full1.run_id))
    full2 = finish(manager, request("f2", snapshot_json()))
    full3 = finish(manager, request("f3", snapshot_json()))
    manager.prune(2, set())
    assert manager.get(full1.run_id) is None and manager.get(auth.run_id) is None
    assert manager.get(full2.run_id) and manager.get(full3.run_id)


def test_prune_follows_references_of_chained_authored_runs(manager, settings):
    old = finish(manager, request("old", snapshot_json()))
    full = finish(manager, request("full", snapshot_json()))
    a1 = finish(manager, request("a1", snapshot_json(), scope="authored", base=full.run_id))
    a2 = finish(manager, request("a2", snapshot_json(referencedRunIds=[old.run_id]), scope="authored", base=a1.run_id))
    manager.prune(1, set())
    for run in (old, full, a1, a2):
        assert manager.get(run.run_id) is not None
        assert run_file(settings.data_dir, run.run_id).exists()
        assert cat_file(settings.data_dir, run.run_id).exists()


def test_full_run_prunes_to_retention_and_keeps_referenced(settings, catalog):
    m = RunManager(Settings(secret=SECRET, data_dir=settings.data_dir, mask_key="m", run_retention=1), catalog)
    try:
        a = finish(m, request("a", snapshot_json()))
        b = finish(m, request("b", snapshot_json(referencedRunIds=[a.run_id])))
        assert m.get(a.run_id) is not None
        c = finish(m, request("c", snapshot_json()))
        assert m.get(a.run_id) is None and m.get(b.run_id) is None and m.get(c.run_id)
    finally:
        m.close()


def test_runs_left_running_are_failed_on_restart(settings, catalog):
    m = RunManager(settings, catalog)
    run = m.start(request("x", snapshot_json()))
    assert m.wait_idle(10)
    m.close()
    catalog.cursor().execute("UPDATE runs SET status = 'running' WHERE run_id = ?", [run.run_id])
    m2 = RunManager(settings, catalog)
    try:
        assert (m2.get(run.run_id).status, m2.get(run.run_id).error) == ("failed", "interrupted")
    finally:
        m2.close()


@pytest.fixture
def app(settings):
    app = create_app(settings)
    yield app
    app.state.ingests.close()
    app.state.runs.close()
    app.state.catalog.close()


def signed(client, method, path, body: bytes = b""):
    headers = sign_request(SECRET, method, path, body)
    return client.request(method, path, content=body, headers={**headers, "content-type": "application/json"})


def test_route_roundtrip(app):
    client = TestClient(app)
    body = (FIXTURES / "run-request.json").read_bytes()
    res = signed(client, "POST", "/runs", body)
    assert res.status_code == 200
    run = res.json()
    assert set(run) == {
        "runId",
        "key",
        "owner",
        "scope",
        "baseRunId",
        "snapshotSeq",
        "snapshotAt",
        "status",
        "startedAt",
        "finishedAt",
        "error",
        "orphans",
    }
    assert app.state.runs.wait_idle(10)
    got = signed(client, "GET", f"/runs/{run['runId']}")
    assert got.status_code == 200
    assert got.json()["status"] == "done"
    assert got.json()["snapshotSeq"] == 7
    assert signed(client, "POST", "/runs", body).json()["runId"] == run["runId"]


def test_route_errors(app):
    client = TestClient(app)
    bad = signed(client, "POST", "/runs", b'{"key":"k","scope":"weird"}')
    assert bad.status_code == 422
    assert bad.json()["code"] == "invalid_request" and bad.json()["permanent"] is True
    notjson = signed(client, "POST", "/runs", b"{")
    assert notjson.status_code == 422 and notjson.json()["code"] == "invalid_request"
    missing = signed(client, "GET", "/runs/r_nothing")
    assert missing.status_code == 404
    assert missing.json()["code"] == "unknown_run" and missing.json()["permanent"] is True


@pytest.mark.parametrize(
    "mutate",
    [
        lambda b: b["snapshot"].update(at="2026-12-15T22:00:00"),
        lambda b: b["snapshot"]["memberships"][0].update(since="2021-13-45"),
        lambda b: b["snapshot"]["exposures"][0].update(knownAt="2026-12-01"),
        lambda b: b.update(baseRunId="r/../x"),
        lambda b: b.update(key="Has Space"),
        lambda b: b.pop("owner"),
        lambda b: b.update(owner="team.x"),
    ],
)
def test_route_rejects_bad_times_dates_and_ids(app, mutate):
    body = json.loads((FIXTURES / "run-request.json").read_text())
    mutate(body)
    res = signed(TestClient(app), "POST", "/runs", json.dumps(body).encode())
    assert res.status_code == 422 and res.json()["code"] == "invalid_request"


def test_fixtures_agree():
    request_json = json.loads((FIXTURES / "run-request.json").read_text())
    assert request_json["snapshot"] == json.loads((FIXTURES / "snapshot.json").read_text())
    assert RunRequest.model_validate(request_json).snapshot.seq == 7


def test_membership_orphan_names_the_membership(manager):
    snap = snapshot_json()
    snap["memberships"][0]["memberId"] = "e_unknownq3m7x2c5vb"
    orphans = finish(manager, request("mo", snap)).orphans
    assert ("membership", snap["memberships"][0]["id"], "e_unknownq3m7x2c5vb") in [
        (o.source, o.id, o.entity_id) for o in orphans
    ]


@pytest.mark.parametrize(
    "change",
    [
        lambda s: s["exposures"][0].update(id="Exp_Upper"),
        lambda s: s["labels"][0].update(id="lbl/desk"),
        lambda s: s["labels"][0].update(id=""),
        lambda s: s["labels"][0].update(id="x" * 129),
        lambda s: s["memberships"][1].update(memberId="lbl-desk"),
        lambda s: s["memberships"][0].update(memberId=s["labels"][0]["id"]),
    ],
)
def test_authored_ids_are_checked(change):
    snap = snapshot_json()
    change(snap)
    with pytest.raises(ValueError):
        request("bad", snap)


def test_authored_ids_are_opaque():
    """The service does not depend on the Worker's id layout: any [a-z0-9_.]{1,128}."""
    snap = snapshot_json()
    snap["exposures"][0]["id"] = "x_zim_wmt"
    snap["labels"][0]["id"] = "a" * 128
    snap["memberships"][1]["memberId"] = "lbl.v2.shipping"
    assert request("opaque", snap).snapshot.labels[0].id == "a" * 128


def test_owners_see_only_their_own_bases(manager):
    mine = finish(manager, request("f_a", snapshot_json()))
    theirs = finish(manager, request("f_b", snapshot_json(), owner=OTHER))
    assert (mine.owner, theirs.owner) == (OWNER, OTHER)
    # The latest full run is B's, but A's authored run builds on A's own.
    assert finish(manager, request("a_a", snapshot_json(), scope="authored")).base_run_id == mine.run_id
    stolen = finish(manager, request("a_x", snapshot_json(), scope="authored", base=theirs.run_id))
    assert (stolen.status, stolen.error) == ("failed", "unknown_base_run")
    lonely = finish(manager, request("a_c", snapshot_json(), scope="authored", owner="team_0000000000000c"))
    assert (lonely.status, lonely.error) == ("failed", "no_base_run")
    assert manager.latest_done(OTHER).run_id == theirs.run_id
    assert manager.get(theirs.run_id, OWNER) is None and manager.get(theirs.run_id, OTHER) is not None


def test_key_reused_by_another_owner_is_refused(app):
    client = TestClient(app)
    body = json.loads((FIXTURES / "run-request.json").read_text())
    assert signed(client, "POST", "/runs", json.dumps(body).encode()).status_code == 200
    body["owner"] = OTHER
    res = signed(client, "POST", "/runs", json.dumps(body).encode())
    assert res.status_code == 422
    assert (res.json()["code"], res.json()["permanent"]) == ("invalid_request", True)


def test_prune_keeps_the_latest_full_runs_of_each_owner(manager):
    a = [finish(manager, request(f"a{i}", snapshot_json())).run_id for i in range(3)]
    b = [finish(manager, request(f"b{i}", snapshot_json(), owner=OTHER)).run_id for i in range(2)]
    manager.prune(2, set())
    assert [manager.get(i) is not None for i in a] == [False, True, True]
    assert [manager.get(i) is not None for i in b] == [True, True]


def test_retention_below_one_is_refused():
    with pytest.raises(ValueError, match="RUN_RETENTION must be at least 1"):
        Settings.from_env({"ANALYSIS_SECRET": "s", "ANALYSIS_MASK_KEY": "m", "RUN_RETENTION": "0"})


def test_worker_survives_a_failing_fail(manager, monkeypatch, caplog):
    def broken_fail(run_id, code):
        raise RuntimeError("catalog gone")

    monkeypatch.setattr(manager, "_fail", broken_fail)
    with caplog.at_level(logging.ERROR, logger="analysis.runs"):
        stuck = finish(manager, request("auth", snapshot_json(), scope="authored"))  # no_base_run, then _fail raises
    assert stuck.status == "running"
    assert any("marking run" in r.getMessage() for r in caplog.records)
    monkeypatch.undo()
    assert finish(manager, request("next", snapshot_json())).status == "done"


# -- market data and ingests -----------------------------------------------------------------


@pytest.fixture
def service(tmp_path):
    s = Service(tmp_path)
    yield s
    s.close()


def start_run(service, key, after=None, **over):
    body = {**json.loads((FIXTURES / "run-request.json").read_text()), "key": key, "afterIngest": after, **over}
    return service.http("POST", "/runs", body)


def run_now(service, run):
    return service.app.state.runs.get(run.json()["runId"])


def market_seq(service, run):
    with duckdb.connect(str(run_file(service.root, run.run_id)), read_only=True) as con:
        return con.execute("SELECT market_seq FROM run_info").fetchone()[0]


def done_run(service, key, **over):
    run = start_run(service, key, **over)
    assert service.app.state.runs.wait_idle(10)
    run = run_now(service, run)
    assert run.status == "done", run
    return run


def test_a_run_notes_the_market_data_it_is_built_on(service):
    before = done_run(service, "f0")
    assert market_seq(service, before) is None
    service.ingest("i1", ["listings", "drivers"])
    full = done_run(service, "f1")
    assert market_seq(service, full) == 2
    service.ingest("i2", ["drivers"])
    # An authored run reads what its base read, not what came since.
    authored = done_run(service, "a1", scope="authored", baseRunId=full.run_id)
    assert market_seq(service, authored) == 2
    assert market_seq(service, done_run(service, "a2", scope="authored", baseRunId=authored.run_id)) == 2
    assert market_seq(service, done_run(service, "a0", scope="authored", baseRunId=before.run_id)) is None
    assert market_seq(service, done_run(service, "f2")) == 3


def test_an_authored_run_on_a_base_from_before_market_data(service):
    base = done_run(service, "f")
    path = run_file(service.root, base.run_id)
    path.chmod(0o644)
    with duckdb.connect(str(path)) as con:
        con.execute("ALTER TABLE run_info DROP COLUMN market_seq")
    assert market_seq(service, done_run(service, "a", scope="authored")) is None


def test_an_unknown_ingest_is_refused(service):
    res = start_run(service, "r", after="nightly_20261215")
    assert (res.status_code, res.json()["code"], res.json()["permanent"]) == (422, "unknown_ingest", True)
    assert service.cat("SELECT count(*) FROM runs") == [(0,)]
    # A known key answers with its run, whatever else the body says.
    known = done_run(service, "k")
    assert start_run(service, "k", after="nope").json()["runId"] == known.run_id


@pytest.mark.parametrize("status, result", [(200, "done"), (403, "failed")])
def test_a_run_waits_for_its_ingest_and_holds_up_no_other(service, status, result):
    gate = service.instead["gscpi_data.xlsx"] = Gate()
    if status != 200:
        service.instead["www.newyorkfed.org"] = httpx.Response(status)
    ingest = service.post("night", ["drivers"])
    assert gate.reached.wait(10)
    waiting = start_run(service, "w", after="night")
    other = start_run(service, "o")
    runs = service.app.state.runs
    assert not runs.wait_idle(0.5)
    assert (run_now(service, other).status, run_now(service, waiting).status) == ("done", "queued")
    gate.opened.set()
    assert service.finished(ingest)[0].status == result
    assert runs.wait_idle(10)
    run = run_now(service, waiting)
    assert run.status == "done" and market_seq(service, run) == (1 if status == 200 else None)
    # Finished by now: nothing to wait for.
    assert market_seq(service, done_run(service, "late", afterIngest="night")) == market_seq(service, run)


def test_a_run_accepted_just_as_its_ingest_finishes(service, monkeypatch):
    """Around the write of the final status: before it the run is set aside and let go, after it it does not wait."""
    ingests, accepted = service.ingests, []
    write, finished = ingests._write, ingests._on_finished

    def around(sql, params):
        final = "SET status = ?, finished_at" in sql and "UPDATE ingests" in sql
        if final:
            accepted.append(start_run(service, "before", after="night"))
        write(sql, params)
        if final:
            accepted.append(start_run(service, "after", after="night"))

    monkeypatch.setattr(ingests, "_write", around)
    monkeypatch.setattr(ingests, "_on_finished", lambda key: (accepted.append(0), finished(key)))
    service.ingest("night", ["drivers"])
    assert service.app.state.runs.wait_idle(10)
    assert accepted[2] == 0
    assert [run_now(service, r).status for r in accepted[:2]] == ["done", "done"]


def test_a_waiting_run_survives_a_restart(service):
    service.stop_after = 1  # in the middle of the listings
    ingest = service.post("night", ["listings"])
    service.ingests._thread.join(10)
    run = start_run(service, "w", after="night")
    assert run.json()["status"] == "queued"
    service.restart()
    assert service.finished(ingest)[0].status == "done" and service.app.state.runs.wait_idle(10)
    done = run_now(service, run)
    assert done.status == "done" and market_seq(service, done) == 1
    assert len(done.orphans) == 7  # the whole snapshot was kept: this catalog knows none of its ids
    assert service.cat("SELECT request FROM runs") == [(None,)]


@pytest.fixture
def slow_load(monkeypatch):
    """The load at start waits, or fails when an exception was put into ``fails``."""
    gate, load, fails = threading.Event(), Loader.load_pending, []

    def loading(self, *args):
        assert gate.wait(10)
        if fails:
            raise fails[0]
        return load(self, *args)

    monkeypatch.setattr(Loader, "load_pending", loading)
    return gate, fails


def without_store(service):
    """As after an update of the service with another version of the store."""
    service.ingests.wait_idle(10)
    service.close()
    for path in MarketStore(service.root).directory.glob("g*"):
        path.unlink()


def test_a_run_waits_until_the_market_store_is_built_again(service, slow_load):
    gate, _ = slow_load
    gate.set()
    service.ingest("night", ["drivers"])
    without_store(service)
    gate.clear()
    service.restart()
    first, second = start_run(service, "r1"), start_run(service, "r2", scope="authored")
    assert not service.app.state.runs.wait_idle(0.5)
    assert [run_now(service, r).status for r in (first, second)] == ["queued"] * 2
    gate.set()
    assert service.app.state.runs.wait_idle(10)
    for run in (first, second):
        assert run_now(service, run).status == "done" and market_seq(service, run_now(service, run)) == 1


def test_a_run_that_waits_for_the_store_survives_a_restart(service, slow_load):
    gate, _ = slow_load
    gate.set()
    service.ingest("night", ["drivers"])
    without_store(service)
    gate.clear()
    service.restart()
    run = start_run(service, "r")
    # Stopped before the load has ended. (Closing waits for the load, so the runs are closed first.)
    service.app.state.runs.close()
    assert run_now(service, run).status == "queued"
    gate.set()
    service.restart()
    assert service.app.state.runs.wait_idle(10)
    assert market_seq(service, run_now(service, run)) == 1


def test_a_load_that_fails_holds_no_run(service, slow_load):
    gate, fails = slow_load
    gate.set()
    service.ingest("night", ["drivers"])
    without_store(service)
    gate.clear()
    fails.append(OSError("disk"))
    service.restart()
    run = start_run(service, "r")
    gate.set()
    assert service.app.state.runs.wait_idle(10)
    assert run_now(service, run).status == "done" and market_seq(service, run_now(service, run)) is None


def test_a_service_without_an_archive_runs_at_once(tmp_path, slow_load):
    service = Service(tmp_path)
    try:
        assert market_seq(service, done_run(service, "r")) is None
    finally:
        slow_load[0].set()
        service.close()


def test_a_run_let_go_but_not_begun_survives_a_restart(service):
    service.ingest("night", ["drivers"])
    run = done_run(service, "w", after="night")
    body = json.loads((FIXTURES / "run-request.json").read_text())
    request = json.dumps({**body, "key": "w", "afterIngest": "night"})
    # As they are when the service dies at that moment; the second had begun.
    service.cat("UPDATE runs SET status = 'queued', finished_at = NULL, request = ? WHERE key = 'w'", request)
    service.cat(
        "INSERT INTO runs BY NAME SELECT * REPLACE (99 AS n, 'r_x' AS run_id, 'x' AS key, 'running' AS status, "
        "NULL AS request) FROM runs"
    )
    run_file(service.root, run.run_id).unlink()
    cat_file(service.root, run.run_id).unlink()
    service.restart()
    assert service.app.state.runs.wait_idle(10)
    assert service.app.state.runs.get(run.run_id).status == "done"
    assert service.app.state.runs.get("r_x").error == "interrupted"
