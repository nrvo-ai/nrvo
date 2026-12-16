import argparse
import hashlib
import shutil
import subprocess
import sys
import zipfile
from datetime import date, timedelta

import pytest
from market_items import D, World, chart, noon

from analysis import stooq
from analysis.config import Settings
from analysis.store.archive import Archive

LAST = "2026-12-14"
DAYS = [str(date(2026, 11, 30) + timedelta(days=i)) for i in range(15) if (i % 7) < 5]  # weekdays up to LAST
FLAT = [(d, 100.0, 1000) for d in DAYS]


def member(ticker, rows):
    """A Stooq file: ``rows`` are (day, close)."""
    lines = [f"{ticker},D,{d.replace('-', '')},000000,{c},{c},{c},{c},1000,0" for d, c in rows]
    return "".join(f"{line}\r\n" for line in [stooq._HEADER, *lines]).encode()


def make_zip(path, members):
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as z:
        for name, body in members.items():
            z.writestr(f"data/daily/us/{name}", body)
    return path


def run(root, *argv):
    parser = argparse.ArgumentParser()
    stooq.add_commands(parser.add_subparsers(required=True))
    args = parser.parse_args([str(a) for a in argv])
    return args.run(args, Settings(secret="s", mask_key="m", data_dir=root))


def tree(root):
    return {p.relative_to(root): hashlib.sha256(p.read_bytes()).hexdigest() for p in root.rglob("*") if p.is_file()}


@pytest.fixture
def w(tmp_path):
    world = World(tmp_path / "data")
    yield world
    world.catalog.close()


@pytest.fixture
def check(w, tmp_path, capsys):
    """Load ``bars`` ({symbol: chart arguments}), archive a zip of ``members`` and return what the check prints."""

    def go(bars, members, *argv, at="2026-12-15"):
        w.put_bars(at, *((s, f"e_{s}", chart(s.replace(".", "-"), *a)) for s, a in bars.items()))
        assert [r.status for r in w.load()] == ["loaded"]
        assert run(w.root, "stooq-import", make_zip(tmp_path / "d_us_txt.zip", members)) == 0
        capsys.readouterr()
        assert run(w.root, "stooq-check", *argv) == 0
        return capsys.readouterr().out

    return go


def row(out, symbol):
    """The figures of a symbol's line of the table."""
    return next(line.split()[1:] for line in out.splitlines() if line.startswith(f"{symbol} "))


# -- import ----------------------------------------------------------------------------------


def test_import_keeps_the_bytes_once_and_the_loader_passes_over_them(w, tmp_path, capsys):
    rows = [(DAYS[0], 1), (LAST, 2)]
    path = make_zip(tmp_path / "d_us_txt.zip", {"nyse etfs/1/bdry.us.txt": member("BDRY.US", rows), "x.us.txt": b""})
    original = path.read_bytes()
    assert run(w.root, "stooq-import", path) == 0
    (item,) = w.archive.items()
    assert (item.source, item.kind, item.name) == ("stooq", "cross-check", "d_us_txt.zip")
    assert item.meta == {"lastDay": LAST}
    assert w.archive.read(item) == path.read_bytes() == original

    before = tree(w.root / "raw")
    again = shutil.copy(path, tmp_path / "other-name.zip")
    capsys.readouterr()
    assert run(w.root, "stooq-import", path, again) == 0
    assert capsys.readouterr().out.count("already archived as item 1") == 2
    assert tree(w.root / "raw") == before

    (result,) = w.load()
    assert (result.status, result.rows, result.error) == ("skipped", 0, None)
    assert w.mkt("SELECT count(*) FROM bars") == w.mkt("SELECT count(*) FROM series") == [(0,)]


def test_import_touches_only_raw(tmp_path):
    root = tmp_path / "data"
    assert run(root, "stooq-import", make_zip(tmp_path / "a.zip", {"a.us.txt": member("A.US", [(LAST, 1)])})) == 0
    assert [p.name for p in root.iterdir()] == ["raw"]


