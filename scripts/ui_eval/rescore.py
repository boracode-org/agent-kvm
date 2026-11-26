#!/usr/bin/env python3
"""Second look at the detector's boxes: re-score every proposal from its geometry and its neighbours (no pixels, no GPU), out of fold.

    python3 -m scripts.ui_eval.rescore TRUTH.json PREDICTIONS.json --out RESCORED.json [--folds 5] [--precision 0.7]

Why: the detector finds ~90% of controls at low confidence but its confidence ranks them badly (error_anatomy). A small gradient-boosted classifier learns
"is this proposal a real control?" from the proposal's own confidence and class, its size and shape, and its CONTEXT (row and column mates of the same size, nesting,
overlap with stronger boxes, how crowded the frame is). Evaluation is honest about leakage in one direction only: each frame is scored by a model that never saw
that frame (k folds by frame id). Frames of the SAME APP can still sit in different folds, so the gain is an upper estimate until it is checked by app or on new frames.
Prints, before and after, the best recall reachable at the precision floor. No box is added or removed; only `confidence` changes (the old one is kept as `detector_confidence`).
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path
from typing import Any

import numpy as np

from scripts.ui_eval import score_boxes as S

FEATURES = ("confidence", "class", "w", "h", "log_area", "aspect", "x_rel", "y_rel", "row_mates", "col_mates", "same_size_mates", "max_iou_stronger", "inside_other",
            "contains", "frame_count", "conf_rank", "row_mate_conf", "nearest_gap")
THRESHOLDS = [i / 100 for i in range(1, 100)]
CLASSES = ("AXButton", "AXDisclosureTriangle", "AXLink", "AXTextArea")
POSITION_AND_SIZE = ("w", "h", "log_area", "x_rel", "y_rel")  # absolute pixels and absolute place: what a model can memorise per app and per screen size


def labels(truth_boxes: list[dict[str, Any]], pred_boxes: list[dict[str, Any]], iou: float = 0.5) -> list[int]:
    return [int(any(S.iou(p["bbox"], t["bbox"]) >= iou for t in truth_boxes)) for p in pred_boxes]


def folds(frame_ids: list[str], k: int) -> list[tuple[list[str], list[str]]]:
    ordered = sorted(frame_ids)
    return [([f for j, f in enumerate(ordered) if j % k != i], [f for j, f in enumerate(ordered) if j % k == i]) for i in range(k)]


def ensemble(runs: list[dict[str, Any]], iou: float = 0.6) -> dict[str, Any]:
    """Pool the boxes of several detector runs. Boxes of different runs on the same place (IoU >= `iou`) become ONE box (the most confident one's extent)
    carrying `votes`: each run's confidence for it, 0.0 where that run has no such box. `confidence` is the highest vote. Frames come from the first run."""
    by_run = [{str(f["id"]): f.get("boxes", []) for f in run["frames"]} for run in runs]
    frames = []
    for frame in runs[0]["frames"]:
        fid = str(frame["id"])
        tagged = sorted(((m, b) for m, boxes in enumerate(by_run) for b in boxes.get(fid, [])), key=lambda mb: -float(mb[1].get("confidence", 0.0)))
        pooled: list[dict[str, Any]] = []
        for m, box in tagged:
            conf = float(box.get("confidence", 0.0))
            home = next((p for p in pooled if p["votes"][m] == 0.0 and S.iou(p["bbox"], box["bbox"]) >= iou), None)
            if home is None:
                votes = [0.0] * len(runs)
                votes[m] = conf
                pooled.append({**box, "confidence": conf, "votes": votes})
            else:
                home["votes"][m] = conf
        frames.append({"id": fid, "boxes": pooled})
    return {"detector": "ensemble", "frames": frames}


def features(boxes: list[dict[str, Any]]) -> np.ndarray:
    """One row per box: the FEATURES columns, then (when boxes carry `votes`) one column per run and the number of runs that agree."""
    base = _base_features(boxes)
    if not boxes or "votes" not in boxes[0]:
        return base
    votes = np.array([b["votes"] for b in boxes], dtype=np.float32)
    return np.concatenate([base, votes, (votes > 0).sum(1, keepdims=True).astype(np.float32)], axis=1)


def _base_features(boxes: list[dict[str, Any]]) -> np.ndarray:
    n = len(boxes)
    if n == 0:
        return np.zeros((0, len(FEATURES)), dtype=np.float32)
    b = np.array([p["bbox"] for p in boxes], dtype=np.float32)
    x, y, w, h = b[:, 0], b[:, 1], np.maximum(b[:, 2], 1), np.maximum(b[:, 3], 1)
    conf = np.array([float(p.get("confidence", 0.0)) for p in boxes], dtype=np.float32)
    cls = np.array([CLASSES.index(str(p.get("type", ""))) if str(p.get("type", "")) in CLASSES else len(CLASSES) for p in boxes], dtype=np.float32)  # one fixed code per role, in every frame
    span_w, span_h = float((x + w).max()), float((y + h).max())
    x2, y2 = x + w, y + h
    iw = np.clip(np.minimum(x2[:, None], x2[None]) - np.maximum(x[:, None], x[None]), 0, None)
    ih = np.clip(np.minimum(y2[:, None], y2[None]) - np.maximum(y[:, None], y[None]), 0, None)
    inter = iw * ih
    area = w * h
    iou = inter / (area[:, None] + area[None] - inter)
    np.fill_diagonal(iou, 0)
    not_self = ~np.eye(n, dtype=bool)
    same_h = np.abs(h[:, None] - h[None]) <= 0.1 * h[:, None]
    same_w = np.abs(w[:, None] - w[None]) <= 0.1 * w[:, None]
    row = (np.abs(y[:, None] - y[None]) <= 0.2 * h[:, None]) & same_h & not_self
    col = (np.abs(x[:, None] - x[None]) <= 0.2 * w[:, None]) & same_w & not_self
    stronger = conf[None] > conf[:, None]
    inside = (inter / area[:, None] >= 0.8) & (area[None] > 1.5 * area[:, None]) & not_self
    gap = np.hypot((x + w / 2)[:, None] - (x + w / 2)[None], (y + h / 2)[:, None] - (y + h / 2)[None])
    gap[~not_self] = 1e9
    row_conf = np.where(row.sum(1) > 0, (row * conf[None]).sum(1) / np.maximum(row.sum(1), 1), conf)
    cols = [conf, cls, w, h, np.log(area), w / h, x / span_w, y / span_h, row.sum(1), col.sum(1), (same_h & same_w & not_self).sum(1), (iou * stronger).max(1),
            inside.any(1), inside.T.sum(1), np.full(n, n), conf.argsort().argsort() / max(n - 1, 1), row_conf, gap.min(1) / np.sqrt(area)]
    return np.stack([np.asarray(c, dtype=np.float32) for c in cols], axis=1)


def with_pixels(feats: dict[str, np.ndarray], pixels: dict[str, Any]) -> dict[str, np.ndarray]:
    """Append each frame's pixel-feature columns (pixel_features output, same box order as the pool) to its feature matrix; a row-count mismatch is an error, never a silent misalignment."""
    out = {}
    for fid, matrix in feats.items():
        extra = np.asarray(pixels["frames"].get(fid, []), dtype=np.float32).reshape(len(matrix), -1) if len(matrix) else np.zeros((0, len(pixels["names"])), dtype=np.float32)
        if len(extra) != len(matrix):
            raise ValueError(f"frame {fid}: {len(matrix)} boxes but {len(extra)} pixel rows")
        out[fid] = np.concatenate([matrix, extra], axis=1)
    return out


def rescore_out_of_fold(truth: dict[str, Any], predicted: dict[str, Any], k: int = 5, fold_list: list[tuple[list[str], list[str]]] | None = None,
                        drop: tuple[str, ...] = (), pixels: dict[str, Any] | None = None) -> dict[str, Any]:
    from sklearn.ensemble import HistGradientBoostingClassifier

    truth_by = {str(f["id"]): f.get("boxes", []) for f in truth["frames"]}
    pred_by = {str(f["id"]): f.get("boxes", []) for f in predicted["frames"]}
    keep = [i for i, name in enumerate(FEATURES) if name not in drop]
    extra = lambda m: np.concatenate([m[:, keep], m[:, len(FEATURES):]], axis=1)  # noqa: E731 - the vote columns after the named ones are always kept
    feats = {fid: extra(features(boxes)) for fid, boxes in pred_by.items()}
    if pixels is not None:
        feats = with_pixels(feats, pixels)
    labs = {fid: np.array(labels(truth_by.get(fid, []), boxes), dtype=np.int8) for fid, boxes in pred_by.items()}
    new_conf: dict[str, np.ndarray] = {}
    for train, test in fold_list or folds(list(pred_by), k):
        model = HistGradientBoostingClassifier(max_iter=200, learning_rate=0.1, random_state=0)
        model.fit(np.concatenate([feats[f] for f in train]), np.concatenate([labs[f] for f in train]))
        for fid in test:
            new_conf[fid] = model.predict_proba(feats[fid])[:, 1] if len(feats[fid]) else np.zeros(0)
    frames = [{**f, "boxes": [{**b, "detector_confidence": b.get("confidence", 0.0), "confidence": round(float(c), 4)} for b, c in zip(f.get("boxes", []), new_conf[str(f["id"])])]}
              for f in predicted["frames"]]
    return {**predicted, "detector": str(predicted.get("detector", "")) + "+rescore", "frames": frames}


def best_recall_at_precision(truth: dict[str, Any], predicted: dict[str, Any], floor: float) -> dict[str, Any]:
    rows = [row for row in S.sweep(truth, predicted, THRESHOLDS) if row["precision"] >= floor and row["tp"] > 0]
    if not rows:
        return {"threshold": None, "recall": 0.0, "precision": 0.0}
    best = max(rows, key=lambda row: row["recall"])
    return {"threshold": best["threshold"], "recall": best["recall"], "precision": best["precision"]}


def _subset(doc: dict[str, Any], ids: set[str]) -> dict[str, Any]:
    return {**doc, "frames": [f for f in doc["frames"] if str(f["id"]) in ids]}


def held_out_operating_point(truth: dict[str, Any], rescored: dict[str, Any], k: int, floor: float, fold_list: list[tuple[list[str], list[str]]] | None = None) -> dict[str, Any]:
    """Recall and precision when NO frame helps choose its own threshold: for each fold the confidence cut is the best one (highest recall with precision >= floor)
    on the OTHER folds' frames, then applied to this fold's frames. The pooled result over all frames is what a fixed, pre-chosen threshold would have scored."""
    ids = [str(f["id"]) for f in truth["frames"]]
    kept_frames, cuts = [], []
    for train, test in fold_list or folds(ids, k):
        chosen = best_recall_at_precision(_subset(truth, set(train)), _subset(rescored, set(train)), floor)["threshold"]
        cut = 1.1 if chosen is None else chosen
        cuts.append(cut)
        kept_frames += S.filter_confidence(_subset(rescored, set(test)), cut)["frames"]
    result = S.score(truth, {**rescored, "frames": kept_frames})
    return {"recall": result["recall"], "precision": result["precision"], "tp": result["tp"], "fp": result["fp"], "fn": result["fn"], "thresholds": cuts}


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("truth")
    parser.add_argument("predictions")
    parser.add_argument("--out", required=True)
    parser.add_argument("--folds", type=int, default=5)
    parser.add_argument("--precision", type=float, default=0.7)
    parser.add_argument("--pool-out", dest="pool_out", help="write the pooled proposals (with votes) here and stop: the input of pixel_features, so its rows line up with this run's boxes")
    parser.add_argument("--pixels", help="pixel_features output for the pooled proposals: its columns are appended to every box's features")
    parser.add_argument("--pixels-only-with-confidence", dest="pixels_only_with_confidence", action="store_true",
                        help="use ONLY the box's own confidence, the run votes and the pixel features (no geometry or context columns): the model cannot learn a layout")
    parser.add_argument("--group-folds", action="store_true", help="split folds by app/window group (app_groups) instead of by frame, so no layout is seen in both train and test")
    parser.add_argument("--drop-position-size", action="store_true", help="drop absolute size and position features (what a model can memorise per app)")
    parser.add_argument("--also", nargs="*", default=[], help="more prediction files of other detector runs on the same frames: their boxes are pooled and each run's vote is a feature")
    args = parser.parse_args(argv)
    truth, predicted = json.loads(Path(args.truth).read_text()), json.loads(Path(args.predictions).read_text())
    if args.also:
        predicted = ensemble([predicted] + [json.loads(Path(p).read_text()) for p in args.also])
    fold_list, group_count = None, None
    if args.group_folds:
        from scripts.ui_eval import app_groups

        group_of = app_groups.groups(truth)
        group_count = len(set(group_of.values()))
        fold_list = app_groups.folds_by_group(group_of, args.folds)
    drop = POSITION_AND_SIZE if args.drop_position_size else ()
    if args.pool_out:
        Path(args.pool_out).write_text(json.dumps(predicted))
        print(json.dumps({"pool_boxes": sum(len(f["boxes"]) for f in predicted["frames"]), "written": args.pool_out}))
        return 0
    pixels = json.loads(Path(args.pixels).read_text()) if args.pixels else None
    only_pixels = tuple(n for n in FEATURES if n not in ("confidence",)) if args.pixels_only_with_confidence else ()
    rescored = rescore_out_of_fold(truth, predicted, args.folds, fold_list, tuple(set(drop) | set(only_pixels)), pixels)
    Path(args.out).write_text(json.dumps(rescored))
    report = {"frames": len(truth["frames"]), "folds": len(fold_list) if fold_list else args.folds, "app_groups": group_count, "dropped_features": list(drop), "precision_floor": args.precision,
              "before": best_recall_at_precision(truth, predicted, args.precision), "after": best_recall_at_precision(truth, rescored, args.precision),
              "after_held_out_threshold": held_out_operating_point(truth, rescored, args.folds, args.precision, fold_list)}
    print(json.dumps(report, indent=1))
    return 0


if __name__ == "__main__":
    sys.exit(main())
