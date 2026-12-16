import json
import re
from datetime import date, datetime, timedelta
from pathlib import Path

import duckdb
import pytest
from fastapi.testclient import TestClient

from analysis.app import create_app
from analysis.config import Settings
from analysis.contract import AUTHORED_ID, ReadRequest, RunRequest
from analysis.reads import READS, ReadCtx, mask_id, named_read, read_registry_scope
from analysis.seed import seed
from analysis.sign import sign_request
from analysis.store.catalog import AttrFact, Catalog, insert_attrs, visible_attrs_sql
from analysis.store.tables import TableSpec, cat_file, register, registry_scope

FIXTURES = Path(__file__).parent.parent / "contract-fixtures"
SECRET = "test-secret"
# The fixture exposure from META to an entity the catalog does not know.
META_UNKNOWN_X = "exp_desk.team_7k2m9q4x1c0zab.0000000000000c"
IDS = {e["attrs"][0]["value"]: e["id"] for e in json.loads((FIXTURES / "entities.json").read_text()) if e["attrs"]}
META = IDS["FB"]
UNKNOWN = "e_unknownq3m7x2c5vb"
OWNER = "team_7k2m9q4x1c0zab"
OTHER = "team_0000000000000b"
# A snapshot taken before the replay days the masked tests read (2022-01-03 and later).
EARLY = "2022-01-01T00:00:00.000Z"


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


def signed(client, method, path, body: bytes = b"", query: str = ""):
    headers = sign_request(SECRET, method, path, body)
    return client.request(method, path + query, content=body, headers={**headers, "content-type": "application/json"})


def start(app, key="k1", owner=OWNER, at=None):
    body = json.loads((FIXTURES / "run-request.json").read_text())
    if at:
        body["snapshot"]["at"] = at
    run = app.state.runs.start(RunRequest.model_validate({**body, "key": key, "owner": owner}))
    assert app.state.runs.wait_idle(10)
    return app.state.runs.get(run.run_id)


def read(client, **body):
    body.setdefault("owner", OWNER)
    return signed(client, "POST", "/read", json.dumps(body).encode())


def test_read_names_its_run(app, client):
    start(app, "k1")
    latest = start(app, "k2")
    res = read(client, name="run.orphans")
    assert res.status_code == 200
    got = res.json()
    assert (got["runId"], got["baseRunId"], got["snapshotSeq"]) == (latest.run_id, None, 7)
    assert got["snapshotAt"] == "2026-12-15T22:00:00.000Z"
    assert got["truncated"] is False
    assert got["rows"] == [{"source": "exposure", "id": META_UNKNOWN_X, "entityId": UNKNOWN}]


def test_read_a_named_run_only_when_done(app, client):
    first = start(app, "k1")
    start(app, "k2")
    assert read(client, name="run.orphans", runId=first.run_id).json()["runId"] == first.run_id
    bad = read(client, name="run.orphans", runId="r_nope")
    assert bad.status_code == 422 and (bad.json()["code"], bad.json()["permanent"]) == ("unknown_run", True)


def test_no_done_run_is_not_permanent(client):
    res = read(client, name="run.orphans")
    assert res.status_code == 422
    assert (res.json()["code"], res.json()["permanent"]) == ("no_run", False)


def test_pruned_files_answer_unknown_run(app, client):
    run = start(app)
    for f in (Path(app.state.settings.data_dir) / "runs").glob(f"{run.run_id}*"):
        f.unlink()
    assert read(client, name="run.orphans", runId=run.run_id).json()["code"] == "unknown_run"


def test_entity_attrs_as_of(app, client):
    start(app)
    rows = read(client, name="entity.attrs", params={"ids": [META]}, asOf="2022-01-03").json()["rows"]
    got = {r["attr"]: r["value"] for r in rows}
    assert got["ticker"] == "FB" and got["name"] == "Meta Platforms"
    assert all(r["entityId"] == META for r in rows)
    now = read(client, name="entity.attrs", params={"ids": [META]}, asOf="2023-01-03").json()["rows"]
    assert {r["attr"]: r["value"] for r in now}["ticker"] == "META"


