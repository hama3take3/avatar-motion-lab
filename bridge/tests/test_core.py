import json
import unittest

from avatar_bridge.config import BridgeConfig, load_config
from avatar_bridge.protocol import Hierarchy, clean_floats, dumps
from avatar_bridge.sources import sim_frame, sim_hierarchy
from avatar_bridge.tools import FIXTURE, build_fixture
from avatar_bridge.tracker import Tracker


class TrackerTests(unittest.TestCase):
    def ctx(self):
        return {"transport": "UDP", "ip": "127.0.0.1", "port": 7012}

    def test_idle_never_reports_connected(self):
        t = Tracker()
        self.assertEqual(t.snapshot(0, self.ctx())["state"], "idle")

    def test_listening_has_no_connected_state_without_data(self):
        t = Tracker(stall_ms=1000, no_data_hint_ms=3000)
        t.opened(0.0)
        self.assertEqual(t.snapshot(1.0, self.ctx())["state"], "listening")
        self.assertEqual(t.snapshot(1.0, self.ctx())["hint"], "")
        s = t.snapshot(3.5, self.ctx())
        self.assertEqual(s["state"], "listening")
        self.assertIn("UDP 127.0.0.1:7012", s["hint"])

    def test_receiving_then_stalled(self):
        t = Tracker(stall_ms=1000)
        t.opened(0.0)
        t.frame(1.0)
        self.assertEqual(t.snapshot(1.5, self.ctx())["state"], "receiving")
        s = t.snapshot(2.5, self.ctx())
        self.assertEqual(s["state"], "stalled")
        self.assertTrue(s["hint"])

    def test_fps_counts_last_second(self):
        t = Tracker()
        t.opened(0.0)
        for i in range(30):
            t.frame(i / 60.0)
        self.assertEqual(t.snapshot(0.5, self.ctx())["bridgeFps"], 30.0)
        self.assertEqual(t.snapshot(5.0, self.ctx())["bridgeFps"], 0.0)

    def test_failed(self):
        t = Tracker()
        t.failed("boom")
        s = t.snapshot(0, self.ctx())
        self.assertEqual((s["state"], s["message"]), ("error", "boom"))


class ProtocolTests(unittest.TestCase):
    def test_clean_floats(self):
        self.assertEqual(clean_floats([1, None, float("nan"), float("inf"), 2.5]), [1.0, 0.0, 0.0, 0.0, 2.5])

    def test_hierarchy_validation(self):
        Hierarchy(["a", "b"], [-1, 0]).validate()
        with self.assertRaises(ValueError):
            Hierarchy(["a", "b"], [1, -1]).validate()  # parent after child
        with self.assertRaises(ValueError):
            Hierarchy(["a", "a"], [-1, 0]).validate()  # duplicate names

    def test_sim_frame_shape_and_unit_quaternions(self):
        h = sim_hierarchy()
        h.validate()
        f = sim_frame(3, 0.5, 0.0)
        self.assertEqual(len(f.pos), 3 * len(h.names))
        self.assertEqual(len(f.rot), 4 * len(h.names))
        for i in range(len(h.names)):
            q = f.rot[4 * i:4 * i + 4]
            self.assertAlmostEqual(sum(v * v for v in q), 1.0, places=6)
        json.loads(dumps(f.to_message()))  # strict JSON (no NaN)
        self.assertEqual(f.source, "simulated")

    def test_fixture_in_sync(self):
        on_disk = json.loads(FIXTURE.read_text(encoding="utf-8"))
        regenerated = json.loads(dumps(build_fixture()))
        self.assertEqual(on_disk, regenerated, "run: python -m avatar_bridge.tools")


class ConfigTests(unittest.TestCase):
    def test_validation(self):
        with self.assertRaises(ValueError):
            BridgeConfig().updated({"axis_port": 70000})
        with self.assertRaises(ValueError):
            BridgeConfig().updated({"transport": "carrier-pigeon"})
        self.assertEqual(BridgeConfig().updated({"axis_port": 7001, "bogus": 1}).axis_port, 7001)

    def test_layering(self):
        import tempfile, pathlib
        d = pathlib.Path(tempfile.mkdtemp())
        (d / "d.json").write_text('{"axis_port": 7001}')
        (d / "l.json").write_text('{"axis_port": 7002, "transport": "tcp"}')
        c = load_config(d / "d.json", d / "l.json", {"axis_port": 7003, "transport": None})
        self.assertEqual((c.axis_port, c.transport), (7003, "tcp"))


if __name__ == "__main__":
    unittest.main()
