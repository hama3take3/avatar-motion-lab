"""Recording service: files, never-overwrite, flushing, error handling, server integration."""
import asyncio
import csv
import json
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

import websockets

from avatar_bridge import recorder
from avatar_bridge.config import BridgeConfig
from avatar_bridge.recorder import RecorderError, Recording, safe_name
from avatar_bridge.server import Bridge

FILES = {"original_motion.csv": "frame_id,a", "modified_motion.csv": "frame_id,a", "events.csv": "event_id,label"}


def make(root, **kw):
    return Recording(Path(root), "P001", "Session01", "Trial01", FILES, {"x": 1}, flush_interval=0.05, fsync_interval=0.1, **kw)


class RecordingTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = self.tmp.name

    def tearDown(self):
        self.tmp.cleanup()

    def test_folder_layout_headers_rows_and_metadata(self):
        r = make(self.root)
        self.assertRegex(str(r.dir.relative_to(self.root)), r"^P001/Session01/Trial01_\d{8}_\d{6}$")
        for i in range(5):
            r.write("original_motion.csv", f"{i},1\n")
        r.write("events.csv", "1,start\n")
        meta = r.stop({"frames_recorded": 5}, True, "stopped_by_user")
        rows = list(csv.reader(open(r.dir / "original_motion.csv", encoding="utf-8")))
        self.assertEqual(rows[0], ["frame_id", "a"])
        self.assertEqual(len(rows), 6)
        self.assertEqual(list(csv.reader(open(r.dir / "events.csv")))[1], ["1", "start"])
        m = json.loads((r.dir / "metadata.json").read_text(encoding="utf-8"))
        self.assertTrue(m["completed"])
        self.assertEqual(m["status"], "completed")
        self.assertEqual(m["rows_written"]["original_motion.csv"], 5)
        self.assertEqual(m["frames_recorded"], 5)
        self.assertIn("recording_end_utc", m)
        self.assertFalse((r.dir / "metadata.json.tmp").exists())
        self.assertEqual(meta["completed"], True)

    def test_never_overwrites_an_existing_recording(self):
        r = make(self.root, now=1_800_000_000)
        r.stop()
        with self.assertRaises(RecorderError) as cm:
            make(self.root, now=1_800_000_000)  # same participant/session/trial/second
        self.assertIn("already exists", str(cm.exception))
        # the first recording's files are untouched
        self.assertTrue((r.dir / "original_motion.csv").exists())

    def test_exclusive_file_creation(self):
        r = make(self.root, now=1_800_000_100)
        r.stop()
        # Even if someone pre-creates a file in a fresh folder, "x" mode refuses to truncate it.
        d = Path(self.root) / "P9" / "S" / "T_x"
        d.mkdir(parents=True)
        (d / "events.csv").write_text("keep me")
        with self.assertRaises(FileExistsError):
            open(d / "events.csv", "x")

    def test_identifiers_cannot_escape_the_root(self):
        self.assertEqual(safe_name("../../etc/passwd", "d"), "etc_passwd")
        self.assertEqual(safe_name("", "P000"), "P000")
        self.assertEqual(safe_name("..", "d"), "d")
        r = Recording(Path(self.root), "../../evil", "a/b", "c\\d", FILES, {})
        r.stop()
        self.assertTrue(str(r.dir.resolve()).startswith(str(Path(self.root).resolve())))

    def test_periodic_flush_without_stop(self):
        r = make(self.root)
        r.write("original_motion.csv", "1,1\n2,2\n")
        time.sleep(0.4)  # crash simulation: no stop() call, data must already be on disk
        text = (r.dir / "original_motion.csv").read_text()
        self.assertIn("2,2", text)
        self.assertEqual(json.loads((r.dir / "metadata.json").read_text())["completed"], False)
        r.stop(completed=False, reason="client_disconnected")
        m = json.loads((r.dir / "metadata.json").read_text())
        self.assertFalse(m["completed"])
        self.assertEqual(m["status"], "interrupted")
        self.assertEqual(m["end_reason"], "client_disconnected")

    def test_write_error_is_detected_and_reported(self):
        r = make(self.root)
        r.write("original_motion.csv", "1,1\n")
        time.sleep(0.2)

        class Broken:
            def write(self, _):
                raise OSError(28, "No space left on device")

            def flush(self):
                pass

            def fileno(self):
                raise OSError("x")

            def close(self):
                pass

        r._files["original_motion.csv"] = Broken()
        r.write("original_motion.csv", "2,2\n3,3\n")
        time.sleep(0.3)
        snap = r.snapshot()
        self.assertIn("No space left", snap["error"])
        r.write("modified_motion.csv", "9,9\n")  # later rows are dropped and counted, not raised
        time.sleep(0.2)
        self.assertGreaterEqual(r.snapshot()["dropped_rows"], 3)
        meta = r.stop()
        self.assertFalse(meta["completed"])
        self.assertEqual(meta["status"], "completed_with_errors")
        self.assertIn("No space left", meta["write_error"])

    def test_refuses_to_start_when_the_disk_is_full(self):
        with mock.patch.object(recorder.shutil, "disk_usage", return_value=mock.Mock(free=1024)):
            with self.assertRaises(RecorderError) as cm:
                make(self.root)
        self.assertIn("insufficient free disk space", str(cm.exception))

    def test_unknown_file_and_write_after_stop(self):
        r = make(self.root)
        with self.assertRaises(RecorderError):
            r.write("passwd", "x\n")
        r.stop()
        with self.assertRaises(RecorderError):
            r.write("events.csv", "late\n")
        with self.assertRaises(RecorderError):
            Recording(Path(self.root), "P", "S", "T", {"../x.csv": "h"}, {})

    def test_many_rows_stay_bounded_in_memory(self):
        r = make(self.root)
        line = "1," + "x" * 200 + "\n"
        for _ in range(20000):
            r.write("original_motion.csv", line)
        time.sleep(0.6)
        self.assertLess(r.snapshot()["queued_bytes"], 1_000_000)  # writer keeps up: nothing piles up
        r.stop()
        self.assertEqual(r.rows["original_motion.csv"], 20000)


class ServerRecordingTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.bridge = Bridge(BridgeConfig(source="simulated", ws_port=18777, sim_fps=60, recordings_dir=self.tmp.name))
        self.task = asyncio.create_task(self.bridge.serve())
        await asyncio.sleep(0.4)

    async def asyncTearDown(self):
        self.task.cancel()
        try:
            await self.task
        except BaseException:
            pass
        self.tmp.cleanup()

    async def until(self, ws, kind, timeout=3):
        end = asyncio.get_event_loop().time() + timeout
        while asyncio.get_event_loop().time() < end:
            m = json.loads(await asyncio.wait_for(ws.recv(), timeout))
            if m["type"] == kind:
                return m
        self.fail(f"no {kind}")

    async def test_start_data_stop_over_websocket(self):
        async with websockets.connect("ws://127.0.0.1:18777") as ws:
            await ws.send(json.dumps({"type": "rec_start", "participant": "P001", "session": "S1", "trial": "T1", "condition": "c",
                                      "notes": "n", "files": FILES, "metadata": {"skeleton": ["Hips"]}}))
            started = await self.until(ws, "rec_started")
            self.assertTrue(started["ok"], started)
            # second start is refused
            await ws.send(json.dumps({"type": "rec_start", "files": FILES}))
            self.assertFalse((await self.until(ws, "rec_started"))["ok"])
            big = "".join(f"{i},v\n" for i in range(5000))  # > 64 KB: the old size limit would have closed the socket
            await ws.send(json.dumps({"type": "rec_data", "file": "original_motion.csv", "text": big}))
            await ws.send(json.dumps({"type": "rec_data", "file": "events.csv", "text": "1,hello\n"}))
            await asyncio.sleep(0.8)
            st = None
            for _ in range(80):  # drain: the newest status is the one that counts
                m = json.loads(await asyncio.wait_for(ws.recv(), 2))
                if m["type"] == "status" and m["recording"].get("files", {}).get("original_motion.csv", {}).get("rows") == 5000:
                    st = m["recording"]
                    break
            self.assertIsNotNone(st, "status never reported 5000 rows")
            self.assertTrue(st["active"])
            self.assertEqual(st["files"]["original_motion.csv"]["rows"], 5000)
            await ws.send(json.dumps({"type": "rec_stop", "final": {"frames_recorded": 5000}, "completed": True}))
            stopped = await self.until(ws, "rec_stopped")
            self.assertTrue(stopped["ok"] and stopped["completed"])
        d = Path(stopped["path"])
        meta = json.loads((d / "metadata.json").read_text(encoding="utf-8"))
        self.assertEqual(meta["participant_id"], "P001")
        self.assertEqual(meta["condition"], "c")
        self.assertEqual(meta["skeleton"], ["Hips"])
        self.assertTrue(meta["completed"])
        self.assertIn("git_commit", meta)
        self.assertEqual(len((d / "original_motion.csv").read_text().splitlines()), 5001)

    async def test_client_disconnect_finalises_the_recording_as_interrupted(self):
        async with websockets.connect("ws://127.0.0.1:18777") as ws:
            await ws.send(json.dumps({"type": "rec_start", "participant": "P2", "files": FILES}))
            started = await self.until(ws, "rec_started")
            await ws.send(json.dumps({"type": "rec_data", "file": "events.csv", "text": "1,x\n"}))
            await asyncio.sleep(0.2)
        await asyncio.sleep(0.5)
        meta = json.loads((Path(started["path"]) / "metadata.json").read_text())
        self.assertFalse(meta["completed"])
        self.assertEqual(meta["end_reason"], "client_disconnected")
        self.assertIsNone(self.bridge.recording)
        self.assertIn("1,x", (Path(started["path"]) / "events.csv").read_text())


if __name__ == "__main__":
    unittest.main()