def test_entity_attrs_reads_the_frozen_catalog(app, client):
    run = start(app)
    app.state.catalog.add_entity("asset", [{"attr": "ticker", "value": "NEW", "valid_from": "2020-01-01"}])
    later = app.state.catalog.add_entity("asset", [{"attr": "ticker", "value": "LATE", "valid_from": "2020-01-01"}])
    res = read(client, name="entity.attrs", params={"ids": [later]}, runId=run.run_id, asOf="2024-01-01")
    assert res.json()["rows"] == []


def test_attrs_params_are_validated(app, client):
    start(app)
    res = read(client, name="entity.attrs", params={"ids": ["Not An Id"]})
    assert res.status_code == 422 and res.json()["code"] == "invalid_request"
    assert read(client, name="entity.attrs", params={}).json()["code"] == "invalid_request"


def test_mask_hides_ids_and_names(app, client):
    start(app, at=EARLY)
    ids = list(IDS.values())
    w1 = read(client, name="entity.attrs", params={"ids": ids}, asOf="2022-01-03", mask="w1").json()["rows"]
    w1_again = read(client, name="entity.attrs", params={"ids": ids}, asOf="2022-01-03", mask="w1").json()["rows"]
    w2 = read(client, name="entity.attrs", params={"ids": ids}, asOf="2022-01-03", mask="w2").json()["rows"]
    text = json.dumps(w1)
    assert all(real not in text for real in ids)
    late = read(client, name="entity.attrs", params={"ids": ids}, asOf="2023-06-01").json()["rows"]
    assert {r["attr"] for r in late} >= {"ticker", "name", "listed", "delisted", "delist_reason"}
    late_masked = read(client, name="entity.attrs", params={"ids": ids}, asOf="2023-06-01", mask="w1").json()["rows"]
    assert {r["attr"] for r in late_masked} <= {"sic"}
    text += json.dumps(late_masked)
    assert {r["attr"] for r in w1} <= {"sic"}
    for text_in_fixtures in (
        "FB",
        "META",
        "BBBY",
        "Meta Platforms",
        "Facebook",
        "Bed Bath",
        "performance",
        "2023-05-03",
    ):
        assert text_in_fixtures not in text
    assert w1 == w1_again == w2 == []  # no `sic` in the fixtures: nothing but the allowlist survives
    orphans = read(client, name="run.orphans", mask="w1", asOf="2022-01-03").json()["rows"]
    assert orphans[0]["entityId"] == mask_id("mask-key", "w1", UNKNOWN)
    assert orphans[0]["id"] == mask_id("mask-key", "w1", META_UNKNOWN_X)
    again = read(client, name="run.orphans", mask="w1", asOf="2022-01-03").json()["rows"]
    other = read(client, name="run.orphans", mask="w2", asOf="2022-01-03").json()["rows"]
    assert again == orphans and other != orphans
    assert UNKNOWN not in json.dumps(orphans) and META_UNKNOWN_X not in json.dumps(orphans)


def test_mask_id_shape():
    got = mask_id("k", "w1", "e_a")
    assert got.startswith("x_") and len(got) == 14 and int(got[2:], 16) >= 0
    assert got != mask_id("k", "w2", "e_a") and got != mask_id("k2", "w1", "e_a")


def test_caps_truncate(app, client):
    start(app)
    with read_registry_scope():

        @named_read("test.many", (), ())
        def many(ctx, params):
            return [{"i": i} for i in range(300)]

        @named_read("test.fat", (), ())
        def fat(ctx, params):
            return [{"i": i, "pad": "x" * 5000} for i in range(100)]

        @named_read("test.few", (), ())
        def few(ctx, params):
            return [{"i": i} for i in range(5)]

        default = read(client, name="test.many").json()
        assert len(default["rows"]) == 200 and default["truncated"] is True
        assert len(read(client, name="test.many", limit=2000).json()["rows"]) == 300
        three = read(client, name="test.many", limit=3).json()
        assert [r["i"] for r in three["rows"]] == [0, 1, 2] and three["truncated"] is True

        fat_res = read(client, name="test.fat", limit=2000)
        got = fat_res.json()
        assert got["truncated"] is True and 0 < len(got["rows"]) < 100
        assert len(json.dumps(got["rows"], separators=(",", ":"))) <= 256 * 1024
        assert [r["i"] for r in got["rows"]] == list(range(len(got["rows"])))

        assert read(client, name="test.few").json()["truncated"] is False
        assert read(client, name="test.many", limit=2001).status_code == 422
        assert read(client, name="test.many", limit=2001).json()["code"] == "invalid_request"
        assert read(client, name="test.many", limit=0).status_code == 422


