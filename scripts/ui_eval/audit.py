#!/usr/bin/env python3
"""Audit a detector run against the ground truth: where does recall go, and can the labels even be matched?

    python3 -m scripts.ui_eval.audit GROUND_TRUTH.json PREDICTIONS.json [--iou 0.5] [--min-conf 0.5] [--types A,B]

Prints one JSON document: recall by element size and by role, the number of degenerate (zero or one pixel) truth boxes,
class coverage (truth roles the detector never predicts), and the lists to review by eye: confident detections that matched
nothing (missing labels, or false positives) and truth that was missed. Fable's plan (2026-11-24) step 1.
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path
from typing import Any

from scripts.ui_eval.score_boxes import filter_types, iou

DEGENERATE_SIDE = 2.0


def size_bucket(bbox: list[float]) -> str:
    side = min(bbox[2], bbox[3])
    return "<16" if side < 16 else "16-32" if side < 32 else "32-64" if side < 64 else ">=64"


def _match(truth_boxes: list[dict[str, Any]], preds: list[dict[str, Any]], iou_threshold: float) -> tuple[set[int], list[dict[str, Any]]]:
    taken: set[int] = set()
    unmatched: list[dict[str, Any]] = []
    for p in sorted(preds, key=lambda p: -float(p.get("confidence", 0.0))):
        best, best_iou = None, iou_threshold
        for i, t in enumerate(truth_boxes):
            if i not in taken and (v := iou(p["bbox"], t["bbox"])) >= best_iou:
                best, best_iou = i, v
        if best is None:
            unmatched.append(p)
        else:
            taken.add(best)
    return taken, unmatched


def _is_degenerate(box: dict[str, Any]) -> bool:
    return min(box["bbox"][2], box["bbox"][3]) < DEGENERATE_SIDE


def _frames(doc: dict[str, Any]) -> dict[str, list[dict[str, Any]]]:
    return {str(f["id"]): list(f.get("boxes", [])) for f in doc["frames"]}


def breakdown(truth: dict[str, Any], predicted: dict[str, Any], iou_threshold: float = 0.5) -> dict[str, Any]:
    pred_by, by_size, by_type, degenerate = _frames(predicted), {}, {}, 0
    tp = fn = 0
    for fid, boxes in _frames(truth).items():
        valid = [b for b in boxes if not _is_degenerate(b)]
        degenerate += len(boxes) - len(valid)
        taken, _ = _match(valid, pred_by.get(fid, []), iou_threshold)
        for i, t in enumerate(valid):
            hit = i in taken
            tp, fn = tp + hit, fn + (not hit)
            for table, key in ((by_size, size_bucket(t["bbox"])), (by_type, str(t.get("type", "untyped")))):
                row = table.setdefault(key, {"tp": 0, "fn": 0})
                row["tp" if hit else "fn"] += 1
    for table in (by_size, by_type):
        for row in table.values():
            row["recall"] = row["tp"] / (row["tp"] + row["fn"])
    return {"iou": iou_threshold, "tp": tp, "fn": fn, "recall": tp / (tp + fn) if tp + fn else 0.0, "degenerate_truth": degenerate, "by_size": by_size, "by_type": by_type}


def review(truth: dict[str, Any], predicted: dict[str, Any], min_conf: float = 0.5, iou_threshold: float = 0.5) -> dict[str, list[dict[str, Any]]]:
    pred_by, unmatched_confident, missed = _frames(predicted), [], []
    for fid, boxes in _frames(truth).items():
        valid = [b for b in boxes if not _is_degenerate(b)]
        taken, unmatched = _match(valid, pred_by.get(fid, []), iou_threshold)
        unmatched_confident += [{"frame": fid, **p} for p in unmatched if float(p.get("confidence", 0.0)) >= min_conf]
        missed += [{"frame": fid, **t} for i, t in enumerate(valid) if i not in taken]
    return {"unmatched_confident": unmatched_confident, "missed_truth": missed}


def class_coverage(truth: dict[str, Any], predicted: dict[str, Any]) -> dict[str, list[str]]:
    truth_types = sorted({str(b.get("type", "untyped")) for boxes in _frames(truth).values() for b in boxes})
    predicted_types = sorted({str(b.get("type", "untyped")) for boxes in _frames(predicted).values() for b in boxes})
    return {"truth_types": truth_types, "predicted_types": predicted_types, "never_predicted": [t for t in truth_types if t not in predicted_types]}


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("truth")
    parser.add_argument("predictions")
    parser.add_argument("--iou", type=float, default=0.5)
    parser.add_argument("--min-conf", type=float, default=0.5)
    parser.add_argument("--types", default="", help="comma-separated predicted types to keep (the goal's control roles)")
    args = parser.parse_args(argv)
    try:
        truth = json.loads(Path(args.truth).read_text())
        predicted = json.loads(Path(args.predictions).read_text())
        if args.types:
            predicted = filter_types(predicted, set(args.types.split(",")))
    except (OSError, ValueError, KeyError) as exc:
        print(f"audit: {exc}", file=sys.stderr)
        return 2
    out = {"strict": breakdown(truth, predicted, args.iou), "loose": breakdown(truth, predicted, 0.3), "coverage": class_coverage(truth, predicted)}
    lists = review(truth, predicted, args.min_conf, args.iou)
    out["unmatched_confident_count"], out["missed_truth_count"] = len(lists["unmatched_confident"]), len(lists["missed_truth"])
    out["samples"] = {k: v[:40] for k, v in lists.items()}
    print(json.dumps(out, indent=1))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
