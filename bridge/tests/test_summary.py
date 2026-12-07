"""summary.csv: time-weighted statistics per analysis window."""
import csv
import json
import math
import tempfile
import unittest
from pathlib import Path

from avatar_bridge.summary import COLUMNS, compute_summary, window_stats, write_summary


def write_trial(d: Path, frames, exp):
    """frames: (trial_elapsed_ms | None, orig_lean, mod_lean, applied)"""
    for name, idx in (("original_motion.csv", 1), ("modified_motion.csv", 2)):
        with open(d / name, "w", newline="", encoding="utf-8") as f:
            w = csv.writer(f)
            w.writerow(["frame_id", "trial_elapsed_ms", "trunk_forward_lean_deg", "applied_offset_deg"])
            for i, fr in enumerate(frames):
                w.writerow([i, "" if fr[0] is None else fr[0], fr[idx], fr[3]])
    (d / "metadata.json").write_text(json.dumps({"experiment": exp}), encoding="utf-8")


WINDOWS = [
    {"id": "pre_baseline_last_20s", "label": "Pre", "phase": "PRE_BASELINE", "start_ms": 0, "end_ms": 1000, "truncated": False},
    {"id": "baseline_last_30s", "label": "Base", "phase": "BASELINE", "start_ms": 1000, "end_ms": 2000, "truncated": False},
    {"id": "aftereffect_0_5s", "label": "After 0-5", "phase": "AFTEREFFECT", "start_ms": 3000, "end_ms": 4000, "truncated": False, "hideAnchor": {"startOffsetMs": 0, "endOffsetMs": 500}},
]
EXP = {"analysis_windows": WINDOWS, "reference_window_ids": {"pre_baseline": "pre_baseline_last_20s", "baseline": "baseline_last_30s"}}


class WindowStatsTests(unittest.TestCase):
    def test_time_weighted_not_sample_weighted(self):
        # 10 dense samples of value 0 in the first 100 ms, then 1 sample of 10 held for the remaining 900 ms
        t = [i * 10.0 for i in range(10)] + [100.0, 900.0, 1000.0]
        v = [0.0] * 10 + [10.0, 10.0, 10.0]
        s = window_stats(t, v, 0, 1000, max_gap=1000)
        self.assertAlmostEqual(s["mean"], 9.0, places=6)  # (100*0 + 900*10)/1000, a plain sample mean would give ~7.7
        self.assertAlmostEqual(s["coverage"], 1.0)

    def test_gaps_are_not_bridged_and_reduce_coverage(self):
        t = [0.0, 10.0, 20.0, 800.0, 810.0]
        v = [1.0, 1.0, 1.0, 5.0, 5.0]
        s = window_stats(t, v, 0, 1000)
        self.assertLess(s["coverage"], 0.05)
        self.assertEqual(s["count"], 5)
        self.assertAlmostEqual(s["mean"], (1.0 * 20 + 5.0 * 10) / 30)

    def test_sd_and_window_bounds_are_half_open(self):
        t = [float(i) for i in range(0, 101)]
        v = [0.0 if i < 50 else 2.0 for i in range(0, 101)]
        s = window_stats(t, v, 0, 100)
        self.assertAlmostEqual(s["mean"], 1.0, places=6)
        self.assertAlmostEqual(s["sd"], 1.0, places=6)
        self.assertEqual(s["count"], 100)  # the sample at t=100 belongs to the next window

    def test_empty_window(self):
        s = window_stats([0.0, 1.0], [1.0, 1.0], 5000, 6000)
        self.assertEqual((s["count"], s["mean"], s["coverage"]), (0, None, 0.0))