def test_rows_are_json_safe(app, client):
    start(app)
    with read_registry_scope():

        @named_read("test.dates", (), ())
        def dates(ctx, params):
            return [{"d": date(2024, 1, 2), "nan": float("nan"), "inf": float("inf"), "ninf": float("-inf")}]

        res = read(client, name="test.dates")
        assert res.status_code == 200, res.text
        assert res.json()["rows"] == [{"d": "2024-01-02", "nan": None, "inf": None, "ninf": None}]


def test_mask_leak_guard_fails_closed(app, client):
    start(app, at=EARLY)
    with read_registry_scope():

        @named_read("test.leak", (), ())
        def leak(ctx, params):
            return [{"hidden": META}]

        assert read(client, name="test.leak").json()["rows"] == [{"hidden": META}]
        res = read(client, name="test.leak", mask="w1", asOf="2022-01-03")
        assert res.status_code == 500
        assert (res.json()["code"], res.json()["permanent"]) == ("mask_leak", True)
        assert META not in res.text


def test_missing_files_are_unknown_run_other_io_errors_are_transient(app, client):
    run = start(app)
    runs_dir = Path(app.state.settings.data_dir) / "runs"
    (runs_dir / f"{run.run_id}.cat.duckdb").unlink()
    assert read(client, name="run.orphans").json()["code"] == "unknown_run"
    other = start(app, "k2")
    cat = runs_dir / f"{other.run_id}.cat.duckdb"
    cat.chmod(0o644)
    cat.write_bytes(b"not a duckdb file" * 100)
    res = read(client, name="run.orphans")
    assert res.status_code == 503
    assert (res.json()["code"], res.json()["permanent"]) == ("read_failed", False)


def test_as_of_before_any_data_is_empty(app, client):
    start(app)
    res = read(client, name="entity.attrs", params={"ids": [META]}, asOf="1900-01-01")
    assert res.status_code == 200 and res.json()["rows"] == []


def test_unknown_read_422(app, client):
    start(app)
    res = read(client, name="nope")
    assert res.status_code == 422
    assert (res.json()["code"], res.json()["permanent"]) == ("unknown_read", True)


def test_read_registry_scope_restores():
    before = dict(READS)
    with read_registry_scope():
        named_read("test.scoped", (), ())(lambda ctx, params: [])
        assert "test.scoped" in READS
    assert READS == before
    with read_registry_scope():
        with pytest.raises(ValueError):
            named_read("run.orphans", (), ())(lambda ctx, params: [])
        with pytest.raises(ValueError):
            named_read("test.bad", ("no_such_table",), ())(lambda ctx, params: [])


def test_scan_applies_as_of_to_registered_tables():
    spec = TableSpec("fake_causal", "causal", {"entity_id": "VARCHAR"}, ("entity_id",))
    with registry_scope():
        register(spec)
        con = duckdb.connect(":memory:")
        con.execute("ATTACH ':memory:' AS run")
        con.execute("CREATE TABLE run.fake_causal (entity_id VARCHAR, run_id VARCHAR, data_through DATE)")
        con.execute("INSERT INTO run.fake_causal VALUES ('a', 'r', '2024-01-02'), ('b', 'r', '2024-01-09')")
        ctx = ReadCtx(con=con, as_of=date(2024, 1, 5), run=None, mask=None)
        source, clause, params = ctx.scan("fake_causal")
        rows = con.execute(f"SELECT entity_id FROM {source} WHERE {clause}", params).fetchall()
        con.close()
    assert rows == [("a",)]


def test_entities_search(app, client):
    res = signed(client, "GET", "/entities", query="?q=meta&asOf=2023-01-03")
    assert res.status_code == 200
    meta = {"id": META, "kind": "company", "ticker": "META", "name": "Meta Platforms"}
    assert res.json()[0] == {**meta, "score": 3, "backfilled": True}
    old = signed(client, "GET", "/entities", query="?q=fb&asOf=2022-01-03").json()
    assert [h["id"] for h in old] == [META]
    assert len(signed(client, "GET", "/entities", query="?q=a&limit=2").json()) <= 2


