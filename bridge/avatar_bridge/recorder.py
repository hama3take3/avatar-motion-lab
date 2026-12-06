"""Recording service: streams CSV text sent by the browser to files on the local disk.

Design goals (research data must survive and must never be overwritten):
  * the browser formats rows and sends small batches; this module only appends text, on its own
    writer thread, so the SDK polling thread and the asyncio loop are never blocked by disk I/O
  * files are opened with exclusive creation ("x"): an existing file is never overwritten
  * data is flushed every `flush_interval` seconds and fsync'ed every `fsync_interval` seconds, so
    after a crash at most the last second of rows can be lost
  * on a write error (disk full, device gone, ...) the error is stored and reported in the status,
    further rows are counted as dropped, nothing raises into the caller
  * metadata.json is written at the start (completed=false) and rewritten atomically at the end
"""
from __future__ import annotations

import json
import os
import queue
import re
import shutil
import subprocess
import sys
import threading
import time
from datetime import datetime, timezone
from pathlib import Path

PROJECT_ROOT = Path(__file__).resolve().parent.parent.parent
MIN_FREE_BYTES = 50 * 1024 * 1024       # refuse to start below this
WARN_FREE_BYTES = 500 * 1024 * 1024     # warn below this while recording
ALLOWED_FILES = ("original_motion.csv", "modified_motion.csv", "events.csv", "presentation_frames.csv")
_SAFE = re.compile(r"[^A-Za-z0-9._-]+")


class RecorderError(Exception):
    pass


def safe_name(value: object, default: str) -> str:
    """Make a user-supplied identifier safe to use as a single path component (no traversal)."""
    s = _SAFE.sub("_", str(value or "").strip()).strip("._")[:64]
    return s or default


def resolve_root(root: str | None, default: str) -> Path:
    p = Path(root.strip() if root and root.strip() else default).expanduser()
    return p if p.is_absolute() else (PROJECT_ROOT / p)


def git_commit() -> str | None:
    try:
        r = subprocess.run(["git", "rev-parse", "--short", "HEAD"], cwd=PROJECT_ROOT, capture_output=True,
                           text=True, timeout=3)
        return r.stdout.strip() or None if r.returncode == 0 else None
    except Exception:
        return None


def app_version() -> str | None:
    try:
        return json.loads((PROJECT_ROOT / "package.json").read_text(encoding="utf-8")).get("version")
    except Exception:
        return None


