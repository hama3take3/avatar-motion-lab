"""Motion sources. A source runs on its own thread and pushes into callbacks.

Callbacks (all called from the source thread):
  on_hierarchy(Hierarchy)  when the skeleton is first known or changes
  on_frame(Frame)          for the newest available posture (older ones are dropped)
  on_opened() / on_failed(msg)
  on_arrivals(n)           number of SDK frame events consumed (for receive-FPS)
"""
from __future__ import annotations

import contextlib
import io
import math
import os
import sys
import threading
import time
from pathlib import Path
from typing import Callable

from .config import BridgeConfig
from .protocol import Frame, Hierarchy, clean_floats

REPO_ROOT = Path(__file__).resolve().parents[2]
VENDOR_CANDIDATES = [
    REPO_ROOT / "vendor" / "MocapApi" / "demo" / "demo-py",
    REPO_ROOT / "vendor" / "MocapApi" / "demo" / "demo-py" / "MocapApi",
]


class Sink:
    """Plain container of callbacks; avoids a hard dependency on the server."""

    def __init__(self, on_hierarchy: Callable, on_frame: Callable, on_opened: Callable,
                 on_failed: Callable, on_arrivals: Callable, on_note: Callable | None = None):
        self.on_hierarchy, self.on_frame = on_hierarchy, on_frame
        self.on_opened, self.on_failed, self.on_arrivals = on_opened, on_failed, on_arrivals
        # on_note(key, message): diagnostics shown in the UI; message=None clears the key
        self.on_note = on_note or (lambda key, msg: None)


class Source:
    def __init__(self, cfg: BridgeConfig, sink: Sink):
        self.cfg, self.sink = cfg, sink
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None

    def start(self) -> None:
        self._stop.clear()
        self._thread = threading.Thread(target=self._guarded_run, name=type(self).__name__, daemon=True)
        self._thread.start()

    def stop(self) -> None:
        self._stop.set()
        if self._thread:
            self._thread.join(timeout=3)
            self._thread = None

    def _guarded_run(self) -> None:
        try:
            self.run()
        except Exception as e:  # report to the UI instead of dying silently
            self.sink.on_failed(f"{type(e).__name__}: {e}")

    def run(self) -> None:  # pragma: no cover - overridden
        raise NotImplementedError


# --------------------------------------------------------------------------------------
# Simulated source (TEST DATA ONLY).
# The skeleton/rotation conventions below belong to this generator (Y up, right-handed,
# +Z forward, centimetres). They are NOT a statement about Axis Studio's conventions.
# --------------------------------------------------------------------------------------
_SIM_TREE = [  # (name, parent name, local offset in cm)
    ("Hips", None, (0, 95, 0)),
    ("RightUpLeg", "Hips", (-9, -4, 0)), ("RightLeg", "RightUpLeg", (0, -42, 0)),
    ("RightFoot", "RightLeg", (0, -42, 0)),
    ("LeftUpLeg", "Hips", (9, -4, 0)), ("LeftLeg", "LeftUpLeg", (0, -42, 0)),
    ("LeftFoot", "LeftLeg", (0, -42, 0)),
    ("Spine", "Hips", (0, 10, 0)), ("Spine1", "Spine", (0, 12, 0)), ("Spine2", "Spine1", (0, 12, 0)),
    ("Neck", "Spine2", (0, 14, 0)), ("Neck1", "Neck", (0, 6, 0)), ("Head", "Neck1", (0, 8, 0)),
    ("RightShoulder", "Spine2", (-6, 12, 0)), ("RightArm", "RightShoulder", (-10, 0, 0)),
    ("RightForeArm", "RightArm", (-27, 0, 0)), ("RightHand", "RightForeArm", (-25, 0, 0)),
    ("LeftShoulder", "Spine2", (6, 12, 0)), ("LeftArm", "LeftShoulder", (10, 0, 0)),
    ("LeftForeArm", "LeftArm", (27, 0, 0)), ("LeftHand", "LeftForeArm", (25, 0, 0)),
]


def sim_hierarchy() -> Hierarchy:
    names = [n for n, _, _ in _SIM_TREE]
    parents = [-1 if p is None else names.index(p) for _, p, _ in _SIM_TREE]
    rest = [[float(v) for v in off] for _, _, off in _SIM_TREE]
    return Hierarchy(names=names, parents=parents, avatar_name="SIMULATED", rest=rest)


def _qx(a: float):  # rotation about X
    return (math.sin(a / 2), 0.0, 0.0, math.cos(a / 2))


def _qz(a: float):
    return (0.0, 0.0, math.sin(a / 2), math.cos(a / 2))


