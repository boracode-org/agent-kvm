"""Candidate boxes from several detectors, the features a learned scorer needs, and non-maximum suppression.

Our 2026-11-22 saved results show the trade-off this module addresses: stacking every source (UIED, TargetFinder YOLO, the Mac
detector, Vision OCR) reaches 77% recall at IoU 0.5 but 14% precision (about 190 candidates per frame), and a blunt rank-and-cap
throws recall away. A learned scorer over the union keeps what several sources agree on and what LOOKS like a control, including
its depth cues (a drawn outline, a drop shadow), and drops the rest.

Pure functions; the only imaging dependency is numpy (and OpenCV for edge density, imported lazily).
"""
from __future__ import annotations

from typing import Any

import numpy as np

from scripts.ui_eval.score_boxes import iou

TYPES = ("AXButton", "AXDisclosureTriangle", "AXLink", "AXTextArea", "AXImage")
FEATURE_NAMES = (
    "conf", "is_yolo", "is_classic", *[f"type_{t}" for t in TYPES], "type_other",
    "log_w", "log_h", "aspect", "rel_area", "rel_cx", "rel_cy",
    "same_source_overlaps", "other_sources_agree", "best_other_conf",
    "interior_std", "edge_density", "outline_depth", "shadow_drop",
)


def union(sources: dict[str, list[dict[str, Any]]]) -> list[dict[str, Any]]:
    return [{**b, "source": name} for name, boxes in sources.items() for b in boxes]


def consensus_features(cands: list[dict[str, Any]], agree_iou: float = 0.3, overlap_iou: float = 0.5) -> list[dict[str, float]]:
    out = []
    for i, a in enumerate(cands):
        same = 0
        agree = 0
        best = 0.0
        for j, b in enumerate(cands):
            if i == j:
                continue
            v = iou(a["bbox"], b["bbox"])
            if b["source"] == a["source"]:
                same += v >= overlap_iou
            elif v >= agree_iou:
                agree += 1
                best = max(best, float(b.get("confidence", 0.0)))
        out.append({"same_source_overlaps": float(same), "other_sources_agree": float(agree), "best_other_conf": best})
    return out


def geometry_features(cand: dict[str, Any], width: int, height: int) -> dict[str, float]:
    x, y, w, h = cand["bbox"]
    w, h = max(float(w), 1.0), max(float(h), 1.0)
    return {
        "log_w": float(np.log(w)), "log_h": float(np.log(h)), "aspect": w / h, "rel_area": (w * h) / float(width * height),
        "rel_cx": (x + w / 2) / width, "rel_cy": (y + h / 2) / height,
    }


def pixel_features(gray: np.ndarray, bbox: list[float]) -> dict[str, float]:
    """Interior flatness, edge density inside the box, and the two depth cues (outline, drop shadow)."""
    height, width = gray.shape
    x, y, w, h = (int(round(v)) for v in bbox)
    x0, y0, x1, y1 = max(x, 0), max(y, 0), min(x + w, width), min(y + h, height)
    if x1 - x0 < 2 or y1 - y0 < 2:
        return {"interior_std": 0.0, "edge_density": 0.0, "outline_depth": 0.0, "shadow_drop": 0.0}
    patch = gray[y0:y1, x0:x1]
    import cv2

    from serves.ocr.controls import elevation_signals  # lazy: tiling and NMS must import without OpenCV (the GPU node's venv has none)

    edges = cv2.Canny(patch, 40, 110) if min(patch.shape) >= 3 else np.zeros_like(patch)
    signals = elevation_signals(gray, x0, y0, x1 - x0, y1 - y0)
    return {"interior_std": float(patch.std()), "edge_density": float((edges > 0).mean()), **signals}


def nms(cands: list[dict[str, Any]], score_key: str = "confidence", iou_threshold: float = 0.5) -> list[dict[str, Any]]:
    kept: list[dict[str, Any]] = []
    for cand in sorted(cands, key=lambda c: -float(c.get(score_key, 0.0))):
        if all(iou(cand["bbox"], k["bbox"]) < iou_threshold for k in kept):
            kept.append(cand)
    return kept


def label(cands: list[dict[str, Any]], truth_boxes: list[list[float]], iou_threshold: float = 0.5) -> list[int]:
    """1 when the candidate overlaps ANY truth box (duplicates are both positive; NMS removes them after scoring)."""
    return [int(any(iou(c["bbox"], t) >= iou_threshold for t in truth_boxes)) for c in cands]


def vector(cand: dict[str, Any], consensus: dict[str, float], geometry: dict[str, float], pixels: dict[str, float]) -> list[float]:
    typ = cand.get("type", "")
    values = {
        "conf": float(cand.get("confidence", 0.0)), "is_yolo": float(cand["source"] == "yolo"), "is_classic": float(cand["source"] == "classic"),
        **{f"type_{t}": float(typ == t) for t in TYPES}, "type_other": float(typ not in TYPES),
        **geometry, **consensus, **pixels,
    }
    return [values[name] for name in FEATURE_NAMES]
