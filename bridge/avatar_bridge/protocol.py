"""Wire protocol v1 (JSON text messages). See docs/PROTOCOL.md.

Frame arrays are flat and ordered like the hierarchy message:
  pos: [x0,y0,z0, x1,y1,z1, ...]      local position per joint (SDK units, unconverted)
  rot: [x0,y0,z0,w0, x1,y1,z1,w1,...] local unit quaternion per joint, order x,y,z,w
"""
from __future__ import annotations

import json
import math
from dataclasses import dataclass, field

from . import PROTOCOL_VERSION, __version__


@dataclass
class Hierarchy:
    names: list[str]
    parents: list[int]  # -1 for root; parent index < child index
    avatar_name: str = ""
    rest: list[list[float]] | None = None  # optional per-joint default local position (SDK units)

    def validate(self) -> None:
        if len(self.names) != len(self.parents) or not self.names:
            raise ValueError("hierarchy needs equally sized, non-empty names/parents")
        if len(set(self.names)) != len(self.names):
            raise ValueError("joint names must be unique")
        if self.rest is not None and (len(self.rest) != len(self.names) or any(len(r) != 3 for r in self.rest)):
            raise ValueError("rest must hold one [x,y,z] per joint")
        for i, p in enumerate(self.parents):
            if p != -1 and not (0 <= p < i):
                raise ValueError(f"parent of joint {i} must precede it (got {p})")

    def to_message(self) -> dict:
        joints = []
        for i, (n, p) in enumerate(zip(self.names, self.parents)):
            j = {"name": n, "parent": p}
            if self.rest is not None:
                j["rest"] = self.rest[i]
            joints.append(j)
        return {"type": "hierarchy", "avatarName": self.avatar_name, "joints": joints}


@dataclass
class Frame:
    seq: int
    t_bridge_ms: float            # wall clock (epoch ms) when the bridge built the frame
    pos: list[float]
    rot: list[float]
    posture_time: list[int] | None = None  # SDK avatar posture time [h, m, s, ms] if available
    source: str = "mocapapi"

    def to_message(self) -> dict:
        return {
            "type": "frame",
            "seq": self.seq,
            "tBridgeMs": self.t_bridge_ms,
            "postureTime": self.posture_time,
            "source": self.source,
            "pos": self.pos,
            "rot": self.rot,
        }


def clean_floats(values) -> list[float]:
    """Replace None/NaN/inf with 0.0 so JSON stays valid (strict parsers reject NaN)."""
    out = []
    for v in values:
        if v is None or not isinstance(v, (int, float)) or not math.isfinite(v):
            out.append(0.0)
        else:
            out.append(float(v))
    return out


def hello_message(source: str, config: dict) -> dict:
    return {"type": "hello", "protocol": PROTOCOL_VERSION, "bridge": __version__,
            "source": source, "config": config}


def dumps(msg: dict) -> str:
    return json.dumps(msg, separators=(",", ":"), allow_nan=False)
