#!/usr/bin/env python3
"""OS profiles: the regular shapes of an operating system's standard controls, as plain data a detector can use.

A profile (`os-profile/v1`) holds, for each control role, a 2-D Gaussian over (log width, log height) where both sizes are divided by the
frame's reference, the median control height of that frame. So the profile does not depend on screen scale, window crops or capture
resolution: it says "a button is about this wide and this tall compared with the other controls in the same frame". The same rule at
inference takes the reference from the detector's own confident boxes. Another operating system gets its profile by running `derive` on
its labelled frames; nothing else changes.

    python3 -m scripts.ui_eval.os_profile derive  TRUTH.json --os macos --out macos.json
    python3 -m scripts.ui_eval.os_profile apply   macos.json PREDICTIONS.json --out rescored.json [--strength 1.0]
    python3 -m scripts.ui_eval.os_profile evaluate TRUTH.json PREDICTIONS.json [--folds 5] [--strengths 0,0.5,1,2] [--out report.json]

`evaluate` is leave-fold-out: each fold's predictions are rescored with a profile derived from the OTHER frames' truth, so a profile is never
scored on frames it was derived from. The effect is read with the same sweep as every detector (`score_boxes`). Read-only.
"""
from __future__ import annotations

import argparse
import json
import math
import statistics
import sys
from pathlib import Path
from typing import Any

import numpy as np

from scripts.ui_eval import score_boxes as sb

SCHEMA = "os-profile/v1"
UNIT = "frame-median-control-height"
CONTROLS = {"AXButton", "AXDisclosureTriangle", "AXLink", "AXTextArea"}
VARIANCE_FLOOR = 0.02  # log-units squared: a role seen at one exact size still allows about 14% either way
MIN_COUNT = 5  # a role with fewer examples than this is not scored (neutral), never guessed
LOG_CAP = 12.0  # the most a shape can lower a confidence (in nats), so one outlier cannot erase a real control


def frame_reference(boxes: list[dict[str, Any]]) -> float:
    heights = [float(b["bbox"][3]) for b in boxes if float(b["bbox"][3]) > 0]
    return float(statistics.median(heights)) if heights else 0.0


def _features(box: dict[str, Any], reference: float) -> list[float]:
    return [math.log(max(float(box["bbox"][2]), 1.0) / reference), math.log(max(float(box["bbox"][3]), 1.0) / reference)]


def derive(frames: list[dict[str, Any]], os_name: str, roles: set[str] | None = None) -> dict[str, Any]:
    wanted = roles if roles is not None else CONTROLS
    rows: dict[str, list[list[float]]] = {}
    for frame in frames:
        reference = frame_reference(frame["boxes"])
        if reference <= 0:
            continue
        for box in frame["boxes"]:
            if box.get("type") in wanted:
                rows.setdefault(str(box["type"]), []).append(_features(box, reference))
    profile_roles: dict[str, Any] = {}
    for role, values in sorted(rows.items()):
        data = np.array(values)
        cov = np.cov(data.T) if len(values) > 1 else np.zeros((2, 2))
        cov = np.atleast_2d(cov) + np.eye(2) * VARIANCE_FLOOR
        profile_roles[role] = {"count": len(values), "mean": [float(v) for v in data.mean(axis=0)], "cov": [[float(c) for c in row] for row in cov]}
    return {"schema": SCHEMA, "os": os_name, "unit": UNIT, "frames": len(frames), "roles": profile_roles}


def log_likelihood(profile: dict[str, Any], role: str, width: float, height: float, reference: float) -> float:
    """Minus half the squared Mahalanobis distance of the box's shape from the role's mean: 0 at the typical shape, more negative when odd.
    A role the profile does not know, or has too few examples of, and a frame with no reference, score 0 (neutral)."""
    entry = profile["roles"].get(role)
    if entry is None or entry["count"] < MIN_COUNT or reference <= 0:
        return 0.0
    delta = np.array(_features({"bbox": [0, 0, width, height]}, reference)) - np.array(entry["mean"])
    return float(-0.5 * delta @ np.linalg.inv(np.array(entry["cov"])) @ delta)


def prediction_reference(boxes: list[dict[str, Any]], min_confidence: float) -> float:
    return frame_reference([b for b in boxes if float(b.get("confidence", 0.0)) >= min_confidence])


