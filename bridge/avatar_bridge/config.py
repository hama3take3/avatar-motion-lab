"""Bridge configuration: config.default.json < config.local.json < CLI flags."""
from __future__ import annotations

import json
from dataclasses import asdict, dataclass, fields
from pathlib import Path

BRIDGE_DIR = Path(__file__).resolve().parent.parent
DEFAULT_PATH = BRIDGE_DIR / "config.default.json"
LOCAL_PATH = BRIDGE_DIR / "config.local.json"

SOURCES = ("mocapapi", "simulated")
TRANSPORTS = ("udp", "tcp")
TRANSFORMATIONS = ("default", "enable", "disable")  # default = do not call the SDK setter
ROTATIONS = ("XYZ", "XZY", "YXZ", "YZX", "ZXY", "ZYX")


@dataclass
class BridgeConfig:
    ws_host: str = "127.0.0.1"
    ws_port: int = 8765
    source: str = "mocapapi"
    transport: str = "udp"
    axis_ip: str = "127.0.0.1"
    axis_port: int = 7012
    bvh_rotation: str = "YXZ"
    bvh_transformation: str = "default"
    stall_ms: int = 1000
    no_data_hint_ms: int = 3000
    sim_fps: int = 60
    recordings_dir: str = "recordings"  # relative paths are resolved against the project root

    def validate(self) -> None:
        if self.source not in SOURCES:
            raise ValueError(f"source must be one of {SOURCES}, got {self.source!r}")
        if self.transport not in TRANSPORTS:
            raise ValueError(f"transport must be one of {TRANSPORTS}, got {self.transport!r}")
        if self.bvh_rotation not in ROTATIONS:
            raise ValueError(f"bvh_rotation must be one of {ROTATIONS}, got {self.bvh_rotation!r}")
        if self.bvh_transformation not in TRANSFORMATIONS:
            raise ValueError(f"bvh_transformation must be one of {TRANSFORMATIONS}, got {self.bvh_transformation!r}")
        for name in ("ws_port", "axis_port"):
            v = getattr(self, name)
            if not isinstance(v, int) or isinstance(v, bool) or not (1 <= v <= 65535):
                raise ValueError(f"{name} must be an integer in 1..65535, got {v!r}")
        if not isinstance(self.sim_fps, int) or not (1 <= self.sim_fps <= 240):
            raise ValueError("sim_fps must be an integer in 1..240")
        if not isinstance(self.recordings_dir, str) or not self.recordings_dir.strip():
            raise ValueError("recordings_dir must be a non-empty string")
        if not isinstance(self.axis_ip, str) or not self.axis_ip.strip():
            raise ValueError("axis_ip must be a non-empty string")

    def to_dict(self) -> dict:
        return asdict(self)

    def updated(self, changes: dict) -> "BridgeConfig":
        """Return a validated copy with known keys from ``changes`` applied."""
        known = {f.name for f in fields(self)}
        data = self.to_dict()
        data.update({k: v for k, v in changes.items() if k in known})
        cfg = BridgeConfig(**data)
        cfg.validate()
        return cfg


def _read(path: Path) -> dict:
    if not path.exists():
        return {}
    with path.open("r", encoding="utf-8") as f:
        data = json.load(f)
    if not isinstance(data, dict):
        raise ValueError(f"{path} must contain a JSON object")
    return data


def load_config(default_path: Path = DEFAULT_PATH, local_path: Path = LOCAL_PATH,
                overrides: dict | None = None) -> BridgeConfig:
    cfg = BridgeConfig().updated(_read(default_path))
    cfg = cfg.updated(_read(local_path))
    if overrides:
        cfg = cfg.updated({k: v for k, v in overrides.items() if v is not None})
    return cfg


def save_local(cfg: BridgeConfig, local_path: Path = LOCAL_PATH) -> None:
    with local_path.open("w", encoding="utf-8") as f:
        json.dump(cfg.to_dict(), f, indent=2)
        f.write("\n")
