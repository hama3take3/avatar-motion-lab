"""summary.csv: per-analysis-window statistics of a finished trial.

Runs AFTER the recording is closed, in its own thread, reading the CSV files that were written
(the recorded data is never modified). Means are time-weighted (sample-and-hold between frames,
gaps longer than MAX_GAP_MS are not bridged), so an uneven frame rate does not bias them and
missing data shows up as reduced coverage.
"""
from __future__ import annotations

import csv
import json
import math
import os
from pathlib import Path

MAX_GAP_MS = 250.0
COLUMNS = [
    "window_id", "window_label", "anchor", "phase", "start_ms", "end_ms", "truncated", "valid_frame_count", "data_coverage",
    "mean_original_trunk_forward_lean_deg", "sd_original_trunk_forward_lean_deg", "mean_modified_trunk_forward_lean_deg",
    "mean_applied_offset_deg", "change_from_pre_baseline_deg", "change_from_baseline_deg",
]


def _f(x: str) -> float:
    try:
        v = float(x)
        return v if math.isfinite(v) else math.nan
    except ValueError:
        return math.nan


def load_series(trial_dir: Path) -> tuple[list[float], list[float], list[float], list[float]]:
    """(trial_elapsed_ms, original lean, modified lean, applied offset) for every frame that belongs to the trial."""
    t: list[float] = []
    orig: list[float] = []
    mod: list[float] = []
    applied: list[float] = []
    with open(trial_dir / "original_motion.csv", newline="", encoding="utf-8") as fo, \
            open(trial_dir / "modified_motion.csv", newline="", encoding="utf-8") as fm:
        ro, rm = csv.reader(fo), csv.reader(fm)
        ho, hm = next(ro), next(rm)
        i_t, i_o, i_a = ho.index("trial_elapsed_ms"), ho.index("trunk_forward_lean_deg"), ho.index("applied_offset_deg")
        i_m = hm.index("trunk_forward_lean_deg")
        for a, b in zip(ro, rm):
            te = _f(a[i_t])
            if math.isnan(te):
                continue  # recorded outside the trial (manual part)
            t.append(te)
            orig.append(_f(a[i_o]))
            mod.append(_f(b[i_m]))
            applied.append(_f(a[i_a]))
    return t, orig, mod, applied


def window_stats(t: list[float], v: list[float], a: float, b: float, max_gap: float = MAX_GAP_MS) -> dict:
    """Time-weighted mean / SD of v over [a, b). Each sample is held until the next one; gaps > max_gap are skipped."""
    count = sum(1 for ti, vi in zip(t, v) if a <= ti < b and not math.isnan(vi))
    sw = sv = 0.0
    segs: list[tuple[float, float]] = []
    for i in range(len(t) - 1):
        if math.isnan(v[i]):
            continue
        gap = t[i + 1] - t[i]
        if gap > max_gap or gap <= 0:
            continue
        s, e = max(t[i], a), min(t[i + 1], b)
        if e > s:
            w = e - s
            sw += w
            sv += v[i] * w
            segs.append((v[i], w))
    if sw <= 0:
        return {"count": count, "mean": None, "sd": None, "coverage": 0.0}
    mean = sv / sw
    var = sum(w * (x - mean) ** 2 for x, w in segs) / sw
    return {"count": count, "mean": mean, "sd": math.sqrt(var), "coverage": sw / (b - a)}


def _fmt(x: float | None, d: int = 4) -> str:
    return "" if x is None or (isinstance(x, float) and math.isnan(x)) else f"{x:.{d}f}"


def compute_summary(t, orig, mod, applied, exp: dict) -> list[dict]:
    wins = exp.get("analysis_windows") or []
    refs = exp.get("reference_window_ids") or {}
    by_id = {w["id"]: w for w in wins}

    def ref_mean(key: str) -> float | None:
        w = by_id.get(refs.get(key, ""))
        return window_stats(t, orig, w["start_ms"], w["end_ms"])["mean"] if w else None

    pre, base = ref_mean("pre_baseline"), ref_mean("baseline")
    hide = exp.get("avatar_hide_rendered_trial_ms")
    rows: list[dict] = []

    def row(w: dict, anchor: str, a: float, b: float) -> dict:
        so, sm, sa = window_stats(t, orig, a, b), window_stats(t, mod, a, b), window_stats(t, applied, a, b)
        mo = so["mean"]
        return {
            "window_id": w["id"], "window_label": w["label"], "anchor": anchor, "phase": w.get("phase", ""), "start_ms": f"{a:.3f}", "end_ms": f"{b:.3f}",
            "truncated": "1" if w.get("truncated") else "0", "valid_frame_count": str(so["count"]), "data_coverage": _fmt(so["coverage"], 4),
            "mean_original_trunk_forward_lean_deg": _fmt(mo), "sd_original_trunk_forward_lean_deg": _fmt(so["sd"]),
            "mean_modified_trunk_forward_lean_deg": _fmt(sm["mean"]), "mean_applied_offset_deg": _fmt(sa["mean"]),
            "change_from_pre_baseline_deg": _fmt(None if mo is None or pre is None else mo - pre),
            "change_from_baseline_deg": _fmt(None if mo is None or base is None else mo - base),
        }

    for w in wins:
        rows.append(row(w, "scheduled", w["start_ms"], w["end_ms"]))
    if hide is not None:  # same windows measured from the moment the hidden state was actually rendered
        end_of_data = t[-1] if t else 0.0
        for w in wins:
            ha = w.get("hideAnchor")
            if ha:
                a, b = hide + ha["startOffsetMs"], hide + ha["endOffsetMs"]
                if a < end_of_data:  # clipped to the recorded data; never extended
                    rows.append(row(w, "avatar_hide_rendered", a, min(b, end_of_data)))
    return rows


def write_summary(trial_dir: Path, meta: dict) -> dict:
    """Create summary.csv next to the recording and note it in metadata.json. Returns {ok, rows, path|error}."""
    exp = meta.get("experiment") or {}
    if not exp.get("analysis_windows"):
        return {"ok": False, "error": "no analysis windows defined"}
    try:
        t, o, m, a = load_series(trial_dir)
        rows = compute_summary(t, o, m, a, exp)
        tmp = trial_dir / "summary.csv.tmp"
        with open(tmp, "w", newline="", encoding="utf-8") as f:
            w = csv.DictWriter(f, fieldnames=COLUMNS)
            w.writeheader()
            w.writerows(rows)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, trial_dir / "summary.csv")
        _update_metadata(trial_dir, {"summary_file": "summary.csv", "summary_rows": len(rows), "summary_error": None})
        return {"ok": True, "rows": len(rows), "path": str(trial_dir / "summary.csv")}
    except Exception as e:  # never raise into the server
        try:
            _update_metadata(trial_dir, {"summary_file": None, "summary_error": f"{type(e).__name__}: {e}"})
        except Exception:
            pass
        return {"ok": False, "error": f"{type(e).__name__}: {e}"}


def _update_metadata(trial_dir: Path, extra: dict) -> None:
    p = trial_dir / "metadata.json"
    meta = json.loads(p.read_text(encoding="utf-8"))
    meta.update(extra)
    tmp = trial_dir / "metadata.json.tmp"
    tmp.write_text(json.dumps(meta, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    os.replace(tmp, p)