def rescore(profile: dict[str, Any], boxes: list[dict[str, Any]], strength: float, min_confidence: float = 0.6) -> list[dict[str, Any]]:
    """Confidence times exp(strength * log-likelihood). Strength 0 returns the input confidences unchanged."""
    reference = prediction_reference(boxes, min_confidence)
    out = []
    for box in boxes:
        shift = log_likelihood(profile, str(box.get("type", "")), float(box["bbox"][2]), float(box["bbox"][3]), reference)
        confidence = float(box.get("confidence", 0.0)) * math.exp(strength * max(shift, -LOG_CAP))
        out.append({**box, "confidence": min(1.0, max(0.0, confidence))})
    return out


def folds(ids: list[str], k: int) -> list[list[str]]:
    ordered = sorted(ids)
    return [ordered[i::k] for i in range(k)]


def _controls_only(doc: dict[str, Any]) -> dict[str, Any]:
    return {**doc, "frames": [{**f, "boxes": [b for b in f["boxes"] if b.get("type") in CONTROLS]} for f in doc["frames"]]}


def rescore_leave_fold_out(truth: dict[str, Any], predicted: dict[str, Any], k: int, strength: float, os_name: str = "heldout") -> dict[str, Any]:
    ids = [str(f["id"]) for f in truth["frames"]]
    held = {fid: i for i, fold in enumerate(folds(ids, k)) for fid in fold}
    profiles = [derive([f for f in truth["frames"] if held[str(f["id"])] != i], os_name) for i in range(k)]
    frames = [{**f, "boxes": rescore(profiles[held[str(f["id"])]], list(f.get("boxes", [])), strength)} for f in predicted["frames"] if str(f["id"]) in held]
    return {**predicted, "frames": frames}


def operating_points(rows: list[dict[str, Any]]) -> dict[str, Any]:
    best = sb.best_f1(rows)
    at_precision = [r for r in rows if r["precision"] >= 0.7]
    at_recall = [r for r in rows if r["recall"] >= 0.8]
    return {
        "best_f1": {"threshold": best["threshold"], "recall": round(best["recall"], 4), "precision": round(best["precision"], 4)},
        "recall_at_precision_0.7": round(max((r["recall"] for r in at_precision), default=0.0), 4),
        "precision_at_recall_0.8": round(max((r["precision"] for r in at_recall), default=0.0), 4),
    }


def evaluate(truth: dict[str, Any], predicted: dict[str, Any], k: int, strengths: list[float]) -> dict[str, Any]:
    truth_c = _controls_only(truth)
    base = sb.filter_types(predicted, CONTROLS)
    thresholds = [round(t / 100, 2) for t in range(5, 100, 5)]
    report: dict[str, Any] = {"frames": len(truth_c["frames"]), "folds": k, "strengths": {}}
    for strength in strengths:
        rescored = rescore_leave_fold_out(truth_c, base, k, strength)
        report["strengths"][str(strength)] = operating_points(sb.sweep(truth_c, rescored, thresholds))
    return report


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest="command", required=True)
    a = sub.add_parser("derive")
    a.add_argument("truth")
    a.add_argument("--os", required=True)
    a.add_argument("--out", required=True)
    b = sub.add_parser("apply")
    b.add_argument("profile")
    b.add_argument("predictions")
    b.add_argument("--out", required=True)
    b.add_argument("--strength", type=float, default=1.0)
    c = sub.add_parser("evaluate")
    c.add_argument("truth")
    c.add_argument("predictions")
    c.add_argument("--folds", type=int, default=5)
    c.add_argument("--strengths", default="0,0.5,1,2")
    c.add_argument("--out")
    args = parser.parse_args(argv)
    if args.command == "derive":
        profile = derive(json.loads(Path(args.truth).read_text())["frames"], args.os)
        Path(args.out).write_text(json.dumps(profile, indent=1))
        print(json.dumps({"os": args.os, "frames": profile["frames"], "roles": {r: v["count"] for r, v in profile["roles"].items()}}))
        return 0
    if args.command == "apply":
        profile = json.loads(Path(args.profile).read_text())
        doc = json.loads(Path(args.predictions).read_text())
        out = {**doc, "frames": [{**f, "boxes": rescore(profile, list(f.get("boxes", [])), args.strength)} for f in doc["frames"]]}
        Path(args.out).write_text(json.dumps(out))
        return 0
    report = evaluate(json.loads(Path(args.truth).read_text()), json.loads(Path(args.predictions).read_text()), args.folds, [float(s) for s in args.strengths.split(",")])
    if args.out:
        Path(args.out).write_text(json.dumps(report, indent=1))
    print(json.dumps(report, indent=1))
    return 0


if __name__ == "__main__":
    sys.exit(main())
