import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from adas import motion_marker


def test_touches_and_throttles(tmp_path):
    motion_marker._reset_for_tests()
    marker = tmp_path / "motion"
    motion_marker.mark_motion(str(marker), now=100.0)
    assert marker.exists()
    marker.unlink()
    motion_marker.mark_motion(str(marker), now=110.0)
    assert not marker.exists()
    motion_marker.mark_motion(str(marker), now=131.0)
    assert marker.exists()


def test_never_raises(tmp_path):
    motion_marker._reset_for_tests()
    motion_marker.mark_motion(str(tmp_path / "missing-dir" / "motion"), now=1.0)


def test_env_override(tmp_path, monkeypatch):
    motion_marker._reset_for_tests()
    target = tmp_path / "m"
    monkeypatch.setenv("MAX_MOTION_FILE", str(target))
    motion_marker.mark_motion(now=5.0)
    assert target.exists()
