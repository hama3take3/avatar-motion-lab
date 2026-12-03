"""Connection state machine. Pure logic (no I/O) so it can be unit tested.

States:
  idle       source not started
  listening  source opened, no frame received yet
  receiving  frames arriving (last frame younger than stall_ms)
  stalled    frames were received before, but none for >= stall_ms
  error      source failed (see message)

NOTE: With UDP there is no handshake, so "receiving" only ever means that
frames actually arrived. "Connected" is never claimed without data.
"""
from __future__ import annotations

from collections import deque
from dataclasses import dataclass, field

HINT_NO_DATA = (
    "No data from Axis Studio yet. Check: (1) Axis Studio is running with the sensors "
    "connected/calibrated and streaming; (2) Settings > BVH broadcasting is enabled; "
    "(3) the destination IP/port in Axis Studio equals this bridge's IP/port "
    "({transport} {ip}:{port}); (4) Windows Firewall allows inbound {transport} on this "
    "port for python.exe; (5) no other program (e.g. Axis Studio's own viewer or another "
    "bridge) holds the same port."
)
HINT_STALLED = (
    "Data stopped. Axis Studio may have stopped broadcasting (capture paused, sensors "
    "lost, app closed) or the network path changed."
)


@dataclass
class Tracker:
    stall_ms: int = 1000
    no_data_hint_ms: int = 3000
    state: str = "idle"
    message: str = ""
    frames_total: int = 0
    opened_at: float | None = None
    last_frame_at: float | None = None
    _stamps: deque = field(default_factory=lambda: deque(maxlen=512))

    def opened(self, now: float) -> None:
        self.state, self.message = "listening", ""
        self.opened_at, self.last_frame_at, self.frames_total = now, None, 0
        self._stamps.clear()

    def closed(self) -> None:
        self.state, self.message = "idle", ""
        self.opened_at = self.last_frame_at = None

    def failed(self, message: str) -> None:
        self.state, self.message = "error", message
        self.opened_at = self.last_frame_at = None

    def frame(self, now: float, count: int = 1) -> None:
        self.frames_total += count
        self.last_frame_at = now
        for _ in range(min(count, 64)):
            self._stamps.append(now)

    def fps(self, now: float) -> float:
        n = sum(1 for t in self._stamps if now - t <= 1.0)
        return float(n)

    def snapshot(self, now: float, ctx: dict) -> dict:
        state, message, hint = self.state, self.message, ""
        age_ms = None
        if state in ("listening", "receiving", "stalled"):
            if self.last_frame_at is None:
                state = "listening"
                if self.opened_at is not None and (now - self.opened_at) * 1000 >= self.no_data_hint_ms:
                    hint = HINT_NO_DATA.format(**ctx)
            else:
                age_ms = (now - self.last_frame_at) * 1000
                if age_ms >= self.stall_ms:
                    state, hint = "stalled", HINT_STALLED
                else:
                    state = "receiving"
        return {"state": state, "message": message, "hint": hint,
                "framesTotal": self.frames_total, "bridgeFps": self.fps(now),
                "lastFrameAgeMs": age_ms}
