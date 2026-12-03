"""MocapApiSource against a FAKE wrapper (no hardware, no DLL)."""
import threading
import time
import types
import unittest

from avatar_bridge.config import BridgeConfig
from avatar_bridge.sources import MocapApiSource, Sink, build_hierarchy_from_avatar


class FakeJoint:
    def __init__(self, name, pos, rot_wxyz, children=()):
        self.name, self.pos, self.rot, self.children = name, pos, rot_wxyz, list(children)

    def get_name(self): return self.name
    def get_children(self): return self.children
    def get_local_position(self): return self.pos
    def get_local_rotation(self): return self.rot
    def get_default_local_position(self): return (0.0, -1.0, 0.0)


def make_tree():
    foot = FakeJoint("Foot", (0, -40, 0), (1, 0, 0, 0))
    leg = FakeJoint("Leg", (0, -40, 0), (1, 0, 0, 0), [foot])
    spine = FakeJoint("Spine", (None, 10, float("nan")), (0.0, 0.0, 0.0, 0.0))  # broken data
    hips = FakeJoint("Hips", (1, 2, 3), (0.5, 0.1, 0.2, 0.3), [leg, spine])
    return hips


class FakeAvatar:
    root = make_tree()

    def __init__(self, handle): self.handle = handle
    def get_root_joint(self): return self.root

    def get_joints(self):
        out, stack = [], [self.root]
        while stack:
            j = stack.pop(); out.append(j); stack.extend(j.children)
        return out

    def get_name(self): return "FakeAvatar"
    def get_avatar_posture_time(self): return (1, 2, 3, 4)


class NoPostureAvatar(FakeAvatar):
    calls = 0

    def get_avatar_posture_time(self):
        NoPostureAvatar.calls += 1
        print("get_avatar_posture_time err: 12")  # what the real wrapper does
        raise RuntimeError("Can not get avatar posture time: NoneMessage")


class FakeApp:
    batches = 0

    def __init__(self): self.opened = False; self.closed = False
    def set_settings(self, s): self.settings = s
    def open(self): self.opened = True
    def close(self): self.closed = True

    def poll_next_event(self):
        FakeApp.batches += 1
        if FakeApp.batches == 1:
            return []
        evt = lambda: types.SimpleNamespace(event_type="AvatarUpdated",
                                            event_data=types.SimpleNamespace(avatar_handle=7))
        return [evt(), evt(), evt()]  # 3 events queued -> only one frame must be built


class FakeSettings:
    last = None
    def __init__(self): FakeSettings.last = self
    def set_udp(self, port): self.udp = port
    def set_bvh_rotation(self, r): self.rot = r
    def set_bvh_transformation(self, v): self.trans = v


def fake_api():
    return types.SimpleNamespace(
        MCPApplication=FakeApp, MCPSettings=FakeSettings, MCPAvatar=FakeAvatar,
        MCPEventType=types.SimpleNamespace(AvatarUpdated="AvatarUpdated"),
        MCPBvhRotation=types.SimpleNamespace(XYZ="XYZ", YXZ="YXZ"))


