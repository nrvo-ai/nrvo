from datetime import date

import pytest

from analysis.store.archive import Archive, ArchiveExists


def test_put_get_days_layout(tmp_path):
    a = Archive(tmp_path)
    p = a.put("fred", date(2024, 1, 2), "x.csv", b"abc")
    assert p == tmp_path / "raw" / "fred" / "2024-01-02" / "x.csv"
    assert a.get("fred", date(2024, 1, 2), "x.csv") == b"abc"
    a.put("fred", date(2023, 12, 31), "y.csv", b"z")
    assert a.days("fred") == [date(2023, 12, 31), date(2024, 1, 2)]
    assert a.days("none") == []


def test_put_refuses_overwrite(tmp_path):
    a = Archive(tmp_path)
    a.put("fred", date(2024, 1, 2), "x.csv", b"abc")
    with pytest.raises(ArchiveExists):
        a.put("fred", date(2024, 1, 2), "x.csv", b"other")
    assert a.get("fred", date(2024, 1, 2), "x.csv") == b"abc"