@pytest.mark.parametrize("query", ["", "?q=", "?q=a&limit=51", "?q=a&limit=0", "?q=a&asOf=2022-13-01"])
def test_entities_rejects_bad_query(client, query):
    res = signed(client, "GET", "/entities", query=query)
    assert res.status_code == 422 and res.json()["code"] == "invalid_request"


def test_entities_needs_signature(client):
    assert client.get("/entities?q=meta").status_code == 401


def test_read_request_fixture():
    req = ReadRequest.model_validate_json((FIXTURES / "read-request.json").read_text())
    assert req.name == "entity.attrs" and req.limit == 200 and META in req.params["ids"]


def test_entities_by_ids(app, client):
    zim = IDS["ZIM"]
    old = app.state.catalog.add_entity("asset", [])
    app.state.catalog.add_alias(old, zim, date(2022, 1, 3), datetime(2023, 1, 3, 12))
    res = signed(client, "GET", "/entities", query=f"?ids={META},{UNKNOWN},{old}&asOf=2023-01-03")
    assert res.status_code == 200
    assert res.json() == [
        {"id": META, "kind": "company", "ticker": "META", "name": "Meta Platforms"} | {"score": 0, "backfilled": True},
        # The fixture says when ZIM's facts were public.
        {"id": zim, "kind": "asset", "ticker": "ZIM", "name": "ZIM Integrated Shipping Services"}
        | {"score": 0, "backfilled": False},
    ]
    assert signed(client, "GET", "/entities", query=f"?ids={UNKNOWN}").json() == []
    # The day before, nobody knew that the two are one.
    (hit,) = signed(client, "GET", "/entities", query=f"?ids={old}&asOf=2023-01-02").json()
    assert (hit["id"], hit["ticker"]) == (old, None)


@pytest.mark.parametrize(
    "query",
    ["?q=meta&ids=e_x", "?ids=", "?ids=a,,b", "?ids=E_UPPER", "?ids=" + ",".join(f"e_{i}" for i in range(51))],
)
def test_entities_by_ids_rejects_bad_query(client, query):
    res = signed(client, "GET", "/entities", query=query)
    assert res.status_code == 422 and res.json()["code"] == "invalid_request"


def test_mask_guard_ignores_authored_ids():
    from analysis.reads import _REAL_ID

    snap = json.loads((FIXTURES / "snapshot.json").read_text())
    authored = [x["id"] for x in snap["exposures"]] + [m["id"] for m in snap["memberships"]]
    authored.append("note_desk.team_eeeeeeeeeeeeee.eeeeeeeeeeeeee")
    assert all(re.fullmatch(AUTHORED_ID, a) for a in authored)
    assert not any(_REAL_ID.search(json.dumps(a)) for a in authored)


def test_reads_see_only_the_owners_runs(app, client):
    mine = start(app, "k_a")
    theirs = start(app, "k_b", owner=OTHER)  # finished last
    assert read(client, name="run.orphans").json()["runId"] == mine.run_id
    assert read(client, name="run.orphans", owner=OTHER).json()["runId"] == theirs.run_id
    stolen = read(client, name="run.orphans", runId=theirs.run_id)
    assert stolen.status_code == 422
    # Exactly the answer of an id never issued: nothing says the run exists.
    never = read(client, name="run.orphans", runId="r_nope")
    assert stolen.json() == never.json()
    assert read(client, name="run.orphans", owner="team_0000000000000c").json()["code"] == "no_run"


def test_read_needs_an_owner(app, client):
    start(app)
    res = signed(client, "POST", "/read", json.dumps({"name": "run.orphans"}).encode())
    assert res.status_code == 422 and res.json()["code"] == "invalid_request"