def test_import_refuses_what_is_not_a_whole_zip(tmp_path, capsys):
    root = tmp_path / "data"
    good = make_zip(tmp_path / "good.zip", {"a.us.txt": member("A.US", [(LAST, 1)])})
    cut = tmp_path / "cut.zip"
    cut.write_bytes(good.read_bytes()[:-30])
    text = tmp_path / "text.zip"
    text.write_text("<html>limit exceeded</html>")
    damaged = tmp_path / "damaged.zip"
    with zipfile.ZipFile(damaged, "w") as z:
        z.writestr("a.us.txt", member("A.US", [(LAST, 1)]))
    damaged.write_bytes(damaged.read_bytes().replace(b"A.US,D", b"B.US,D"))  # the directory is whole, the CRC is not
    assert run(root, "stooq-import", cut, text, damaged, tmp_path / "missing.zip", good) == 1
    assert capsys.readouterr().err.count("not a whole zip") == 3
    assert [i.name for i in Archive(root).items()] == ["good.zip"]


def test_import_refuses_another_file_of_the_same_name_and_day(tmp_path, capsys):
    root = tmp_path / "data"
    for close, code in ((1, 0), (2, 1)):
        path = make_zip(tmp_path / "a.zip", {"a.us.txt": member("A.US", [(LAST, close)])})
        assert run(root, "stooq-import", path) == code
    assert "another name" in capsys.readouterr().err
    assert len(Archive(root).items()) == 1


# -- check -----------------------------------------------------------------------------------


def test_symbols():
    forms = ("WMT", "BRK.B", "ABR$D", "ABR$", "X.W", "X.U", "X.R", "X.", "")
    assert [stooq.stooq_member(s) for s in forms] == ["wmt.us.txt", "brk-b.us.txt", *[None] * 7]


def test_compare():
    days = [date(2026, 1, 1) + timedelta(days=i) for i in range(30)]
    ours = {d: 100.0 for d in days[:25] if d != days[10]}
    theirs = {d: 100.0 for d in days[5:] if d != days[12]} | {days[6]: 100.4, days[7]: 110.0}
    c = stooq.compare(ours, theirs)
    assert (c.days, c.median, c.within) == (18, 0, 17)
    assert (c.worst_day, c.ours, c.theirs) == (days[7], 100.0, 110.0)
    assert c.p95 == c.worst == pytest.approx(0.1)  # nearest rank: the 18th of 18
    assert (c.only_ours, c.only_theirs) == (1, 1)  # the days outside the common span do not count
    assert len(c.problems()) == 2
    assert stooq.compare({days[0]: 1.0}, {days[1]: 1.0}) is None


def test_our_closes_are_fully_adjusted_as_of_the_last_day(check):
    """A 2:1 split and then a dividend of 1 on a close of 50: 100 becomes 49 and 50 becomes 49."""
    split, ex = DAYS[4], DAYS[7]
    bars = [(d, 100.0 if d < split else 50.0, 1000) for d in DAYS]
    adjusted = [(d, 49.0 if d < ex else 50.0) for d in DAYS]
    out = check(
        {"AAA": (bars, [(split, 2, 1)], [(ex, 1.0)])}, {"nasdaq stocks/3/aaa.us.txt": member("AAA.US", adjusted)}
    )
    assert row(out, "AAA")[:4] == [str(len(DAYS)), "0.000%", "0.000%", "100.0%"]
    assert "Look wrong: 0" in out
    assert "special dividend" in out and "nothing was changed" in out


