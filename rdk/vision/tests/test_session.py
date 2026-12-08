import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import pytest

from corpus.library import scan_ride
from recorder.metadata import read_metadata
from recorder.segmenter import SegmentClock
from recorder.session import CameraSlot, RideRecorder


class FakeCamera:
    def __init__(self, works=True):
        self.works = works
        self.frames = 0

    def read(self):
        if not self.works:
            raise RuntimeError("sensor gone")
        self.frames += 1
        return b"\x00\x00\x00\x01frame"


def make_recorder(tmp_path, front_ok=True, rear_ok=True, video_suffix=".h264", clocks=None):
    cams = {"front": FakeCamera(front_ok), "rear": FakeCamera(rear_ok)}

    def open_fn(slot: CameraSlot):
        cam = cams[slot.name]
        if not cam.works:
            raise RuntimeError(f"{slot.name} failed to open")
        return cam

    def encode_fn(cam, out_path: Path):
        out_path.parent.mkdir(parents=True, exist_ok=True)
        with out_path.open("ab") as fh:
            fh.write(cam.read())

    return RideRecorder(
        root=tmp_path,
        slots=[CameraSlot("front", 0), CameraSlot("rear", 2)],
        open_fn=open_fn,
        encode_fn=encode_fn,
        video_suffix=video_suffix,
        clocks=clocks,
    )


def test_video_suffix_defaults_to_h264(tmp_path):
    rec = make_recorder(tmp_path, rear_ok=False)
    ride = rec.start(now_wall_ms=1700)
    rec.tick(now_s=0.0, now_wall_ms=1700)
    rec.stop()
    assert (Path(tmp_path) / ride / "front" / "seg-000000.h264").exists()


def test_video_suffix_can_be_mjpeg_for_the_mipi_cam_source(tmp_path):
    rec = make_recorder(tmp_path, rear_ok=False, video_suffix=".mjpeg")
    ride = rec.start(now_wall_ms=1700)
    rec.tick(now_s=0.0, now_wall_ms=1700)
    rec.stop()
    assert (Path(tmp_path) / ride / "front" / "seg-000000.mjpeg").exists()
    assert scan_ride(Path(tmp_path) / ride).segments[0].frame_count == 1


def test_start_records_only_the_cameras_that_opened(tmp_path):
    rec = make_recorder(tmp_path, rear_ok=False)
    rec.start(now_wall_ms=1700)
    assert rec.active_cameras == ["front"]
    rec.stop()


def test_a_dead_camera_does_not_abort_the_ride(tmp_path):
    rec = make_recorder(tmp_path, rear_ok=False)
    ride = rec.start(now_wall_ms=1700)
    rec.tick(now_s=0.0, now_wall_ms=1700)
    rec.stop()
    info = scan_ride(Path(tmp_path) / ride)
    assert info.cameras == ["front"]
    assert info.segments


def test_both_cameras_record_when_both_open(tmp_path):
    rec = make_recorder(tmp_path)
    ride = rec.start(now_wall_ms=1700)
    rec.tick(now_s=0.0, now_wall_ms=1700)
    rec.stop()
    assert sorted(scan_ride(Path(tmp_path) / ride).cameras) == ["front", "rear"]


def test_raises_when_no_camera_opens_at_all(tmp_path):
    rec = make_recorder(tmp_path, front_ok=False, rear_ok=False)
    with pytest.raises(RuntimeError):
        rec.start(now_wall_ms=1700)


def test_tick_writes_one_metadata_record_per_camera(tmp_path):
    rec = make_recorder(tmp_path)
    ride = rec.start(now_wall_ms=1700)
    rec.tick(now_s=0.0, now_wall_ms=1700)
    rec.tick(now_s=0.1, now_wall_ms=1800)
    rec.stop()
    info = scan_ride(Path(tmp_path) / ride)
    assert [s.frame_count for s in info.segments] == [2, 2]


def test_frame_index_increases_within_a_segment(tmp_path):
    rec = make_recorder(tmp_path, rear_ok=False)
    ride = rec.start(now_wall_ms=1700)
    for i in range(3):
        rec.tick(now_s=i * 0.1, now_wall_ms=1700 + i * 100)
    rec.stop()
    metas = read_metadata(Path(tmp_path) / ride / "front" / "seg-000000.jsonl")
    assert [m.frame_index for m in metas] == [0, 1, 2]


def test_rolls_to_a_new_segment_after_the_interval(tmp_path):
    rec = make_recorder(tmp_path, rear_ok=False)
    ride = rec.start(now_wall_ms=1700)
    rec.tick(now_s=0.0, now_wall_ms=1700)
    rec.tick(now_s=61.0, now_wall_ms=62700)
    rec.stop()
    names = [s.name for s in scan_ride(Path(tmp_path) / ride).segments]
    assert names == ["seg-000000", "seg-000001"]


def test_frame_index_resets_each_segment(tmp_path):
    rec = make_recorder(tmp_path, rear_ok=False)
    ride = rec.start(now_wall_ms=1700)
    rec.tick(now_s=0.0, now_wall_ms=1700)
    rec.tick(now_s=61.0, now_wall_ms=62700)
    rec.stop()
    metas = read_metadata(Path(tmp_path) / ride / "front" / "seg-000001.jsonl")
    assert [m.frame_index for m in metas] == [0]


def test_a_camera_failing_mid_ride_drops_only_that_camera(tmp_path):
    rec = make_recorder(tmp_path)
    ride = rec.start(now_wall_ms=1700)
    rec.tick(now_s=0.0, now_wall_ms=1700)
    rec._cameras["rear"].works = False  # sensor dies mid-ride
    rec.tick(now_s=0.1, now_wall_ms=1800)
    rec.stop()
    info = scan_ride(Path(tmp_path) / ride)
    front = [s for s in info.segments if s.camera == "front"][0]
    rear = [s for s in info.segments if s.camera == "rear"][0]
    assert front.frame_count == 2
    assert rear.frame_count == 1


def test_recorder_publishes_each_roll_to_the_clock(tmp_path):
    clock = SegmentClock()
    rec = make_recorder(tmp_path, rear_ok=False, video_suffix=".mjpeg", clocks={"front": clock})
    ride = rec.start(now_wall_ms=1700)
    rec.tick(now_s=0.0, now_wall_ms=1700)
    rec.stop()

    ride_dir = Path(tmp_path) / ride
    name, started_wall_ms = clock.current()
    # The clock names a file the recorder actually created:
    assert (ride_dir / name).exists()
    assert started_wall_ms > 0


def test_two_rides_in_the_same_second_get_different_directories(tmp_path, monkeypatch):
    monkeypatch.setattr("recorder.session.ride_id", lambda now: "ride-20240101-000000")
    first = make_recorder(tmp_path)
    second = make_recorder(tmp_path)
    first_id = first.start(now_wall_ms=1)
    second_id = second.start(now_wall_ms=2)
    first.stop()
    second.stop()
    assert first_id == "ride-20240101-000000"
    assert second_id == "ride-20240101-000000-2"
    assert (tmp_path / first_id).is_dir() and (tmp_path / second_id).is_dir()
