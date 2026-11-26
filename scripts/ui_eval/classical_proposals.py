#!/usr/bin/env python3
"""Classical, label-free box proposals for a screenshot (NumPy + SciPy only; no model, no GPU, no OpenCV).

    python3 -m scripts.ui_eval.classical_proposals --data DIR --out classical.json [--union DETECTOR.json --union-out union.json]

DIR holds `ground_truth.json` (for the frame list only) and `images/<frame id>.png`. Two proposers, treated like a document page:
  edge  connected components of the gradient map after a small dilation: outlines of bordered controls, icons, and whole lines of text (glyphs merge);
  flat  connected regions with no gradient: filled buttons, fields, cells.
Every proposal carries `source` and the same low `confidence`, so in a union with a detector they rank after every detector box. The output is the
score_boxes prediction format, so `score_boxes` gives the recall of classical alone, and of detector + classical (the ceiling an ensemble could reach).
`--union` keeps every detector box and adds a classical box only when no detector box already covers it (IoU >= 0.5). Records per-frame milliseconds.
"""
from __future__ import annotations

import argparse
import json
import sys
import time
from pathlib import Path
from typing import Any

import numpy as np
from scipy import ndimage

from scripts.ui_eval.score_boxes import iou

MIN_SIDE = 8
MAX_FRACTION = 0.25
EDGE_THRESHOLD = 40.0
CONFIDENCE = 0.01


def _boxes(mask: np.ndarray, source: str, frame_area: int) -> list[dict[str, Any]]:
    labelled, _ = ndimage.label(mask)
    out = []
    for sl in ndimage.find_objects(labelled):
        y, x = sl[0].start, sl[1].start
        h, w = sl[0].stop - y, sl[1].stop - x
        if w >= MIN_SIDE and h >= MIN_SIDE and w * h <= MAX_FRACTION * frame_area:
            out.append({"bbox": [x, y, w, h], "confidence": CONFIDENCE, "source": source})
    return out


def proposals(gray: np.ndarray) -> list[dict[str, Any]]:
    g = gray.astype(np.float32)
    magnitude = np.hypot(ndimage.sobel(g, axis=1), ndimage.sobel(g, axis=0))
    edges = magnitude > EDGE_THRESHOLD
    area = gray.shape[0] * gray.shape[1]
    merged = ndimage.binary_dilation(edges, structure=np.ones((3, 9), dtype=bool))  # wider than tall: joins glyphs along a line, not lines to each other
    found = _boxes(merged, "edge", area) + _boxes(~ndimage.binary_dilation(edges), "flat", area)
    kept: list[dict[str, Any]] = []
    for box in found:
        if all(iou(box["bbox"], k["bbox"]) < 0.9 for k in kept if abs(k["bbox"][0] - box["bbox"][0]) < 16 and abs(k["bbox"][1] - box["bbox"][1]) < 16):
            kept.append(box)
    return kept


def union(detector: list[dict[str, Any]], classical: list[dict[str, Any]], threshold: float = 0.5) -> list[dict[str, Any]]:
    out = list(detector)
    for box in classical:
        if all(iou(box["bbox"], d["bbox"]) < threshold for d in detector):
            out.append(box)
    return out


def main(argv: list[str] | None = None) -> int:
    from PIL import Image

    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--data", required=True)
    parser.add_argument("--out", required=True)
    parser.add_argument("--union")
    parser.add_argument("--union-out", dest="union_out")
    args = parser.parse_args(argv)
    data = Path(args.data)
    frames = [str(f["id"]) for f in json.loads((data / "ground_truth.json").read_text())["frames"]]
    out_frames, times = [], []
    for fid in frames:
        gray = np.asarray(Image.open(data / "images" / f"{fid}.png").convert("L"))
        started = time.perf_counter()
        boxes = proposals(gray)
        times.append((time.perf_counter() - started) * 1000)
        out_frames.append({"id": fid, "boxes": boxes, "ms": round(times[-1], 1)})
    summary = {"frames": len(frames), "median_ms": round(float(np.median(times)), 1), "mean_boxes": round(float(np.mean([len(f["boxes"]) for f in out_frames])), 1)}
    Path(args.out).write_text(json.dumps({"detector": "classical-edge-flat", "summary": summary, "frames": out_frames}))
    if args.union and args.union_out:
        detector = {str(f["id"]): f.get("boxes", []) for f in json.loads(Path(args.union).read_text())["frames"]}
        merged = [{"id": f["id"], "boxes": union(detector.get(f["id"], []), f["boxes"])} for f in out_frames]
        Path(args.union_out).write_text(json.dumps({"detector": "detector+classical", "frames": merged}))
    print(json.dumps(summary))
    return 0


if __name__ == "__main__":
    sys.exit(main())
