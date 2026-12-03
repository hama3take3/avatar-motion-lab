import argparse
import asyncio

from .config import load_config
from .server import Bridge


def main() -> None:
    p = argparse.ArgumentParser(prog="avatar_bridge", description="Axis Studio -> WebSocket bridge")
    p.add_argument("--simulated", action="store_true", help="use synthetic test data (no Axis Studio needed)")
    p.add_argument("--transport", choices=["udp", "tcp"])
    p.add_argument("--axis-ip")
    p.add_argument("--axis-port", type=int)
    p.add_argument("--bvh-rotation")
    p.add_argument("--bvh-transformation", choices=["default", "enable", "disable"])
    p.add_argument("--ws-port", type=int)
    p.add_argument("--ws-host")
    a = p.parse_args()
    cfg = load_config(overrides={
        "source": "simulated" if a.simulated else None, "transport": a.transport,
        "axis_ip": a.axis_ip, "axis_port": a.axis_port, "bvh_rotation": a.bvh_rotation, "bvh_transformation": a.bvh_transformation,
        "ws_port": a.ws_port, "ws_host": a.ws_host})
    try:
        asyncio.run(Bridge(cfg).serve())
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
