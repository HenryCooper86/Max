import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import pytest

from corpus.labels import HazardWindow, LabelError, read_labels
from corpus.library import MANIFEST_NAME
from tools.label import add_window, add_windows, parse_window_arg


def make_ride(path):
    (path / MANIFEST_NAME).write_text('{"ride": "r", "cameras": []}', encoding="utf-8")


def test_parses_the_documented_argument_form():
    window = parse_window_arg("rear_approach:rear:1000:3000")
    assert window == HazardWindow(threat="rear_approach", camera="rear", start_ms=1000, end_ms=3000)


def test_parses_an_optional_note():
    window = parse_window_arg("tailgating:rear:0:5000:van sat on me")
    assert window.note == "van sat on me"


def test_rejects_a_malformed_argument():
    with pytest.raises(LabelError):
        parse_window_arg("rear_approach:rear:1000")


def test_rejects_non_numeric_bounds():
    with pytest.raises(LabelError):
        parse_window_arg("rear_approach:rear:start:end")


def test_add_window_appends_and_persists(tmp_path):
    make_ride(tmp_path)
    add_window(tmp_path, parse_window_arg("tailgating:rear:0:1000"))
    add_window(tmp_path, parse_window_arg("pedestrian_ahead:front:2000:3000"))
    assert len(read_labels(tmp_path)) == 2


def test_add_window_merges_an_overlapping_repeat(tmp_path):
    make_ride(tmp_path)
    add_window(tmp_path, parse_window_arg("tailgating:rear:0:1000"))
    add_window(tmp_path, parse_window_arg("tailgating:rear:500:2000"))
    windows = read_labels(tmp_path)
    assert len(windows) == 1
    assert (windows[0].start_ms, windows[0].end_ms) == (0, 2000)


def test_add_window_rejects_an_invalid_threat(tmp_path):
    make_ride(tmp_path)
    with pytest.raises(LabelError):
        add_window(tmp_path, HazardWindow(threat="nope", camera="front", start_ms=0, end_ms=1))


def test_add_window_refuses_a_path_that_is_not_a_ride_and_creates_nothing(tmp_path):
    typo = tmp_path / "ride-2026O725"
    with pytest.raises(LabelError, match="not a recorded ride"):
        add_window(typo, parse_window_arg("tailgating:rear:0:1000"))
    assert not typo.exists()


def test_add_window_refuses_an_existing_directory_without_a_manifest(tmp_path):
    with pytest.raises(LabelError, match="not a recorded ride"):
        add_window(tmp_path, parse_window_arg("tailgating:rear:0:1000"))
    assert list(tmp_path.iterdir()) == []


def test_add_windows_writes_nothing_when_a_later_window_is_invalid(tmp_path):
    make_ride(tmp_path)
    good = parse_window_arg("tailgating:rear:0:1000")
    bad = parse_window_arg("tailgating:rear:5000:4000")
    with pytest.raises(LabelError):
        add_windows(tmp_path, [good, bad])
    assert read_labels(tmp_path) == []