@pytest.mark.parametrize("as_of", [None, "2026-12-14"])
def test_masked_read_refuses_hindsight(app, client, as_of):
    start(app)  # the snapshot was taken 2026-12-15
    body = {"name": "run.orphans", "mask": "w1"} | ({"asOf": as_of} if as_of else {})
    res = read(client, **body)
    assert res.status_code == 422
    assert (res.json()["code"], res.json()["permanent"]) == ("hindsight", True)
    # The snapshot's own day, or later, is allowed; unmasked reads are not refused.
    assert read(client, name="run.orphans", mask="w1", asOf="2026-12-15").status_code == 200
    assert read(client, name="run.orphans", asOf="2026-12-14").status_code == 200


# -- known time ----------------------------------------------------------------------------------

LATE = "e_lateaaaaaaaaaaaa"
GONE = "e_goneaaaaaaaaaaaa"


def fact(entity, attr, value, valid_from, known=None, basis="published", valid_to=None):
    """A fact valid from a day; ``known`` is a UTC time, None for a backfilled one."""
    return AttrFact(
        entity,
        attr,
        value,
        date.fromisoformat(valid_from),
        date.fromisoformat(valid_to) if valid_to else None,
        datetime.fromisoformat(known) if known else None,
        basis if known else "backfilled",
    )


FACTS = [
    fact(LATE, "listed", "2022-01-03", "2022-01-03", "2022-01-03T21:00:00"),
    # Announced before it begins, changed after the fact, and the old name filled in with no date.
    fact(LATE, "ticker", "OLD", "2022-01-03", "2022-01-03T21:00:00"),
    fact(LATE, "ticker", "NEW", "2022-01-12", "2022-01-07T13:00:00"),
    fact(LATE, "name", "Before Inc", "2022-01-01"),
    fact(LATE, "name", "After Inc", "2022-01-10", "2022-01-14T23:59:59.999", "observed"),
    # A classification corrected twice for the same day, over a backfilled one.
    fact(LATE, "sic", "1000", "2021-06-01"),
    fact(LATE, "sic", "2000", "2022-01-05", "2022-01-06T00:00:00"),
    fact(LATE, "sic", "3000", "2022-01-05", "2022-01-09T08:00:00", "observed"),
    fact(LATE, "sic", "4000", "2022-01-05"),
    fact(LATE, "exchange", "N", "2022-01-04", "2022-01-04T21:00:00", valid_to="2022-01-11"),
    # A delisting learned late, then taken back.
    fact(GONE, "listed", "2022-01-01", "2022-01-01"),
    fact(GONE, "ticker", "GONE", "2022-01-01"),
    fact(GONE, "ticker", None, "2022-01-06", "2022-01-08T21:00:00", "observed"),
    fact(GONE, "delisted", "2022-01-06", "2022-01-06", "2022-01-08T21:00:00", "observed"),
    fact(GONE, "delisted", None, "2022-01-06", "2022-01-13T21:00:00", "observed"),
    fact(GONE, "ticker", "GONE", "2022-01-13", "2022-01-13T21:00:00", "observed"),
]
GRID = [date(2021, 12, 30) + timedelta(days=i) for i in range(20)]
NOW = datetime(2026, 12, 15)


def add_facts(catalog, facts):
    for e in {f.entity_id for f in facts}:
        catalog.cursor().execute("INSERT INTO entities VALUES (?, 'asset', ?) ON CONFLICT DO NOTHING", [e, NOW])
    insert_attrs(catalog.cursor(), facts, NOW)


def answers(catalog, day, masked=False):
    rows = catalog.cursor().execute(f"SELECT * FROM ({visible_attrs_sql(day, masked)}) ORDER BY ALL").fetchall()
    if masked:
        return rows
    hits = [catalog.search(q, day) for q in ("old", "new", "gone", "inc")]
    return rows, hits, catalog.lookup([LATE, GONE], day), catalog.listed_as_of(day)


