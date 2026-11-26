#!/usr/bin/env python3
"""Score one experiment arm against the baseline exactly as preregistered (docs/experiments/2026-11-26-finetune-and-weight-edit).

    python3 -m scripts.ui_eval.arm_report TRUTH.json --name W1a --base b0f0.json b0f1.json b0f2.json --arm a0.json a1.json a2.json --out DIR
        [--repeat r0.json r1.json r2.json ...]    (each --repeat is one more baseline repeat: three fold files)

TRUTH is the full (unbanded) truth file. Folds are merged so every frame is predicted exactly once, both sides get the content band 0.05 to 0.92 of
frame height, and experiment_stats compares them: recall at precision >= 0.7, a paired bootstrap over apps, and the noise-floor rule. Writes
DIR/band_NAME_cv.json and DIR/report_NAME.json and prints the report. A frame no fold predicted stops the run.
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path
from typing import Any

from scripts.ui_eval import app_groups, experiment_stats, merge_fold_predictions, region_filter, score_boxes

BAND = (0.05, 0.92)


def _band(truth: dict[str, Any], folds: list[Path], expected: list[str], heights: dict[str, float]) -> dict[str, Any]:
    merged = merge_fold_predictions.merge(folds, expected)
    return region_filter.filter_doc(merged, BAND[0], BAND[1], fractions=True, heights=heights)


def report(truth_path: Path, base_folds: list[Path], arm_folds: list[Path], out_dir: Path, name: str, resamples: int = 2000, target: float = 0.7, share: float = 0.7,
           repeats: list[list[Path]] | None = None, leaks: bool = False) -> dict[str, Any]:
    truth = json.loads(truth_path.read_text(encoding="utf-8"))
    expected = [str(f["id"]) for f in truth["frames"]]
    heights = {str(f["id"]): f["height"] for f in truth["frames"] if f.get("height")}
    band_truth = region_filter.filter_doc(truth, BAND[0], BAND[1], fractions=True)
    base = _band(truth, base_folds, expected, heights)
    arm = _band(truth, arm_folds, expected, heights)
    out_dir.mkdir(parents=True, exist_ok=True)
    (out_dir / f"band_{name}_cv.json").write_text(json.dumps(arm), encoding="utf-8")
    apps = app_groups.groups(truth, share)

    def primary(doc: dict[str, Any]) -> float:
        return experiment_stats.recall_at_precision(score_boxes.sweep(band_truth, doc, experiment_stats.THRESHOLDS), target)

    base_values = [primary(base)] + [primary(_band(truth, r, expected, heights)) for r in (repeats or [])]
    result = experiment_stats.paired_bootstrap(band_truth, arm, base, apps, target, resamples)
    floor = experiment_stats.noise_floor(base_values)
    full = {"arm": name, "baseline_primary": base_values[0], "arm_primary": primary(arm), **result, "noise_floor": floor, "baseline_repeats": base_values,
            "target_precision": target, "verdict": "upper bound only (leaks), not a win" if leaks else experiment_stats.decide(result, floor), "leaks": leaks}
    (out_dir / f"report_{name}.json").write_text(json.dumps(full, indent=2), encoding="utf-8")
    return full


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("results_dir", help="folder with truth_real54.json and real54_<ARM>_fold0..2.json for every arm named")
    parser.add_argument("--name", required=True, help="the arm to score, for example W1a")
    parser.add_argument("--base", default="B0", help="the baseline arm (default B0)")
    parser.add_argument("--repeat", action="append", default=[], help="another baseline repeat arm, for example B0b; give the flag once per repeat")
    parser.add_argument("--resamples", type=int, default=2000)
    parser.add_argument("--leaks", action="store_true", help="the arm saw the test apps in training (the soup): its verdict is capped at 'upper bound only'")
    args = parser.parse_args(argv)
    d = Path(args.results_dir)

    def folds(arm: str) -> list[Path]:
        return [d / f"real54_{arm}_fold{i}.json" for i in range(3)]

    out = report(d / "truth_real54.json", folds(args.base), folds(args.name), d / "reports", args.name, args.resamples, repeats=[folds(a) for a in args.repeat], leaks=args.leaks)
    print(json.dumps(out, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