class MocapApiSourceTests(unittest.TestCase):
    def test_hierarchy_from_sdk_tree(self):
        h = build_hierarchy_from_avatar(FakeAvatar(0))
        self.assertEqual(h.names, ["Hips", "Leg", "Foot", "Spine"])
        self.assertEqual(h.parents, [-1, 0, 1, 0])
        self.assertEqual(h.rest, [[0.0, -1.0, 0.0]] * 4)

    def test_frame_conversion_and_coalescing(self):
        FakeApp.batches = 0
        got = {"frames": [], "hier": [], "arrivals": 0, "opened": 0, "failed": [], "notes": {"rest": "stale"}}
        done = threading.Event()

        def on_frame(f):
            got["frames"].append(f); done.set()

        sink = Sink(on_hierarchy=got["hier"].append, on_frame=on_frame,
                    on_opened=lambda: got.__setitem__("opened", got["opened"] + 1),
                    on_failed=got["failed"].append,
                    on_arrivals=lambda n: got.__setitem__("arrivals", got["arrivals"] + n),
                    on_note=lambda k, m: got["notes"].__setitem__(k, m))
        src = MocapApiSource(BridgeConfig(), sink, api_module=fake_api())
        src.start()
        self.assertTrue(done.wait(3))
        src.stop()
        self.assertEqual(got["failed"], [])
        self.assertEqual(got["opened"], 1)
        self.assertEqual(len(got["hier"]), 1)
        f = got["frames"][0]
        self.assertEqual(f.source, "mocapapi")
        self.assertEqual(f.posture_time, [1, 2, 3, 4])
        names = got["hier"][0].names
        hips = names.index("Hips")
        self.assertEqual(f.pos[3 * hips:3 * hips + 3], [1.0, 2.0, 3.0])
        # wrapper gives (w,x,y,z)=(0.5,0.1,0.2,0.3); wire order must be x,y,z,w
        self.assertEqual(f.rot[4 * hips:4 * hips + 4], [0.1, 0.2, 0.3, 0.5])
        sp = names.index("Spine")
        self.assertEqual(f.pos[3 * sp:3 * sp + 3], [0.0, 10.0, 0.0])      # None/NaN cleaned
        self.assertEqual(f.rot[4 * sp:4 * sp + 4], [0.0, 0.0, 0.0, 1.0])  # zero quat -> identity
        self.assertGreaterEqual(got["arrivals"], 3)
        self.assertIsNone(got["notes"].get("rest"))      # positions fine -> default-position note cleared  # all 3 events counted as received

    def test_posture_time_failure_is_nonfatal_silenced_and_not_retried(self):
        import contextlib, io
        FakeApp.batches = 0
        NoPostureAvatar.calls = 0
        frames = []
        api = fake_api()
        api.MCPAvatar = NoPostureAvatar
        sink = Sink(lambda h: None, frames.append, lambda: None, lambda m: self.fail(m), lambda n: None)
        src = MocapApiSource(BridgeConfig(), sink, api_module=api)
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            src.start()
            deadline = time.time() + 3
            while len(frames) < 8 and time.time() < deadline:
                time.sleep(0.01)
            src.stop()
        self.assertGreaterEqual(len(frames), 8)
        self.assertTrue(all(f.posture_time is None for f in frames))
        self.assertEqual(NoPostureAvatar.calls, MocapApiSource.POSTURE_MAX_FAILS)  # stops asking
        self.assertNotIn("get_avatar_posture_time err", out.getvalue())          # wrapper spam suppressed

    def test_position_errors_are_reported_and_transformation_setting_applied(self):
        FakeApp.batches = 0
        class ErrJoint(FakeJoint):
            def get_local_position(self): return (None, None, None)  # wrapper behaviour on SDK error
        class ErrAvatar(FakeAvatar):
            root = ErrJoint("Hips", None, (1, 0, 0, 0), [ErrJoint("Spine", None, (1, 0, 0, 0))])
        api = fake_api(); api.MCPAvatar = ErrAvatar
        notes, frames = {}, []
        got = threading.Event()
        def on_frame(f): frames.append(f); got.set()
        sink = Sink(lambda h: None, on_frame, lambda: None, lambda m: self.fail(m), lambda n: None,
                    on_note=lambda k, m: notes.__setitem__(k, m))
        src = MocapApiSource(BridgeConfig(bvh_transformation="enable"), sink, api_module=api)
        src.start(); self.assertTrue(got.wait(3)); src.stop()
        self.assertEqual(FakeSettings.last.trans, 1)
        self.assertIn("2/2 joints", notes["positions"])
        self.assertIn("including the root", notes["positions"])
        self.assertTrue(all(v == 0.0 for v in frames[0].pos))

    def test_default_transformation_does_not_call_setter(self):
        FakeApp.batches = 0
        done = threading.Event()
        sink = Sink(lambda h: None, lambda f: done.set(), lambda: None, lambda m: self.fail(m), lambda n: None)
        src = MocapApiSource(BridgeConfig(), sink, api_module=fake_api())
        src.start(); self.assertTrue(done.wait(3)); src.stop()
        self.assertFalse(hasattr(FakeSettings.last, "trans"))

    def test_failure_is_reported(self):
        failed = []
        bad = types.SimpleNamespace(MCPApplication=lambda: (_ for _ in ()).throw(OSError("dll missing")))
        sink = Sink(lambda h: None, lambda f: None, lambda: None, failed.append, lambda n: None)
        src = MocapApiSource(BridgeConfig(), sink, api_module=bad)
        src.start(); time.sleep(0.3); src.stop()
        self.assertTrue(failed and "dll missing" in failed[0])


if __name__ == "__main__":
    unittest.main()
