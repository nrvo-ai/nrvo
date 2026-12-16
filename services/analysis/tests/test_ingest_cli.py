import subprocess
import sys

import httpx
import pytest
from fake_sources import SECRET, Service

from analysis.ingest.__main__ import main


@pytest.fixture
def s(tmp_path):
    service = Service(tmp_path)
    yield service
    service.close()


@pytest.fixture
def env(tmp_path):
    return {"ANALYSIS_SECRET": SECRET, "ANALYSIS_MASK_KEY": "mask", "ANALYSIS_DATA_DIR": str(tmp_path), "PORT": "8123"}


@pytest.fixture
def cli(s, env, capsys):
    """Run a command against the service; its exit code and what it printed."""
    urls = []

    def forward(request):
        urls.append(str(request.url))
        path = request.url.raw_path.decode()
        res = s.client.request(request.method, path, content=request.content, headers=dict(request.headers))
        return httpx.Response(res.status_code, content=res.content)

    def run(*argv, transport=None, **over):
        transport = transport or httpx.MockTransport(forward)
        code = main(list(argv), env=env | over, transport=transport, sleep=lambda _: s.ingests.wait_idle(10))
        out, err = capsys.readouterr()
        assert SECRET not in out + err
        return code, out, err

    run.urls = urls
    return run


def test_start_wait_and_status(s, cli):
    code, out, _ = cli("start", "--key", "k1", "--sources", "listings,bars", "--symbols", "AAPL,ABR$D", "--wait")
    assert code == 0 and "bars      done     2/2 fetched, 0 failed" in out
    assert s.asked() == ["AAPL", "ABR-PD"]
    assert set(u.rpartition("/ingests")[0] for u in cli.urls) == {"http://127.0.0.1:8123"}
    id = out.split()[0]
    code, out, _ = cli("status", id, "--url", "http://elsewhere:1/")
    assert code == 0 and out.startswith(f"{id}  k1  done") and cli.urls[-1] == f"http://elsewhere:1/ingests/{id}"


def test_start_defaults(s, cli):
    code, out, _ = cli("start")
    assert code == 0 and "  manual_2" in out
    assert s.ingests.wait_idle(10)
    request, backfill = s.cat("SELECT request, backfill FROM ingests")[0]
    assert '"sources":null,"symbols":null,"allSymbols":false' in request and backfill is False
    cli("start", "--key", "all", "--sources", "drivers", "--all")
    assert s.cat("SELECT backfill FROM ingests WHERE key = 'all'") == [(True,)]


def test_wait_tells_a_failure(s, cli):
    s.instead["www.newyorkfed.org"] = httpx.Response(403)
    code, out, _ = cli("start", "--sources", "drivers", "--wait")
    assert code == 1 and "www.newyorkfed.org answered 403" in out


def test_refusals(cli):
    code, _, err = cli("status", "i_nope")
    assert code == 1 and "unknown_ingest" in err
    code, _, err = cli("start", ANALYSIS_SECRET="wrong")
    assert code == 1 and "bad_signature" in err and "wrong" not in err
    code, _, err = cli("start", ANALYSIS_SECRET="")
    assert code == 2 and "ANALYSIS_SECRET is required" in err

    def down(_):
        raise httpx.ConnectError("refused")

    code, _, err = cli("start", transport=httpx.MockTransport(down))
    assert code == 1 and "http://127.0.0.1:8123 did not answer" in err


@pytest.mark.parametrize("argv", [["--symbols", "A", "--all"], ["--sources", "news"], ["--symbols", ","]])
def test_bad_arguments(env, argv):
    with pytest.raises(SystemExit) as e:
        main(["start", *argv], env=env)
    assert e.value.code == 2


def test_stooq_commands_are_registered(capsys):
    with pytest.raises(SystemExit):
        main(["--help"])
    out = capsys.readouterr().out
    assert all(c in out for c in ("start", "status", "rebuild", "stooq-import", "stooq-check"))


def test_rebuild(s, cli):
    s.ingest("k", symbols=["AAPL"])
    facts = "SELECT * EXCLUDE (recorded_at) FROM entity_attrs ORDER BY ALL"
    before = s.cat(facts), s.mkt("SELECT * FROM bars ORDER BY ALL")
    s.close()
    code, out, _ = cli("rebuild")
    assert code == 0 and out.startswith("rebuilt from 3 archived items (3 loaded)")
    s.restart()
    assert (s.cat(facts), s.mkt("SELECT * FROM bars ORDER BY ALL")) == before


def test_rebuild_needs_the_catalog_to_itself(s, cli, tmp_path):
    s.ingest("k", ["drivers"])
    s.close()
    # DuckDB's lock is between processes, so the running service has to be one.
    held = "import duckdb, sys; c = duckdb.connect(sys.argv[1]); print('held', flush=True); sys.stdin.read()"
    with subprocess.Popen(
        [sys.executable, "-c", held, str(tmp_path / "catalog.duckdb")], stdin=subprocess.PIPE, stdout=subprocess.PIPE
    ) as service:
        assert service.stdout.readline() == b"held\n"
        code, _, err = cli("rebuild")
        service.stdin.close()
    assert code == 1 and "Stop the service" in err
    s.restart()
    assert s.mkt("SELECT count(*) FROM driver_values") == [(2,)]


def test_rebuild_of_an_empty_folder_creates_nothing(env, tmp_path, capsys):
    root = tmp_path / "typo"
    assert main(["rebuild"], env=env | {"ANALYSIS_DATA_DIR": str(root)}) == 1
    assert "nothing to rebuild from" in capsys.readouterr().err and not root.exists()
