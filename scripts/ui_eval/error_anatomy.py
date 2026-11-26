#!/usr/bin/env python3
"""Why is the detector wrong? Give every false positive and every miss exactly one cause (read-only, CPU, no model).

    python3 -m scripts.ui_eval.error_anatomy GROUND_TRUTH.json PREDICTIONS.json [--iou 0.5] [--min-conf 0.5] [--small 24]

Same matching rule as score_boxes (greedy, highest confidence first, one prediction to one truth box). A false positive is one of:
  duplicate          overlaps an already-matched truth box at IoU >= threshold (a second box on the same control);
  poor_localisation  best IoU with a truth box is 0.1 to the threshold (right place, wrong extent);
  nested_in_truth    sits mostly inside a truth box (>= 80% of its area) but is not that control;
  no_truth_nearby    touches no truth box: an unlabelled real control, or a hallucination (only a look at the pixels tells which).
A miss is `localisation_near_miss` (some prediction has IoU 0.1 to the threshold) or `nothing_predicted`, and its size is recorded.
"""
from __future__ import annotations

import argparse
import json
import sys
from collections import Counter
from pathlib import Path
from typing import Any

from scripts.ui_eval.score_boxes import iou

NEAR = 0.1
CONTAINED = 0.8


def _inside(inner: list[float], outer: list[float]) -> float:
    x0, y0 = max(inner[0], outer[0]), max(inner[1], outer[1])
    x1, y1 = min(inner[0] + inner[2], outer[0] + outer[2]), min(inner[1] + inner[3], outer[1] + outer[3])
    area = inner[2] * inner[3]
    return max(0.0, x1 - x0) * max(0.0, y1 - y0) / area if area > 0 else 0.0


def anatomy(truth: dict[str, Any], predicted: dict[str, Any], iou: float = 0.5, min_conf: float = 0.5, small: float = 24.0) -> dict[str, Any]:
    from scripts.ui_eval import score_boxes as S

    pred_by = {str(f["id"]): [b for b in f.get("boxes", []) if float(b.get("confidence", 0.0)) >= min_conf] for f in predicted["frames"]}
    tp = 0
    fp_causes: Counter[str] = Counter()
    fn_causes: Counter[str] = Counter()
    small_misses = 0
    for frame in truth["frames"]:
        truths = [t["bbox"] for t in frame.get("boxes", [])]
        preds = sorted(pred_by.get(str(frame["id"]), []), key=lambda p: -float(p.get("confidence", 0.0)))
        taken: set[int] = set()
        for p in preds:
            scores = [S.iou(p["bbox"], t) for t in truths]
            free = [(s, i) for i, s in enumerate(scores) if i not in taken and s >= iou]
            if free:
                taken.add(max(free)[1])
                tp += 1
                continue
            best = max(scores, default=0.0)
            if best >= iou:
                fp_causes["duplicate"] += 1
            elif any(_inside(p["bbox"], t) >= CONTAINED for t in truths):
                fp_causes["nested_in_truth"] += 1
            elif best >= NEAR:
                fp_causes["poor_localisation"] += 1
            else:
                fp_causes["no_truth_nearby"] += 1
        for i, t in enumerate(truths):
            if i in taken:
                continue
            near = max((S.iou(p["bbox"], t) for p in preds), default=0.0) >= NEAR
            fn_causes["localisation_near_miss" if near else "nothing_predicted"] += 1
            small_misses += int(min(t[2], t[3]) < small)
    fn = sum(fn_causes.values())
    return {"tp": tp, "fp": sum(fp_causes.values()), "fn": fn, "fp_causes": dict(fp_causes), "fn_causes": dict(fn_causes), "fn_small_fraction": small_misses / fn if fn else 0.0,
            "iou": iou, "min_conf": min_conf}


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("ground_truth")
    parser.add_argument("predictions")
    parser.add_argument("--iou", type=float, default=0.5)
    parser.add_argument("--min-conf", type=float, default=0.5)
    parser.add_argument("--small", type=float, default=24.0)
    args = parser.parse_args(argv)
    result = anatomy(json.loads(Path(args.ground_truth).read_text()), json.loads(Path(args.predictions).read_text()), args.iou, args.min_conf, args.small)
    print(json.dumps(result, indent=1))
    return 0


if __name__ == "__main__":
    sys.exit(main())
