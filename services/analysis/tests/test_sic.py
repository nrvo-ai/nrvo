import pytest

from analysis.sic import DIVISIONS, MAJOR_GROUPS, Industry, industry


@pytest.mark.parametrize(
    ("code", "division", "major", "group"),
    [
        ("0100", "A", "01", None),  # the SEC's code for a whole major group
        ("1311", "B", "13", "131"),
        ("2834", "D", "28", "283"),
        ("3571", "D", "35", "357"),
        ("4400", "E", "44", None),
        ("5411", "G", "54", "541"),
        ("6021", "H", "60", "602"),
        ("7372", "I", "73", "737"),
        ("9721", "J", "97", "972"),
        # The SEC's own codes: true as far as the manual goes.
        ("6199", "H", "61", None),
        ("6770", "H", "67", None),
        ("4991", "E", "49", None),
        ("9995", "K", "99", "999"),
        # Gaps of the manual: in a division's range, but no major group.
        ("1111", "B", None, None),
        ("6611", "H", None, None),
        ("9800", None, None, None),
        ("1800", None, None, None),
        # Not industries: the SEC's codes for foreign governments and depositary receipts.
        ("8888", None, None, None),
        ("8880", None, None, None),
        ("0000", None, None, None),
        ("", None, None, None),
        ("283", None, None, None),
        ("28a4", None, None, None),
    ],
)
def test_codes(code, division, major, group):
    got = industry(code)
    assert (got.division, got.major_group, got.industry_group) == (division, major, group)
    assert (got.division_name is None, got.major_group_name is None) == (division is None, major is None)


def test_names():
    chemicals = "Chemicals and Allied Products"
    assert industry("2834") == Industry("D", "Manufacturing", "28", chemicals, "283")


def test_every_major_group_is_in_one_division():
    assert len(MAJOR_GROUPS) == 83
    for group in MAJOR_GROUPS:
        assert len([1 for _, _, low, high in DIVISIONS if low <= int(group) <= high]) == 1, group
    assert all(any(low <= int(g) <= high for g in MAJOR_GROUPS) for _, _, low, high in DIVISIONS)
