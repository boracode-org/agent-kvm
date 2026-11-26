#!/usr/bin/env python3
"""The statistics of the fine-tune and weight-edit experiment, exactly as preregistered (docs/experiments/2026-11-26-finetune-and-weight-edit).

    python3 -m scripts.ui_eval.experiment_stats TRUTH BASE.json ARM.json [--noise B0b.json B0c.json] [--target 0.7] [--share 0.7]

Primary metric: recall at precision >= TARGET, read off the confidence sweep by linear interpolation. The comparison is a paired
bootstrap over APPS (a resample draws apps with replacement and takes all of each app's frames), so one app that looks alike in
many frames cannot make a difference look bigger than it is. An arm beats the baseline only when the 95 percent interval of the
difference is above zero AND the difference exceeds the noise floor, the largest gap between repeats of the baseline.
"""
from __future__ import annotations

import argparse
import json
import random
import sys
from pathlib import Path
from typing import Any

from scripts.ui_eval import app_groups, score_boxes

THRESHOLDS = [round(0.05 * i, 2) for i in range(1, 20)]


def recall_at_precision(rows: list[dict[str, Any]], target: float) -> float:
    """Highest recall reachable with precision >= target; linear interpolation between the two sweep points that straddle it. 0.0 when never reached."""
    ordered = sorted(rows, key=lambda r: r["threshold"])
    if ordered and all(r["precision"] >= target for r in ordered):
        return max(r["recall"] for r in ordered)
    best = 0.0
    for lo, hi in zip(ordered, ordered[1:]):
        if lo["precision"] < target <= hi["precision"]:
            span = hi["precision"] - lo["precision"]
            frac = (target - lo["precision"]) / span if span else 0.0
            best = max(best, lo["recall"] + frac * (hi["recall"] - lo["recall"]))
        elif lo["precision"] >= target:
            best = max(best, lo["recall"])
    if ordered and ordered[-1]["precision"] >= target:
        best = max(best, ordered[-1]["recall"])
    return best


def _frame_doc(doc: dict[str, Any], fid: str) -> dict[str, Any]:
    return {"frames": [f for f in doc["frames"] if str(f["id"]) == fid]}


def per_frame_counts(truth: dict[str, Any], predicted: dict[str, Any], thresholds: list[float]) -> dict[str, dict[float, tuple[int, int, int]]]:
    """(tp, fp, fn) for every frame at every confidence threshold, computed once."""
    out: dict[str, dict[float, tuple[int, int, int]]] = {}
    pred_ids = {str(f["id"]) for f in predicted["frames"]}
    for frame in truth["frames"]:
        fid = str(frame["id"])
        one_truth = _frame_doc(truth, fid)
        one_pred = _frame_doc(predicted, fid) if fid in pred_ids else {"frames": []}
        out[fid] = {}
        for t in thresholds:
            r = score_boxes.score(one_truth, score_boxes.filter_confidence(one_pred, t))
            out[fid][t] = (r["tp"], r["fp"], r["fn"])
    return out


def _rows_from(counts: dict[str, dict[float, tuple[int, int, int]]], frames: list[str], thresholds: list[float]) -> list[dict[str, Any]]:
    rows = []
    for t in thresholds:
        tp = sum(counts[f][t][0] for f in frames)
        fp = sum(counts[f][t][1] for f in frames)
        fn = sum(counts[f][t][2] for f in frames)
        rows.append({"threshold": t, "recall": tp / (tp + fn) if tp + fn else 0.0, "precision": tp / (tp + fp) if tp + fp else 0.0})
    return rows


def paired_bootstrap(truth: dict[str, Any], arm: dict[str, Any], base: dict[str, Any], apps: dict[str, str], target: float = 0.7, resamples: int = 2000, seed: int = 0) -> dict[str, float]:
    """Difference (arm minus base) in recall at precision >= target, with a 95 percent interval from resampling apps."""
    counts_arm = per_frame_counts(truth, arm, THRESHOLDS)
    counts_base = per_frame_counts(truth, base, THRESHOLDS)
    frames = [str(f["id"]) for f in truth["frames"]]
    by_app: dict[str, list[str]] = {}
    for fid in frames:
        by_app.setdefault(apps[fid], []).append(fid)
    names = sorted(by_app)
    point = recall_at_precision(_rows_from(counts_arm, frames, THRESHOLDS), target) - recall_at_precision(_rows_from(counts_base, frames, THRESHOLDS), target)
    rng = random.Random(seed)
    deltas = []
    for _ in range(resamples):
        sample = [f for name in (rng.choice(names) for _ in names) for f in by_app[name]]
        deltas.append(recall_at_precision(_rows_from(counts_arm, sample, THRESHOLDS), target) - recall_at_precision(_rows_from(counts_base, sample, THRESHOLDS), target))
    deltas.sort()
    lo, hi = deltas[int(0.025 * (len(deltas) - 1))], deltas[int(0.975 * (len(deltas) - 1))]
    return {"delta": point, "ci_low": lo, "ci_high": hi, "apps": len(names), "frames": len(frames), "resamples": resamples}


def noise_floor(baseline_repeats: list[float]) -> float:
    return max(baseline_repeats) - min(baseline_repeats) if len(baseline_repeats) > 1 else 0.0


def decide(result: dict[str, float], noise_floor: float) -> str:
    if result["ci_low"] > 0 and result["delta"] > noise_floor:
        return "beats baseline"
    if result["ci_high"] < 0 and -result["delta"] > noise_floor:
        return "worse than baseline"
    return "no gain"


def _load(path: str) -> dict[str, Any]:
    return json.loads(Path(path).read_text(encoding="utf-8"))


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("truth")
    parser.add_argument("base")
    parser.add_argument("arm")
    parser.add_argument("--noise", nargs="*", default=[], help="repeat runs of the baseline, for the noise floor")
    parser.add_argument("--target", type=float, default=0.7)
    parser.add_argument("--share", type=float, default=0.7, help="app grouping share, as in the folds")
    parser.add_argument("--resamples", type=int, default=2000)
    parser.add_argument("--json", action="store_true")
    args = parser.parse_args(argv)
    truth, base, arm = _load(args.truth), _load(args.base), _load(args.arm)
    apps = app_groups.groups(truth, args.share)
    repeats = [recall_at_precision(score_boxes.sweep(truth, _load(p), THRESHOLDS), args.target) for p in [args.base, *args.noise]]
    result = paired_bootstrap(truth, arm, base, apps, args.target, args.resamples)
    floor = noise_floor(repeats)
    verdict = decide(result, floor)
    report = {**result, "noise_floor": floor, "baseline_repeats": repeats, "target_precision": args.target, "verdict": verdict}
    print(json.dumps(report, indent=2) if args.json else f"delta {result['delta']:+.4f} 95% [{result['ci_low']:+.4f}, {result['ci_high']:+.4f}] over {result['apps']} apps, noise floor {floor:.4f}: {verdict}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
