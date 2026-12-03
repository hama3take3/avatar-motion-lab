"""WebSocket hub. Frames are 'latest wins': slow clients skip frames, nothing queues up."""
from __future__ import annotations

import asyncio
import json
import re
import time

import websockets

from . import __version__
from .config import BridgeConfig, save_local
from .protocol import Frame, Hierarchy, dumps, hello_message
from .sources import Sink, Source, make_source
from .tracker import Tracker

LOCAL_ORIGIN = re.compile(r"^https?://(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$")


class _Client:
    def __init__(self, ws):
        self.ws = ws
        self.control: list[str] = []
        self.event = asyncio.Event()
        self.sent_seq = -1


class Bridge:
    def __init__(self, cfg: BridgeConfig):
        self.cfg = cfg
        self.loop: asyncio.AbstractEventLoop | None = None
        self.clients: set[_Client] = set()
        self.tracker = Tracker(cfg.stall_ms, cfg.no_data_hint_ms)
        self.hierarchy: Hierarchy | None = None
        self.latest: Frame | None = None
        self.source: Source | None = None
        self.notes: dict[str, str] = {}

    # ---- called from the source thread ------------------------------------------------
    def _threadsafe(self, fn, *a):
        if self.loop and not self.loop.is_closed():
            self.loop.call_soon_threadsafe(fn, *a)

    def _make_sink(self) -> Sink:
        return Sink(
            on_hierarchy=lambda h: self._threadsafe(self._set_hierarchy, h),
            on_frame=lambda f: self._threadsafe(self._set_frame, f),
            on_opened=lambda: self._threadsafe(self._opened),
            on_failed=lambda m: self._threadsafe(self._failed, m),
            on_arrivals=lambda n: self._threadsafe(self._arrivals, n),
            on_note=lambda k, m: self._threadsafe(self._note, k, m),
        )

    # ---- loop-thread handlers -----------------------------------------------------------
    def _opened(self):
        self.tracker.opened(time.monotonic())
        self._broadcast_status()

    def _failed(self, msg: str):
        self.tracker.failed(msg)
        self._broadcast_status()

    def _note(self, key: str, msg: str | None):
        if msg is None:
            self.notes.pop(key, None)
        else:
            self.notes[key] = msg
        self._broadcast_status()

    def _arrivals(self, n: int):
        self.tracker.frame(time.monotonic(), n)

    def _set_hierarchy(self, h: Hierarchy):
        self.hierarchy = h
        for c in self.clients:
            c.control.append(dumps(h.to_message()))
            c.event.set()

    def _set_frame(self, f: Frame):
        self.latest = f
        for c in self.clients:
            c.event.set()

    def _ctx(self) -> dict:
        return {"transport": self.cfg.transport.upper(), "ip": self.cfg.axis_ip, "port": self.cfg.axis_port}

    def status_message(self) -> dict:
        snap = self.tracker.snapshot(time.monotonic(), self._ctx())
        return {"type": "status", "source": self.cfg.source, "config": self.cfg.to_dict(),
                "bridge": __version__, "clients": len(self.clients), "notes": list(self.notes.values()), **snap}

    def _broadcast_status(self):
        msg = dumps(self.status_message())
        for c in self.clients:
            c.control.append(msg)
            c.event.set()

    # ---- source lifecycle -----------------------------------------------------------------
    def start_source(self):
        self.stop_source()
        self.hierarchy, self.latest = None, None
        self.notes = {}
        self.tracker = Tracker(self.cfg.stall_ms, self.cfg.no_data_hint_ms)
        self.source = make_source(self.cfg, self._make_sink())
        self.source.start()

    def stop_source(self):
        if self.source:
            self.source.stop()
            self.source = None
        self.tracker.closed()

    # ---- websocket handling -----------------------------------------------------------------
    async def _sender(self, c: _Client):
        while True:
            await c.event.wait()
            c.event.clear()
            while c.control:
                await c.ws.send(c.control.pop(0))
            f = self.latest
            if f is not None and f.seq != c.sent_seq:
                c.sent_seq = f.seq
                await c.ws.send(dumps(f.to_message()))

    async def _handle_message(self, c: _Client, raw: str):
        try:
            msg = json.loads(raw)
            kind = msg.get("type")
            if kind == "configure":
                new = self.cfg.updated(msg.get("config", {}))
                self.cfg = new
                if msg.get("persist"):
                    save_local(new)
                self.start_source()
            elif kind == "connect":
                self.start_source()
            elif kind == "disconnect":
                self.stop_source()
            elif kind != "ping":
                raise ValueError(f"unknown message type {kind!r}")
            self._broadcast_status()
        except Exception as e:
            c.control.append(dumps({"type": "error", "message": f"{type(e).__name__}: {e}"}))
            c.event.set()

    async def handler(self, ws):
        c = _Client(ws)
        c.control.append(dumps(hello_message(self.cfg.source, self.cfg.to_dict())))
        c.control.append(dumps(self.status_message()))
        if self.hierarchy:
            c.control.append(dumps(self.hierarchy.to_message()))
        self.clients.add(c)
        c.event.set()
        sender = asyncio.create_task(self._sender(c))
        try:
            async for raw in ws:
                if isinstance(raw, str):
                    await self._handle_message(c, raw)
        finally:
            sender.cancel()
            self.clients.discard(c)

    async def _status_ticker(self):
        while True:
            await asyncio.sleep(0.5)
            self._broadcast_status()

    async def serve(self):
        self.loop = asyncio.get_running_loop()
        self.start_source()
        async with websockets.serve(self.handler, self.cfg.ws_host, self.cfg.ws_port,
                                    origins=[None, LOCAL_ORIGIN], compression=None,
                                    max_size=64 * 1024):
            print(f"[bridge] WebSocket ws://{self.cfg.ws_host}:{self.cfg.ws_port}  source={self.cfg.source}", flush=True)
            if self.cfg.source == "mocapapi":
                print(f"[bridge] Waiting for Axis Studio BVH broadcast on {self.cfg.transport.upper()} "
                      f"{self.cfg.axis_ip}:{self.cfg.axis_port}", flush=True)
            else:
                print("[bridge] SIMULATED source: synthetic test data, NOT from Axis Studio", flush=True)
            ticker = asyncio.create_task(self._status_ticker())
            try:
                await asyncio.Future()
            finally:
                ticker.cancel()
                self.stop_source()
