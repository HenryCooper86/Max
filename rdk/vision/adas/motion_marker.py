"""A marker file whose mtime says "the helmet is moving right now".

The board's self-updater (rdk/remote/self-update.sh) will not restart the vision
sidecar for an update while this (or the agent's phone-fix marker, the same
file) is fresh: a restart drops hazard alerts during a silent ride. Best effort
and throttled; it never raises.
"""

from __future__ import annotations

import os
import time

DEFAULT_PATH = "/var/lib/max/motion"
THROTTLE_S = 30.0

_last = float("-inf")


def mark_motion(path: str | None = None, now: float | None = None) -> None:
    global _last
    t = time.monotonic() if now is None else now
    if t - _last < THROTTLE_S:
        return
    _last = t
    target = path or os.environ.get("MAX_MOTION_FILE", "").strip() or DEFAULT_PATH
    try:
        try:
            os.utime(target)
        except FileNotFoundError:
            os.close(os.open(target, os.O_WRONLY | os.O_CREAT, 0o600))
            os.utime(target)
    except Exception:
        pass


def _reset_for_tests() -> None:
    global _last
    _last = float("-inf")
