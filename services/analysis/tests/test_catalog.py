import json
from datetime import date
from pathlib import Path

import pytest

from analysis.seed import seed
from analysis.store.catalog import Catalog

FIXTURE = Path(__file__).parent.parent / "contract-fixtures" / "entities.json"


@pytest.fixture
def cat(tmp_path):
    c = Catalog(tmp_path / "catalog.duckdb")
    seed(c, FIXTURE)
    return c


def by_ticker(cat, ticker, as_of=None):
    return cat.search(ticker, as_of, 5)[0]


def test_ticker_change_as_of(cat):
    meta = by_ticker(cat, "META", date(2022, 7, 1)).id
    assert cat.attrs_as_of(meta, date(2022, 1, 3))["ticker"] == "FB"
    assert cat.attrs_as_of(meta, date(2022, 6, 9))["ticker"] == "META"
    assert cat.attrs_as_of(meta, date(2022, 6, 8))["ticker"] == "META"
    assert cat.attrs_as_of(meta, None)["ticker"] == "META"


def test_search_ticker_first(cat):
    hits = cat.search("WMT", None, 10)
    assert hits[0].ticker == "WMT" and hits[0].score == 3
    assert cat.search("wmt", None, 10)[0].ticker == "WMT"


def test_search_name_prefix_then_contains_and_as_of(cat):
    hits = cat.search("bed", None, 10)
    assert [(h.ticker, h.score) for h in hits] == [("BBBY", 2)]
    assert cat.search("platforms", None, 10)[0].score == 1
    assert cat.search("FB", date(2022, 1, 3), 10)[0].ticker == "FB"
    assert cat.search("FB", date(2022, 7, 1), 10) == []
    assert cat.search("freight", None, 10)[0].ticker is None
    assert len(cat.search("a", None, 2)) <= 2


def test_resolve_follows_alias(cat):
    old, new = cat.add_entity("asset", []), cat.add_entity("asset", [])
    cat.add_alias(old, new)
    assert cat.resolve(old) == new
    assert cat.resolve(new) == new
    assert cat.resolve("e_unknown") is None


def test_ids_never_reused(cat):
    old, new = cat.add_entity("asset", []), cat.add_entity("asset", [])
    cat.add_alias(old, new)
    existing = {r[0] for r in cat.cursor().execute("SELECT id FROM entities").fetchall()}
    assert old in existing
    ids = [cat.new_entity_id("asset") for _ in range(1000)]
    assert len(set(ids)) == 1000
    assert not set(ids) & existing
    assert all(i.startswith("e_") and len(i) == 18 for i in ids)


def test_listed_as_of_keeps_later_delistings(cat):
    bbby = by_ticker(cat, "BBBY").id
    assert bbby in cat.listed_as_of(date(2022, 6, 1))
    assert bbby not in cat.listed_as_of(date(2023, 6, 1))
    assert bbby not in cat.listed_as_of(date(2023, 5, 3))
    assert bbby in cat.listed_as_of(date(2023, 5, 2))
    freight = cat.search("freight", None, 1)[0].id
    assert freight not in cat.listed_as_of(date(2022, 6, 1))


def test_cursor_reads_alongside_writes(cat):
    cur = cat.cursor()
    before = cur.execute("SELECT count(*) FROM entities").fetchone()[0]
    cat.add_entity("sector", [])
    assert cat.cursor().execute("SELECT count(*) FROM entities").fetchone()[0] == before + 1


def test_schema_idempotent_and_persistent(tmp_path):
    p = tmp_path / "c.duckdb"
    c = Catalog(p)
    e = c.add_entity("asset", [{"attr": "ticker", "value": "ZZ", "valid_from": "2020-01-01"}])
    c.close()
    c2 = Catalog(p)
    assert c2.attrs_as_of(e, date(2021, 1, 1)) == {"ticker": "ZZ"}


def test_fixture_shape():
    data = json.loads(FIXTURE.read_text())
    assert {"asset", "company", "driver"} <= {d["kind"] for d in data}


def test_add_entity_rejects_unknown_kind(cat):
    before = cat.cursor().execute("SELECT count(*) FROM entities").fetchone()[0]
    with pytest.raises(ValueError):
        cat.add_entity("bogus", [])
    with pytest.raises(ValueError):
        cat.add_entity("asset", [{"attr": "bogus", "value": "x", "valid_from": "2020-01-01"}])
    assert cat.cursor().execute("SELECT count(*) FROM entities").fetchone()[0] == before
    assert cat.add_entity("asset", [])  # the connection is still usable


def test_add_entity_retries_on_id_collision(cat, monkeypatch):
    from analysis.store import catalog as mod

    existing = cat.add_entity("asset", [])
    draws = iter([existing, "e_" + "a" * 16])
    monkeypatch.setattr(mod, "_draw_id", lambda: next(draws))
    # the first draw collides with an existing id at the INSERT
    new = cat.add_entity("asset", [{"attr": "ticker", "value": "QQ", "valid_from": "2020-01-01"}])
    assert new == "e_" + "a" * 16
    assert cat.attrs_as_of(new, date(2021, 1, 1)) == {"ticker": "QQ"}


def test_add_entity_with_given_id(tmp_path):
    cat = Catalog(tmp_path / "c.duckdb")
    assert cat.add_entity("asset", [], id="e_aaaaaaaaaaaaaaaa") == "e_aaaaaaaaaaaaaaaa"
    assert cat.resolve("e_aaaaaaaaaaaaaaaa") == "e_aaaaaaaaaaaaaaaa"
    with pytest.raises(ValueError, match="already used"):
        cat.add_entity("asset", [], id="e_aaaaaaaaaaaaaaaa")
    for bad in ("ZIM", "e_short", "e_AAAAAAAAAAAAAAAA"):
        with pytest.raises(ValueError, match="bad entity id"):
            cat.add_entity("asset", [], id=bad)
    cat.close()