def test_only_what_was_known_by_the_last_day_counts(w, check):
    """A split, a correction and a voided dividend that came after the file must not move the comparison; a
    correction and a void from before it must."""
    ex = DAYS[3]
    w.put_bars(DAYS[4], ("AAA", "e_AAA", chart("AAA", FLAT[:4], [], [(DAYS[0], 1.0), (ex, 5.0)])))
    # The second dividend is not there any more, also in the answers of a week later.
    for at, n in ((noon(DAYS[4]) + timedelta(hours=1), 4), (noon(DAYS[8]), 8)):
        w.put_bars(at, ("AAA", "e_AAA", chart("AAA", FLAT[:n], [], [(DAYS[0], 1.0)])))
    early = [(d, 90.0 if d == DAYS[5] else c, v) for d, c, v in FLAT[:9]]
    # The second dividend is void, and one close is 90. The first has no close before it to take it out of.
    w.put_bars(DAYS[9], ("AAA", "e_AAA", chart("AAA", early, [], [(DAYS[0], 1.0)])))
    w.load()
    late = [(d, 80.0 if d == DAYS[6] else 90.0 if d == DAYS[5] else c, v) for d, c, v in FLAT]
    late += [("2026-12-15", 50.0, 2000), ("2026-12-16", 50.0, 2000)]
    theirs = [(d, 90.0 if d == DAYS[5] else 100.0) for d in DAYS]
    out = check(
        {"AAA": (late, [("2026-12-15", 2, 1)], [("2026-12-16", 1.0)])},
        {"aaa.us.txt": member("AAA.US", theirs)},
        at="2026-12-17",
    )
    assert w.mkt("SELECT count(*) FROM bar_revisions") == [(2,)]
    assert row(out, "AAA")[:4] == [str(len(DAYS)), "0.000%", "0.000%", "100.0%"]


def test_what_the_differences_go_with(check):
    """A dividend Stooq lacks, one it counts twice and days without a trade are named, and the symbols stay listed."""
    days = [str(date(2026, 9, 7) + timedelta(days=i)) for i in range(99) if (i % 7) < 5]
    steady = [(d, 100.0, 1000) for d in days]
    untraded = [(d, 100.0, 0 if i % 3 == 0 else 1000) for i, (d, _, _) in enumerate(steady)]
    ex = days[40]
    out = check(
        {"LACKS": (steady, [], [(ex, 10.0)]), "TWICE": (steady, [], [(ex, 10.0)]), "THIN": (untraded,)},
        {
            "lacks.us.txt": member("LACKS.US", [(d, 100.0) for d in days]),
            "twice.us.txt": member("TWICE.US", [(d, 80.0 if d < ex else 100.0) for d in days]),
            "thin.us.txt": member("THIN.US", [(d, c) for d, c, v in untraded if v]),
        },
    )
    report = out[out.index("Look wrong: 3") :]
    assert "the ratio steps at 1 of our 1 ex-dates" in report
    assert f"{ex} dividend 10: ours 10.00%, Stooq 0.00%" in report
    assert f"{ex} dividend 10: ours 10.00%, Stooq 20.00%" in report
    missing = sum(v == 0 for _, _, v in untraded[1:])
    assert f"{missing} of {missing} days only ours have volume 0 in our source, {missing} of them" in report


def test_a_dividend_and_a_split_on_one_day_are_one_step(check):
    """The dividend is per new share: 10 after a 2:1 split is 10% of a close of 200."""
    days = [str(date(2026, 9, 7) + timedelta(days=i)) for i in range(99) if (i % 7) < 5]
    ex = days[40]
    ours = ([(d, 200.0 if d < ex else 100.0, 1000) for d in days], [(ex, 2, 1)], [(ex, 10.0)])
    out = check({"BOTH": ours}, {"both.us.txt": member("BOTH.US", [(d, 100.0) for d in days])})
    assert "the ratio steps at 1 of our 1 ex-dates" in out
    assert f"{ex} split 2, dividend 10: ours 10.00%, Stooq 0.00%" in out