def test_no_as_of_day_sees_a_fact_known_later(app, client, tmp_path):
    """Each day's answer is that of a catalog which was only ever told what was known by then."""
    add_facts(app.state.catalog, FACTS)
    start(app, at="2021-12-30T00:00:00.000Z")
    told = Catalog(tmp_path / "told" / "c.duckdb")  # backfilled facts, then each fact on the day it was known
    scored = Catalog(tmp_path / "scored" / "c.duckdb")  # the same without the backfilled ones
    full = Catalog(tmp_path / "full" / "c.duckdb")
    add_facts(full, FACTS)
    add_facts(told, [f for f in FACTS if f.known_at is None])
    cur = scored.cursor()
    cur.execute("INSERT INTO entities VALUES (?, 'asset', ?), (?, 'asset', ?)", [LATE, NOW, GONE, NOW])
    seen = set()
    for day in GRID:
        news = [f for f in FACTS if f.known_at and f.known_at.date() == day]
        if news:
            add_facts(told, news)
            add_facts(scored, news)
        assert answers(full, day) == answers(told, day), day
        assert answers(full, day, masked=True) == answers(scored, day, masked=True), day

        # And over HTTP, from the run's frozen catalog.
        for mask in (None, "w1"):
            body = {"name": "entity.attrs", "params": {"ids": [LATE, GONE]}, "asOf": day.isoformat(), "mask": mask}
            rows = read(client, **body).json()["rows"]
            expected = [
                (a, v, known.isoformat(timespec="milliseconds") + "Z" if known and mask is None else None, basis)
                for _, a, v, known, basis in answers(told if mask is None else scored, day, masked=mask is not None)[
                    0 if mask is None else slice(None)
                ]
                if mask is None or a == "sic"
            ]
            assert sorted((r["attr"], r["value"], r["knownAt"], r["knownBasis"]) for r in rows) == sorted(
                expected, key=lambda r: r[:2]
            ), (day, mask)
            for r in rows:
                # A masked row never says when: the exact time of a publication can identify the entity.
                assert (r["knownAt"] is None) == (mask is not None or r["knownBasis"] == "backfilled")
                assert r["knownAt"] is None or r["knownAt"][:10] <= day.isoformat()
                assert mask is None or r["knownBasis"] != "backfilled"
                seen.add((mask, r["attr"], r["value"], r["knownBasis"]))
    # The grid did cross the interesting days.
    assert {(None, "sic", v) for v in ("1000", "2000", "3000")} <= {s[:3] for s in seen}
    assert {s[2] for s in seen if s[0] == "w1"} == {"2000", "3000"}
    for c in (told, scored, full):
        c.close()


def test_known_time_day_by_day(app):
    catalog = app.state.catalog
    add_facts(catalog, FACTS)
    on = lambda e, d: catalog.attrs_as_of(e, date(2022, 1, d))  # noqa: E731
    assert on(LATE, 2) == {"name": "Before Inc", "sic": "1000"}
    assert [on(LATE, d)["ticker"] for d in (3, 11, 12)] == ["OLD", "OLD", "NEW"]
    # Valid from the 10th, seen at the last moment of the 14th: the day's end counts.
    assert [on(LATE, d)["name"] for d in (10, 13, 14)] == ["Before Inc", "Before Inc", "After Inc"]
    assert "exchange" in on(LATE, 10) and "exchange" not in on(LATE, 11)
    # A dated fact wins over a backfilled one of the same day; the later correction wins over both.
    assert [on(LATE, d)["sic"] for d in (5, 6, 8, 9)] == ["4000", "2000", "2000", "3000"]
    # The delisting counts from the day it was known until the day it was taken back.
    listed = [d for d in range(1, 16) if GONE in catalog.listed_as_of(date(2022, 1, d))]
    assert listed == [1, 2, 3, 4, 5, 6, 7, 13, 14, 15]
    assert [d for d in range(1, 16) if "ticker" not in on(GONE, d)] == [8, 9, 10, 11, 12]


def test_entity_hits_label_backfilled_names(app, client):
    add_facts(app.state.catalog, FACTS)
    hit = lambda e, day: signed(client, "GET", "/entities", query=f"?ids={e}&asOf={day}").json()[0]  # noqa: E731
    assert hit(LATE, "2022-01-13")["backfilled"] is True  # the name is
    late = hit(LATE, "2022-01-14")
    assert (late["ticker"], late["name"], late["backfilled"]) == ("NEW", "After Inc", False)
    # Nothing shown, nothing backfilled shown.
    assert hit(GONE, "2022-01-08") == {
        "id": GONE, "kind": "asset", "ticker": None, "name": None, "score": 0, "backfilled": False,
    }  # fmt: skip
    found = signed(client, "GET", "/entities", query="?q=new&asOf=2022-01-14").json()
    assert [(h["id"], h["backfilled"]) for h in found] == [(LATE, False)]