def sim_frame(seq: int, t: float, t_bridge_ms: float) -> Frame:
    """Deterministic running-like pose at time ``t`` seconds (2.8 Hz stride)."""
    h = sim_hierarchy()
    w = 2 * math.pi * 2.8 * t
    rots = {n: (0.0, 0.0, 0.0, 1.0) for n in h.names}
    rots["RightUpLeg"], rots["LeftUpLeg"] = _qx(0.8 * math.sin(w)), _qx(-0.8 * math.sin(w))
    rots["RightLeg"], rots["LeftLeg"] = _qx(-0.7 * (1 + math.sin(w)) / 2), _qx(-0.7 * (1 - math.sin(w)) / 2)
    rots["RightArm"], rots["LeftArm"] = _qx(-0.7 * math.sin(w)), _qx(0.7 * math.sin(w))
    rots["RightForeArm"] = rots["LeftForeArm"] = _qx(-1.2)
    rots["Spine"] = _qx(0.12)  # slight forward lean
    rots["Head"] = _qz(0.05 * math.sin(w))
    pos: list[float] = []
    for n, _, off in _SIM_TREE:
        x, y, z = off
        if n == "Hips":  # root carries the "measured" translation: sway + bob + drift
            x, y, z = 6 * math.sin(w / 2), 95 + 2.5 * abs(math.sin(w)), 40 * math.sin(0.6 * t)
        pos += [x, y, z]
    rot: list[float] = []
    for n in h.names:
        rot += rots[n]
    return Frame(seq=seq, t_bridge_ms=t_bridge_ms, pos=clean_floats(pos), rot=clean_floats(rot),
                 posture_time=None, source="simulated")


class SimulatedSource(Source):
    def run(self) -> None:
        self.sink.on_hierarchy(sim_hierarchy())
        self.sink.on_opened()
        period = 1.0 / self.cfg.sim_fps
        t0 = time.perf_counter()
        seq = 0
        while not self._stop.is_set():
            t = time.perf_counter() - t0
            self.sink.on_arrivals(1)
            self.sink.on_frame(sim_frame(seq, t, time.time() * 1000.0))
            seq += 1
            nxt = t0 + seq * period
            self._stop.wait(max(0.0, nxt - time.perf_counter()))


# --------------------------------------------------------------------------------------
# MocapApi source (real Axis Studio data through Noitom's official SDK)
# --------------------------------------------------------------------------------------
def import_mocap_api():
    """Import the official Python wrapper (pnmocap/MocapApi, demo/demo-py).

    The wrapper is NOT vendored in this repository (no license found). scripts/setup.ps1
    clones it into ./vendor. The import path used by the SDK demo is
    ``from MocapApi.mocap_api import *``; the plain ``mocap_api`` name is also tried
    because the exact installed package layout is not documented.
    """
    for p in VENDOR_CANDIDATES:
        if p.is_dir() and str(p) not in sys.path:
            sys.path.append(str(p))
    errors = []
    for modname in ("MocapApi.mocap_api", "mocap_api.mocap_api", "mocap_api"):
        try:
            return __import__(modname, fromlist=["*"])
        except Exception as e:
            errors.append(f"{modname}: {type(e).__name__}: {e}")
    raise RuntimeError(
        "Could not import the Noitom MocapApi Python wrapper. Run scripts\\setup.ps1 "
        "(clones pnmocap/MocapApi into vendor/). Tried: " + " | ".join(errors))


def _joint_name(j) -> str:
    return str(j.get_name())


def build_hierarchy_from_avatar(avatar, on_note: Callable | None = None) -> Hierarchy:
    """Walk root -> children using the SDK (no hard-coded skeleton)."""
    root = avatar.get_root_joint()
    names: list[str] = []
    parents: list[int] = []
    rest: list[list[float]] = []
    rest_ok = True
    rest_error = ""
    stack = [(root, -1)]
    while stack:
        joint, parent = stack.pop()
        idx = len(names)
        names.append(_joint_name(joint))
        parents.append(parent)
        try:  # optional: SDK default (rest) local position, not available in every wrapper build
            rest.append(clean_floats(joint.get_default_local_position()))
        except Exception as e:
            rest_ok = False
            rest.append([0.0, 0.0, 0.0])
            rest_error = rest_error or f"{type(e).__name__}: {e}"
        # reversed so children keep SDK order after popping
        for child in reversed(list(joint.get_children())):
            stack.append((child, idx))
    try:
        aname = str(avatar.get_name())
    except Exception:
        aname = ""
    h = Hierarchy(names=names, parents=parents, avatar_name=aname, rest=rest if rest_ok else None)
    if on_note:
        on_note("rest", None if rest_ok else
                f"SDK default local position (get_default_local_position) unavailable: {rest_error}")
    h.validate()
    return h