def test_report(check):
    same = [(d, 100.0) for d in DAYS]
    bars = {s: (FLAT,) for s in ("BRK.B", "EMPTY", "GONE", "ODD", "OLD", "SPLIT", "STEADY")}
    out = check(
        bars,
        {
            "nyse stocks/1/brk-b.us.txt": member("BRK-B.US", same),
            "empty.us.txt": b"",
            "odd.us.txt": b"not prices\r\n",
            "old.us.txt": member("OLD.US", [("2001-01-02", 5)]),
            "split.us.txt": member("SPLIT.US", [(d, 200.0) for d in DAYS]),
            "steady.us.txt": member("STEADY.US", [(d, 100.7) for d in DAYS]),
            "more.us.txt": member("MORE.US", same),
        },
    )
    assert row(out, "BRK.B")[3] == "100.0%"
    assert row(out, "STEADY")[:4] == [str(len(DAYS)), "0.700%", "0.700%", "0.0%"]
    assert row(out, "SPLIT")[4:8] == [DAYS[0], "100.0000", "200.0000", "100.00%"]
    assert "Compared 3 of 7 symbols." in out
    assert "We have and Stooq does not: 1\n  GONE\n" in out
    assert "Empty at Stooq: 1\n  EMPTY\n" in out
    wrong = out[out.index("Look wrong: 3") :]
    assert "ODD: Stooq's data cannot be read" in wrong and "OLD: no day in common" in wrong
    assert "SPLIT: median difference 100.00%" in wrong and "STEADY" not in wrong
    assert "MORE" not in out


def test_symbols_and_limit(w, check, capsys):
    bars = {s: (FLAT,) for s in ("AAA", "BBB", "CCC")}
    out = check(bars, {f"{s}.us.txt": member(s, [(LAST, 100.0)]) for s in ("aaa", "bbb", "ccc")}, "--limit", "2")
    assert "The first 2 of 3 symbols." in out and "Compared 2 of 2" in out and "CCC" not in out
    assert run(w.root, "stooq-check", "--symbols", "ccc,NOPE") == 0
    out = capsys.readouterr().out
    assert "Compared 1 of 2" in out and f"Without bars of ours up to {LAST}: 1\n  NOPE\n" in out


def test_unmapped_symbols_are_counted(w, check):
    w.put_bars("2026-12-15", ("ABR$D", "e_pref", chart("ABR-PD", FLAT)))
    w.load()
    out = check({"AAA": (FLAT,)}, {"aaa.us.txt": member("AAA.US", [(LAST, 100.0)])}, at="2026-12-16")
    assert "spelling at Stooq unknown (preferred shares, warrants, units, rights): 1\n  ABR$D\n" in out


def test_a_reused_symbol_is_the_asset_that_traded_last(w, check):
    old = [(str(D(d) - timedelta(days=700)), 7.0, 10) for d in DAYS]
    w.put_bars(old[-1][0], ("AAA", "e_old", chart("AAA", old)))
    w.load()
    out = check({"AAA": (FLAT,)}, {"aaa.us.txt": member("AAA.US", [(d, 100.0) for d in DAYS])})
    assert row(out, "AAA")[0] == str(len(DAYS))
    assert "Compared 1 of 1" in out


def test_check_runs_while_another_process_holds_the_stores_and_writes_nothing(w, check, capsys):
    check({"AAA": (FLAT,)}, {"aaa.us.txt": member("AAA.US", [(LAST, 100.0)])})
    w.catalog.close()
    service = (
        "import duckdb, sys; catalog = duckdb.connect(sys.argv[1]); "
        "market = duckdb.connect(sys.argv[2], read_only=True); print('ready', flush=True); sys.stdin.read()"
    )
    command = [sys.executable, "-c", service, str(w.root / "catalog.duckdb"), str(w.market.current().path)]
    with subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE) as process:
        assert process.stdout.readline() == b"ready\n"
        before = tree(w.root)
        assert run(w.root, "stooq-check") == 0
        assert tree(w.root) == before
        process.stdin.close()
    assert "Compared 1 of 1" in capsys.readouterr().out


def test_check_says_what_is_missing(w, tmp_path, capsys):
    path = make_zip(tmp_path / "d_us_txt.zip", {"aaa.us.txt": member("AAA.US", [(LAST, 1)])})
    assert run(w.root, "stooq-check") == 1
    assert "run stooq-import first" in capsys.readouterr().err
    assert run(w.root, "stooq-import", path) == 0
    assert run(w.root, "stooq-check") == 1
    assert "the market store is empty" in capsys.readouterr().err