def foundation_freeze(app, run_id, rows):
    """Put a catalog frozen by the foundation's code in place of the run's."""
    path = cat_file(app.state.settings.data_dir, run_id)
    path.unlink()
    con = duckdb.connect(str(path))
    con.execute(
        "CREATE TABLE entities (id VARCHAR, kind VARCHAR, created_at TIMESTAMP);"
        "CREATE TABLE entity_attrs (entity_id VARCHAR, attr VARCHAR, value VARCHAR, valid_from DATE, valid_to DATE, "
        "known_at TIMESTAMP);"
        'CREATE TABLE aliases (old_id VARCHAR, new_id VARCHAR, "at" TIMESTAMP)'
    )
    con.execute("INSERT INTO entities VALUES (?, 'asset', ?)", [LATE, NOW])
    con.executemany("INSERT INTO entity_attrs VALUES (?, ?, ?, ?, NULL, ?)", rows)
    con.close()
    path.chmod(0o444)


def test_a_foundation_run_reads_with_the_same_classification(app, client):
    run = start(app, at=EARLY)
    known = datetime(2022, 1, 5, 9)
    foundation_freeze(
        app,
        run.run_id,
        [
            [LATE, "ticker", "OLD", date(2020, 1, 1), known],  # filled in later: backfilled
            [LATE, "name", "Late Inc", date(2020, 1, 1), known],
            [LATE, "sic", "1000", date(2020, 1, 1), known],
            [LATE, "sic", "2000", date(2022, 1, 5), known],  # written the day it began: observed
        ],
    )

    def attrs(day, **more):
        res = read(client, name="entity.attrs", params={"ids": [LATE]}, asOf=day, **more)
        assert res.status_code == 200, res.text
        return [(r["attr"], r["value"], r["knownAt"], r["knownBasis"]) for r in res.json()["rows"]]

    names = [("name", "Late Inc", None, "backfilled"), ("ticker", "OLD", None, "backfilled")]
    observed = ("sic", "2000", "2022-01-05T09:00:00.000Z", "observed")
    assert attrs("2022-01-04") == [names[0], ("sic", "1000", None, "backfilled"), names[1]]
    assert attrs("2022-01-05") == [names[0], observed, names[1]]
    assert attrs("2022-01-04", mask="w1") == []
    assert attrs("2022-01-05", mask="w1") == [("sic", "2000", None, "observed")]

    # Ad-hoc SQL sees the same columns.
    sql = "SELECT a.value, a.known_basis FROM cat.entity_attrs a JOIN cat.entities e ON e.id = a.entity_id ORDER BY ALL"
    res = signed(client, "POST", "/query", json.dumps({"sql": sql, "owner": OWNER}).encode())
    assert res.status_code == 200, res.text
    assert res.json()["rows"] == [
        ["1000", "backfilled"],
        ["2000", "observed"],
        ["Late Inc", "backfilled"],
        ["OLD", "backfilled"],
    ]


def test_seeds_are_backfilled_unless_they_say_when(app, tmp_path):
    file = tmp_path / "seeds.json"
    attrs = [
        {"attr": "ticker", "value": "SEED", "valid_from": "2020-01-01"},
        {"attr": "name", "value": "Seed Inc", "valid_from": "2020-01-01", "known_at": "2020-01-03T01:30:00+02:00"},
        {"attr": "sic", "value": "1234", "valid_from": "2020-01-01", "known_at": "2020-01-04"},
    ]
    file.write_text(json.dumps([{"kind": "asset", "attrs": attrs}]))
    (eid,) = seed(app.state.catalog, file)
    rows = app.state.catalog.cursor().execute(
        "SELECT attr, known_at, known_basis, recorded_at IS NOT NULL FROM entity_attrs "
        "WHERE entity_id = ? ORDER BY ALL",
        [eid],
    )
    assert rows.fetchall() == [
        ("name", datetime(2020, 1, 2, 23, 30), "published", True),
        ("sic", datetime(2020, 1, 4), "published", True),
        ("ticker", None, "backfilled", True),
    ]
    assert app.state.catalog.attrs_as_of(eid, date(2020, 1, 2)) == {"ticker": "SEED", "name": "Seed Inc"}
