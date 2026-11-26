#!/usr/bin/env python3
"""Score predicted UI-element boxes against labelled ground truth: recall and precision at an IoU threshold.

The operator's goal (2026-11-24, T-2023): controls recall >= 0.8 and precision >= 0.7 on 50 labelled REAL frames.
This is the one place that number is computed, so every detector (classic CV, a YOLO model, a vision-language model) is
judged by the same rule.

    python3 -m scripts.ui_eval.score_boxes GROUND_TRUTH.json PREDICTIONS.json [--iou 0.5] [--min-recall 0.8]
        [--min-precision 0.7] [--min-frames 50]

Both files are `{"frames": [{"id": str, "boxes": [{"bbox": [x, y, w, h], "confidence": float?, "type": str?}]}]}`.
Matching is greedy, highest confidence first, one prediction to one truth box, at IoU >= threshold (default 0.5, the
COCO/PASCAL convention). A duplicate of an already-matched box is a false positive. A frame with no prediction entry counts
all its truth as missed; a prediction for a frame that has no ground truth is refused (a typo must not score as success).
Exit 0 when the goal is met, 1 when it is not, 2 on bad input.
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path
from typing import Any

Box = list[float]


def iou(a: Box, b: Box) -> float:
    x0, y0 = max(a[0], b[0]), max(a[1], b[1])
    x1, y1 = min(a[0] + a[2], b[0] + b[2]), min(a[1] + a[3], b[1] + b[3])
    inter = max(0.0, x1 - x0) * max(0.0, y1 - y0)
    union = a[2] * a[3] + b[2] * b[3] - inter
    return inter / union if union > 0 else 0.0


def _frames(doc: dict[str, Any]) -> dict[str, list[dict[str, Any]]]:
    return {str(f["id"]): list(f.get("boxes", [])) for f in doc["frames"]}


def score(truth: dict[str, Any], predicted: dict[str, Any], iou_threshold: float = 0.5) -> dict[str, Any]:
    truth_by = _frames(truth)
    pred_by = _frames(predicted)
    unknown = sorted(set(pred_by) - set(truth_by))
    if unknown:
        raise ValueError(f"predictions for unknown frame(s): {unknown[:5]}")
    tp = fp = fn = 0
    by_type: dict[str, dict[str, int]] = {}
    for fid, truth_boxes in truth_by.items():
        preds = sorted(pred_by.get(fid, []), key=lambda p: -float(p.get("confidence", 0.0)))
        taken: set[int] = set()
        for p in preds:
            best, best_iou = None, iou_threshold
            for i, t in enumerate(truth_boxes):
                if i in taken:
                    continue
                v = iou(p["bbox"], t["bbox"])
                if v >= best_iou:
                    best, best_iou = i, v
            if best is None:
                fp += 1
            else:
                taken.add(best)
                tp += 1
        fn += len(truth_boxes) - len(taken)
        for i, t in enumerate(truth_boxes):
            bucket = by_type.setdefault(str(t.get("type", "untyped")), {"tp": 0, "fn": 0})
            bucket["tp" if i in taken else "fn"] += 1
    recall = tp / (tp + fn) if tp + fn else 0.0
    precision = tp / (tp + fp) if tp + fp else 0.0
    typed = {k: {**v, "recall": v["tp"] / (v["tp"] + v["fn"])} for k, v in by_type.items()}
    return {"frames": len(truth_by), "tp": tp, "fp": fp, "fn": fn, "recall": recall, "precision": precision, "iou": iou_threshold, "by_type": typed}


def filter_types(predicted: dict[str, Any], types: set[str]) -> dict[str, Any]:
    """Predictions whose `type` is in `types` (a copy). Classes outside the goal are not false positives."""
    return {**predicted, "frames": [{**f, "boxes": [b for b in f.get("boxes", []) if b.get("type") in types]} for f in predicted["frames"]]}


def filter_confidence(predicted: dict[str, Any], threshold: float) -> dict[str, Any]:
    """Predictions at or above `threshold` (a copy; the input is not changed)."""
    return {**predicted, "frames": [{**f, "boxes": [b for b in f.get("boxes", []) if float(b.get("confidence", 0.0)) >= threshold]} for f in predicted["frames"]]}


def sweep(truth: dict[str, Any], predicted: dict[str, Any], thresholds: list[float], iou_threshold: float = 0.5) -> list[dict[str, Any]]:
    """Recall and precision at each confidence threshold: the operating curve of one detector run."""
    return [{"threshold": t, **score(truth, filter_confidence(predicted, t), iou_threshold)} for t in thresholds]


def best_f1(rows: list[dict[str, Any]]) -> dict[str, Any]:
    def f1(r: dict[str, Any]) -> float:
        return 2 * r["recall"] * r["precision"] / (r["recall"] + r["precision"]) if r["recall"] + r["precision"] else 0.0

    return max(rows, key=f1)


def meets_goal(result: dict[str, Any], *, min_recall: float, min_precision: float, min_frames: int) -> dict[str, Any]:
    reasons = []
    if result["frames"] < min_frames:
        reasons.append(f"only {result['frames']} frames scored, the goal needs {min_frames}")
    if result["recall"] < min_recall:
        reasons.append(f"recall {result['recall']:.3f} < {min_recall}")
    if result["precision"] < min_precision:
        reasons.append(f"precision {result['precision']:.3f} < {min_precision}")
    return {"met": not reasons, "why": "; ".join(reasons) if reasons else "goal met"}


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("ground_truth")
    parser.add_argument("predictions")
    parser.add_argument("--iou", type=float, default=0.5)
    parser.add_argument("--min-recall", type=float, default=0.8)
    parser.add_argument("--min-precision", type=float, default=0.7)
    parser.add_argument("--min-frames", type=int, default=50)
    parser.add_argument("--types", help="comma-separated prediction types that count (e.g. the control classes); other predicted classes are dropped, not false positives")
    parser.add_argument("--sweep", help="comma-separated confidence thresholds: print the recall/precision curve and the best-F1 point")
    args = parser.parse_args(argv)
    try:
        truth = json.loads(Path(args.ground_truth).read_text())
        predicted = json.loads(Path(args.predictions).read_text())
        if args.types:
            predicted = filter_types(predicted, set(args.types.split(",")))
        if args.sweep:
            rows = sweep(truth, predicted, [float(t) for t in args.sweep.split(",")], args.iou)
            for r in rows:
                print(f"conf>={r['threshold']:<5} recall {r['recall']:.3f}  precision {r['precision']:.3f}  tp {r['tp']} fp {r['fp']} fn {r['fn']}")
            print(f"best F1 at conf>={best_f1(rows)['threshold']}")
        result = score(truth, predicted, args.iou)
    except (OSError, ValueError, KeyError, TypeError) as exc:
        print(f"score_boxes: {exc}", file=sys.stderr)
        return 2
    verdict = meets_goal(result, min_recall=args.min_recall, min_precision=args.min_precision, min_frames=args.min_frames)
    print(json.dumps({**result, **verdict}, indent=2, sort_keys=True))
    return 0 if verdict["met"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