class MocapApiSource(Source):
    POSTURE_MAX_FAILS = 3
    POLL_SLEEP_S = 0.001  # ~1 ms on Python>=3.11/Windows; avoids pegging a CPU core

    def __init__(self, cfg: BridgeConfig, sink: Sink, api_module=None):
        super().__init__(cfg, sink)
        self._api = api_module  # injectable for tests

    def run(self) -> None:
        api = self._api or import_mocap_api()
        cfg = self.cfg
        app = api.MCPApplication()
        settings = api.MCPSettings()
        if cfg.transport == "udp":
            settings.set_udp(cfg.axis_port)
        else:
            if not hasattr(settings, "set_tcp"):
                raise RuntimeError("This MocapApi wrapper has no MCPSettings.set_tcp; use UDP.")
            settings.set_tcp(cfg.axis_ip, cfg.axis_port)
        settings.set_bvh_rotation(getattr(api.MCPBvhRotation, cfg.bvh_rotation))
        if cfg.bvh_transformation != "default":
            if not hasattr(settings, "set_bvh_transformation"):
                raise RuntimeError("This MocapApi wrapper has no MCPSettings.set_bvh_transformation.")
            settings.set_bvh_transformation(1 if cfg.bvh_transformation == "enable" else 0)
        app.set_settings(settings)
        app.open()
        self.sink.on_opened()
        hierarchy: Hierarchy | None = None
        index: dict[str, int] = {}
        seq = 0
        last_pos_state = None
        posture_fail = 0  # SDK posture time is optional: stop asking after repeated failures
        try:
            while not self._stop.is_set():
                events = app.poll_next_event()
                last_avatar = None
                arrivals = 0
                for evt in events:
                    if evt.event_type == api.MCPEventType.AvatarUpdated:
                        arrivals += 1
                        last_avatar = evt.event_data.avatar_handle
                if last_avatar is None:
                    self._stop.wait(self.POLL_SLEEP_S)
                    continue
                self.sink.on_arrivals(arrivals)  # all consumed, but only the newest is read
                avatar = api.MCPAvatar(last_avatar)
                joints = list(avatar.get_joints())
                names = [_joint_name(j) for j in joints]
                if hierarchy is None or set(names) != set(hierarchy.names):
                    hierarchy = build_hierarchy_from_avatar(avatar, self.sink.on_note)
                    index = {n: i for i, n in enumerate(hierarchy.names)}
                    self.sink.on_hierarchy(hierarchy)
                    last_pos_state = None  # re-evaluate notes for the new skeleton
                n = len(hierarchy.names)
                pos = [0.0] * (3 * n)
                rot = [0.0, 0.0, 0.0, 1.0] * n
                pos_failed = 0
                root_failed = False
                for j, name in zip(joints, names):
                    i = index[name]
                    p = j.get_local_position()
                    if p is None or any(v is None for v in p):  # wrapper returns Nones on SDK error
                        pos_failed += 1
                        root_failed = root_failed or hierarchy.parents[i] < 0
                    pos[3 * i:3 * i + 3] = clean_floats(p if p is not None else (None, None, None))
                    w, x, y, z = j.get_local_rotation()  # wrapper order is (w, x, y, z)
                    q = clean_floats((x, y, z, w))
                    if q == [0.0, 0.0, 0.0, 0.0]:
                        q = [0.0, 0.0, 0.0, 1.0]
                    rot[4 * i:4 * i + 4] = q
                if (pos_failed, root_failed) != last_pos_state:
                    last_pos_state = (pos_failed, root_failed)
                    if pos_failed == 0:  # stream positions work, so a missing SDK default position is moot
                        self.sink.on_note("rest", None)
                    self.sink.on_note("positions", None if pos_failed == 0 else
                        f"get_local_position failed on {pos_failed}/{n} joints"
                        f"{' (including the root)' if root_failed else ''}; those positions are sent as 0. "
                        f"BVH transformation setting: {cfg.bvh_transformation}.")
                posture = None
                if posture_fail < self.POSTURE_MAX_FAILS:
                    try:
                        # The wrapper print()s "get_avatar_posture_time err: N" on EVERY call,
                        # even on success; at 60+ Hz that console spam adds latency on Windows.
                        with contextlib.redirect_stdout(io.StringIO()):
                            posture = [int(v) for v in avatar.get_avatar_posture_time()]
                        posture_fail = 0
                    except Exception as e:
                        posture_fail += 1
                        if posture_fail == self.POSTURE_MAX_FAILS:
                            print(f"[bridge] SDK posture time unavailable ({e}); not requesting it "
                                  "anymore (frames are unaffected).", flush=True)
                self.sink.on_frame(Frame(seq=seq, t_bridge_ms=time.time() * 1000.0, pos=pos,
                                         rot=rot, posture_time=posture, source="mocapapi"))
                seq += 1
        finally:
            try:
                app.close()
            except Exception:
                pass


def make_source(cfg: BridgeConfig, sink: Sink) -> Source:
    return SimulatedSource(cfg, sink) if cfg.source == "simulated" else MocapApiSource(cfg, sink)