class WriteSummaryTests(unittest.TestCase):
    def test_summary_rows_changes_and_anchors(self):
        with tempfile.TemporaryDirectory() as tmp:
            d = Path(tmp)
            frames = []
            for ms in range(0, 4500, 10):
                orig = 5.0 if ms < 1000 else 8.0 if ms < 2000 else 11.0
                mod = orig + (2.0 if 3000 <= ms < 4000 else 0.0)
                frames.append((float(ms), orig, mod, 2.0 if 3000 <= ms < 4000 else 0.0))
            frames.insert(0, (None, 99.0, 99.0, 99.0))  # a row from before the trial started is ignored
            exp = dict(EXP, avatar_hide_rendered_trial_ms=3100.0)
            write_trial(d, frames, exp)
            res = write_summary(d, json.loads((d / "metadata.json").read_text()))
            self.assertTrue(res["ok"], res)
            rows = list(csv.DictReader(open(d / "summary.csv", encoding="utf-8")))
            self.assertEqual(list(rows[0].keys()), COLUMNS)
            by = {(r["window_id"], r["anchor"]): r for r in rows}
            pre, base = by[("pre_baseline_last_20s", "scheduled")], by[("baseline_last_30s", "scheduled")]
            self.assertAlmostEqual(float(pre["mean_original_trunk_forward_lean_deg"]), 5.0, places=3)
            self.assertAlmostEqual(float(base["mean_original_trunk_forward_lean_deg"]), 8.0, places=3)
            self.assertAlmostEqual(float(base["change_from_pre_baseline_deg"]), 3.0, places=3)
            self.assertAlmostEqual(float(base["change_from_baseline_deg"]), 0.0, places=3)
            self.assertGreater(float(base["data_coverage"]), 0.95)
            self.assertEqual(int(base["valid_frame_count"]), 100)
            after = by[("aftereffect_0_5s", "scheduled")]
            self.assertAlmostEqual(float(after["mean_original_trunk_forward_lean_deg"]), 11.0, places=3)
            self.assertAlmostEqual(float(after["change_from_pre_baseline_deg"]), 6.0, places=3)
            self.assertAlmostEqual(float(after["mean_modified_trunk_forward_lean_deg"]), 13.0, places=3)  # modified still carried the offset in this fake data
            self.assertAlmostEqual(float(after["mean_applied_offset_deg"]), 2.0, places=3)
            alt = by[("aftereffect_0_5s", "avatar_hide_rendered")]  # same window measured from the rendered hide time
            self.assertAlmostEqual(float(alt["start_ms"]), 3100.0)
            self.assertAlmostEqual(float(alt["end_ms"]), 3600.0)
            meta = json.loads((d / "metadata.json").read_text())
            self.assertEqual(meta["summary_file"], "summary.csv")
            self.assertFalse((d / "summary.csv.tmp").exists())
            # the recorded motion files are untouched
            self.assertEqual(len(list(csv.reader(open(d / "original_motion.csv")))), 1 + len(frames))

    def test_missing_windows_and_errors_do_not_raise(self):
        with tempfile.TemporaryDirectory() as tmp:
            d = Path(tmp)
            self.assertFalse(write_summary(d, {})["ok"])
            (d / "metadata.json").write_text("{}")
            res = write_summary(d, {"experiment": EXP})  # CSV files missing
            self.assertFalse(res["ok"])
            self.assertIn("summary_error", json.loads((d / "metadata.json").read_text()))

    def test_aborted_trial_gives_partial_coverage(self):
        with tempfile.TemporaryDirectory() as tmp:
            d = Path(tmp)
            frames = [(float(ms), 4.0, 4.0, 0.0) for ms in range(0, 1500, 10)]
            write_trial(d, frames, EXP)
            self.assertTrue(write_summary(d, {"experiment": EXP})["ok"])
            rows = {r["window_id"]: r for r in csv.DictReader(open(d / "summary.csv"))}
            self.assertAlmostEqual(float(rows["baseline_last_30s"]["data_coverage"]), 0.5, delta=0.02)
            self.assertEqual(rows["aftereffect_0_5s"]["mean_original_trunk_forward_lean_deg"], "")
            self.assertEqual(rows["aftereffect_0_5s"]["valid_frame_count"], "0")


if __name__ == "__main__":
    unittest.main()
