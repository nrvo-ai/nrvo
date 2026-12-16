"""``python -m analysis.ingest joins``: an operator lists, confirms, rejects and undoes."""

import subprocess
import sys
from datetime import UTC, date, datetime

import pytest
from market_items import World, chart
from sec_items import put_tickers
from test_companies import DAYS, FB, META, listings, rename

from analysis.ingest import sec
from analysis.ingest.__main__ import main
from analysis.store.catalog import Catalog
from analysis.store.decisions import NotDecided, confirm, reject, undo


@pytest.fixture(autouse=True)
def short_lists(monkeypatch):
    monkeypatch.setattr(sec, "MIN_TICKERS", 1)


@pytest.fixture
def world(tmp_path):
    w = World(tmp_path)
    w.old, w.new = rename(w)
    yield w
    w.catalog.close()


def test_the_commands(world, capsys):
    env = {"ANALYSIS_SECRET": "s", "ANALYSIS_MASK_KEY": "m", "ANALYSIS_DATA_DIR": str(world.root)}
    world.catalog.close()

    def joins(*argv, ok=True):
        assert main(["joins", *argv], env=env) == (0 if ok else 1)
        out = capsys.readouterr()
        return out.out if ok else out.err

    pair = world.old, world.new
    listed = joins("list")
    for told in ("proposed", *pair, "FBK", FB, "META", META, "left on 2026-03-04", "100 on 2026-03-03", "103 on"):
        assert told in listed
    assert f"from {DAYS[2]} on" in joins("confirm", *pair, "--note", "press release")
    assert "0 shown" in joins("list") and "press release" in joins("list", "--all")
    assert "joined to" in joins("confirm", *pair, ok=False)
    assert "undo that" in joins("reject", *pair, ok=False)
    joins("undo", *pair)
    assert "undone" in joins("list", "--all")
    assert "is not joined" in joins("undo", *pair, ok=False)
    joins("reject", *pair)
    joins("confirm", *pair)
    catalog = Catalog(world.root / "catalog.duckdb")
    rows = catalog.cursor().execute("SELECT n, decision FROM aliases ORDER BY n").fetchall()
    assert rows == [(1, "joined"), (2, "undone"), (3, "rejected"), (4, "joined")]
    assert catalog.resolve(world.old) == world.new
    catalog.close()


def test_the_commands_need_the_service_stopped(world):
    code = "import sys; from analysis.ingest.__main__ import main; sys.exit(main(['joins', 'list']))"
    env = {"ANALYSIS_SECRET": "s", "ANALYSIS_MASK_KEY": "m", "ANALYSIS_DATA_DIR": str(world.root)}
    done = subprocess.run([sys.executable, "-c", code], env=env, capture_output=True, text=True, timeout=60)
    assert done.returncode == 1 and "Stop the service" in done.stderr


def test_what_cannot_be_confirmed(world):
    cat, (old, new) = world.catalog, (world.old, world.new)
    other = world.ids()["AAPL"]
    for pair, more, why in (
        ((old, other), {}, "nobody proposed it"),
        ((new, old), {"anyway": True, "since": date(2026, 3, 4)}, "is listed itself"),
        ((old, old), {"anyway": True}, "cannot continue itself"),
        ((old, "e_nobody"), {"anyway": True}, "not an asset"),
        ((old, new), {"since": date(2026, 3, 2)}, "was listed again on 2026-03-02"),
    ):
        with pytest.raises(NotDecided, match=why):
            confirm(cat, *pair, **more)
    with pytest.raises(NotDecided, match="nobody proposed"):
        reject(cat, old, other)
    with pytest.raises(NotDecided, match="is not joined"):
        undo(cat, old, new)
    assert world.cat("SELECT * FROM aliases") == []
    # A doubt is overruled only on purpose.
    confirm(cat, old, other, since=date(2026, 3, 4), anyway=True)
    with pytest.raises(NotDecided, match="in a circle"):
        confirm(cat, other, old, anyway=True)


def test_a_later_list_of_the_sec_changes_no_decision(world):
    """Nor does a rebuild lose what it found before the decision."""
    confirm(world.catalog, world.old, world.new)
    found = world.cat("SELECT * FROM join_proposals")
    listings(world, ("2026-03-12", [("META", META)]))
    put_tickers(world, "2026-03-12", (42, "Meta Platforms, Inc.", "META"))
    world.load()
    assert world.cat("SELECT * FROM join_proposals") == found and found
    aliases, dump = world.cat("SELECT * FROM aliases"), world.dump()
    world.loader.rebuild()
    assert (world.cat("SELECT * FROM aliases"), world.dump()) == (aliases, dump)


def test_a_doubt_stays_when_the_operator_joined_the_pair(tmp_path):
    """An alias made after the verdict ``unsure`` must not make a rebuild drop the verdict."""
    w = World(tmp_path)
    w.old, w.new = rename(w, prices=(100.0, 300.0))
    ((verdict,),) = w.cat("SELECT verdict FROM join_proposals")
    assert verdict == "unsure"
    with pytest.raises(NotDecided, match="from 100 to 300"):
        confirm(w.catalog, w.old, w.new)
    confirm(w.catalog, w.old, w.new, anyway=True)
    before = w.dump()
    w.loader.rebuild()
    assert w.dump() == before and w.catalog.resolve(w.old) == w.new
    w.catalog.close()


def test_the_closes_are_those_that_were_archived(world):
    """A correction of a price later on leaves the evidence, and with it a rebuild, as it was."""
    world.put_bars("2026-03-12", ("META", world.new, chart("META", [(DAYS[2], 103.5, 900), (DAYS[3], 104.0, 900)])))
    world.load()
    put_tickers(world, "2026-03-13", (42, "Meta Platforms, Inc.", "META"))
    world.load()
    assert world.cat("SELECT new_close FROM join_proposals") == [(103.0,)]


def test_one_day_and_one_order_for_all(world):
    cat, pair = world.catalog, (world.old, world.new)
    at = datetime(2026, 3, 12, 15, tzinfo=UTC)
    with pytest.raises(NotDecided, match="still to come"):
        confirm(cat, *pair, since=date(2026, 3, 13), now=at)
    # Joined and undone on one day: no read ever saw it.
    confirm(cat, *pair, now=at)
    assert cat.live_ids(date(2026, 3, 12)) == {world.old: world.new} and cat.live_ids(date(2026, 3, 11)) == {}
    undo(cat, *pair, now=at)
    assert cat.live_ids(date(2026, 3, 12)) == {}


def test_a_join_that_is_set_aside_can_still_close_a_circle(world):
    confirm(world.catalog, world.old, world.new)
    for day in ("2026-03-12", "2026-03-13", "2026-03-16", "2026-03-17", "2026-03-18"):
        listings(world, (day, [("FBK", FB)]))
    assert world.catalog.live_ids(date.max) == {}
    with pytest.raises(NotDecided, match="in a circle"):
        confirm(world.catalog, world.new, world.old, since=date(2026, 3, 12), anyway=True)
    undo(world.catalog, world.old, world.new)
    confirm(world.catalog, world.new, world.old, since=date(2026, 3, 12), anyway=True)
    assert world.catalog.resolve(world.new) == world.old