def open_folder(path: Path) -> None:
    """Show a folder in the OS file manager (local PC)."""
    if sys.platform.startswith("win"):
        os.startfile(str(path))  # type: ignore[attr-defined]  # noqa: S606
    elif sys.platform == "darwin":
        subprocess.Popen(["open", str(path)])
    else:
        subprocess.Popen(["xdg-open", str(path)], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def _utc_iso(t: float | None = None) -> str:
    return datetime.fromtimestamp(time.time() if t is None else t, timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


class Recording:
    def __init__(self, root: Path, participant: str, session: str, trial: str, files: dict[str, str],
                 metadata: dict, flush_interval: float = 0.5, fsync_interval: float = 2.0,
                 now: float | None = None):
        for name in files:
            if name not in ALLOWED_FILES:
                raise RecorderError(f"unsupported file name {name!r}")
        if not files:
            raise RecorderError("no files requested")
        t = time.time() if now is None else now
        self.started_at = t
        self.participant = safe_name(participant, "P000")
        self.session = safe_name(session, "Session01")
        self.trial = safe_name(trial, "Trial01")
        stamp = datetime.fromtimestamp(t).strftime("%Y%m%d_%H%M%S")  # local time, as in the folder example
        self.root = root
        self.dir = root / self.participant / self.session / f"{self.trial}_{stamp}"

        probe = root
        while not probe.exists() and probe.parent != probe:
            probe = probe.parent
        try:
            free = shutil.disk_usage(probe).free
        except OSError as e:
            raise RecorderError(f"cannot check free disk space: {e}") from e
        if free < MIN_FREE_BYTES:
            raise RecorderError(f"insufficient free disk space ({free // (1024 * 1024)} MB free, need >= {MIN_FREE_BYTES // (1024 * 1024)} MB)")
        try:
            self.dir.mkdir(parents=True, exist_ok=False)  # never reuse an existing recording folder
        except FileExistsError as e:
            raise RecorderError(f"recording folder already exists, not overwriting: {self.dir}") from e
        except OSError as e:
            raise RecorderError(f"cannot create {self.dir}: {e}") from e

        self._files: dict[str, object] = {}
        self.rows: dict[str, int] = {n: 0 for n in files}
        self.bytes: dict[str, int] = {n: 0 for n in files}
        self.dropped_rows = 0
        self.error: str | None = None
        self.warnings: list[str] = []
        self.free_bytes: int | None = free
        self.closed = False
        self.last_write_ts: float | None = None
        self._meta = dict(metadata)
        self._lock = threading.Lock()
        self._q: queue.Queue = queue.Queue()
        self.queued_bytes = 0
        self._flush_interval = flush_interval
        self._fsync_interval = fsync_interval
        try:
            for name, header in files.items():
                f = open(self.dir / name, "x", encoding="utf-8", newline="")  # "x": fail if it exists
                self._files[name] = f
                f.write(header.rstrip("\r\n") + "\n")
                f.flush()
                self.bytes[name] = len(header.encode("utf-8")) + 1
            self._write_metadata({"status": "recording", "completed": False})
        except OSError as e:
            self._close_files()
            raise RecorderError(f"cannot create recording files: {e}") from e
        self._thread = threading.Thread(target=self._run, name="recorder", daemon=True)
        self._thread.start()

    # ---- producer side (asyncio thread) ---------------------------------------------------
    def write(self, name: str, text: str) -> None:
        if name not in self.rows:
            raise RecorderError(f"file {name!r} is not part of this recording")
        if not text:
            return
        with self._lock:
            if self.closed:
                raise RecorderError("recording already stopped")
            self.queued_bytes += len(text)
        self._q.put((name, text))

    def snapshot(self) -> dict:
        with self._lock:
            return {
                "active": not self.closed,
                "path": str(self.dir),
                "root": str(self.root),
                "files": {n: {"rows": self.rows[n], "bytes": self.bytes[n]} for n in self.rows},
                "queued_bytes": self.queued_bytes,
                "dropped_rows": self.dropped_rows,
                "error": self.error,
                "warnings": list(self.warnings),
                "free_bytes": self.free_bytes,
                "elapsed_s": round(time.time() - self.started_at, 3),
                "last_write_age_s": None if self.last_write_ts is None else round(time.time() - self.last_write_ts, 3),
            }

    def stop(self, final: dict | None = None, completed: bool = True, reason: str = "stopped_by_user") -> dict:
        with self._lock:
            if self.closed:
                return self._meta
            self.closed = True
        self._q.put(None)
        self._thread.join(timeout=15)
        self._close_files()
        ended = time.time()
        extra = dict(final or {})
        extra.update({
            "status": "completed" if completed and not self.error else ("completed_with_errors" if completed else "interrupted"),
            "completed": bool(completed and not self.error),
            "end_reason": reason,
            "recording_end_utc": _utc_iso(ended),
            "duration_s": round(ended - self.started_at, 3),
            "rows_written": dict(self.rows),
            "bytes_written": dict(self.bytes),
            "dropped_rows": self.dropped_rows,
            "write_error": self.error,
            "write_warnings": list(self.warnings),
        })
        try:
            self._write_metadata(extra)
        except OSError as e:
            self.error = self.error or f"metadata.json: {e}"
        return self._meta

    # ---- writer thread ---------------------------------------------------------------------
    def _run(self) -> None:
        last_flush = last_sync = last_space = time.monotonic()
        while True:
            try:
                item = self._q.get(timeout=self._flush_interval)
            except queue.Empty:
                item = False
            if item is None:
                break
            if item:
                name, text = item
                self._append(name, text)
            now = time.monotonic()
            if now - last_flush >= self._flush_interval:
                self._flush(False)
                last_flush = now
            if now - last_sync >= self._fsync_interval:
                self._flush(True)
                last_sync = now
            if now - last_space >= 2.0:
                self._check_space()
                last_space = now
        self._flush(True)

    def _append(self, name: str, text: str) -> None:
        n_rows = text.count("\n")
        with self._lock:
            self.queued_bytes = max(0, self.queued_bytes - len(text))
            broken = self.error is not None
        if broken:
            with self._lock:
                self.dropped_rows += n_rows
            return
        try:
            f = self._files[name]
            f.write(text)  # type: ignore[attr-defined]
            with self._lock:
                self.rows[name] += n_rows
                self.bytes[name] += len(text.encode("utf-8"))
                self.last_write_ts = time.time()
        except OSError as e:  # ENOSPC, EIO, ...
            with self._lock:
                self.error = f"{type(e).__name__}: {e}"
                self.dropped_rows += n_rows

    def _flush(self, sync: bool) -> None:
        if self.error:
            return
        try:
            for f in self._files.values():
                f.flush()  # type: ignore[attr-defined]
                if sync:
                    os.fsync(f.fileno())  # type: ignore[attr-defined]
        except OSError as e:
            with self._lock:
                self.error = f"{type(e).__name__}: {e}"

    def _check_space(self) -> None:
        try:
            free = shutil.disk_usage(self.dir).free
        except OSError:
            return
        with self._lock:
            self.free_bytes = free
            self.warnings = [f"low disk space: {free // (1024 * 1024)} MB free"] if free < WARN_FREE_BYTES else []

    # ---- helpers -----------------------------------------------------------------------------
    def _close_files(self) -> None:
        for f in self._files.values():
            try:
                f.flush()  # type: ignore[attr-defined]
                os.fsync(f.fileno())  # type: ignore[attr-defined]
            except OSError:
                pass
            try:
                f.close()  # type: ignore[attr-defined]
            except OSError:
                pass
        self._files = {}

    def _write_metadata(self, extra: dict) -> None:
        self._meta.update(extra)
        meta = dict(self._meta)
        meta.setdefault("recording_start_utc", _utc_iso(self.started_at))
        tmp = self.dir / "metadata.json.tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(meta, f, indent=2, ensure_ascii=False)
            f.write("\n")
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, self.dir / "metadata.json")
        self._meta = meta


def start_recording(msg: dict, default_root: str) -> Recording:
    """Create a Recording from a ``rec_start`` message (validated)."""
    files = msg.get("files")
    if not isinstance(files, dict) or not all(isinstance(k, str) and isinstance(v, str) for k, v in files.items()):
        raise RecorderError("rec_start.files must map file name -> CSV header line")
    meta = msg.get("metadata") if isinstance(msg.get("metadata"), dict) else {}
    root = resolve_root(msg.get("root"), default_root)
    meta = dict(meta)
    now = time.time()
    rec = Recording(root, msg.get("participant", ""), msg.get("session", ""), msg.get("trial", ""), files, meta, now=now)
    rec._write_metadata({
        "participant_id": msg.get("participant", ""), "session_id": msg.get("session", ""),
        "trial_id": msg.get("trial", ""), "condition": msg.get("condition", ""), "notes": msg.get("notes", ""),
        "recording_start_utc": _utc_iso(now), "recording_folder": str(rec.dir),
        "app_version": app_version(), "git_commit": git_commit(),
        "files": list(files),
    })
    return rec
