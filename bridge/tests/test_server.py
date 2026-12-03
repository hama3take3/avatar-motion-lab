"""End-to-end: simulated source -> WebSocket server -> client."""
import asyncio
import json
import unittest

import websockets

from avatar_bridge.config import BridgeConfig
from avatar_bridge.server import Bridge


class ServerTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.cfg = BridgeConfig(source="simulated", ws_port=18765, sim_fps=120)
        self.bridge = Bridge(self.cfg)
        self.task = asyncio.create_task(self.bridge.serve())
        await asyncio.sleep(0.4)

    async def asyncTearDown(self):
        self.task.cancel()
        try:
            await self.task
        except BaseException:
            pass

    async def collect(self, ws, seconds):
        out = []
        end = asyncio.get_event_loop().time() + seconds
        while asyncio.get_event_loop().time() < end:
            try:
                out.append(json.loads(await asyncio.wait_for(ws.recv(), 0.5)))
            except asyncio.TimeoutError:
                break
        return out

    async def test_messages_and_labels(self):
        async with websockets.connect("ws://127.0.0.1:18765") as ws:
            msgs = await self.collect(ws, 0.8)
        types_ = {m["type"] for m in msgs}
        self.assertTrue({"hello", "status", "hierarchy", "frame"} <= types_)
        frames = [m for m in msgs if m["type"] == "frame"]
        self.assertTrue(all(f["source"] == "simulated" for f in frames))
        seqs = [f["seq"] for f in frames]
        self.assertEqual(seqs, sorted(set(seqs)))

    async def test_slow_client_gets_latest_only(self):
        """A client whose send() is slow must skip frames, never queue them."""
        from avatar_bridge.protocol import Frame
        from avatar_bridge.server import _Client

        sent = []

        class SlowWs:
            async def send(self, data):
                await asyncio.sleep(0.05)
                sent.append(json.loads(data))

        b = Bridge(BridgeConfig(source="simulated"))
        c = _Client(SlowWs())
        b.clients.add(c)
        task = asyncio.create_task(b._sender(c))
        for seq in range(200):  # producer far faster than the consumer
            b._set_frame(Frame(seq, 0.0, [0.0], [0.0, 0.0, 0.0, 1.0]))
            await asyncio.sleep(0.002)
        await asyncio.sleep(0.2)
        task.cancel()
        seqs = [m["seq"] for m in sent if m["type"] == "frame"]
        self.assertLess(len(seqs), 40)          # ~20 sends/s possible, not 200
        self.assertEqual(seqs, sorted(seqs))
        self.assertGreaterEqual(seqs[-1], 190)  # last one sent is (nearly) the newest

    async def test_configure_rejects_bad_values(self):
        async with websockets.connect("ws://127.0.0.1:18765") as ws:
            await ws.send(json.dumps({"type": "configure", "config": {"axis_port": 99999}}))
            msgs = await self.collect(ws, 0.8)
        self.assertTrue(any(m["type"] == "error" and "axis_port" in m["message"] for m in msgs))

    async def test_foreign_origin_rejected(self):
        with self.assertRaises(Exception):
            async with websockets.connect("ws://127.0.0.1:18765", origin="http://evil.example") as ws:
                await ws.recv()


if __name__ == "__main__":
    unittest.main()
