#!/usr/bin/env python3
"""Pixel evidence for each detector proposal (NumPy + SciPy; CPU; no model): what is INSIDE the box, on its border and just outside it.

    python3 -m scripts.ui_eval.pixel_features --pool POOL.json --images DIR --out pixels.json

POOL.json is a detector (or pooled ensemble) prediction file; DIR holds `<frame id>.png`. Output: {"names": [...], "frames": {frame id: [[feature, ...] per box, in the file's box order]}}.
Every feature is a ratio or a luminance difference, so it means the same on a 1080p KVM frame and a 3456-wide retina screenshot and cannot encode where on the screen an app puts things:
  interior_edge     share of interior pixels that are edges (an empty cell is near 0, a text field or icon is high);
  interior_std      luminance spread inside (flat fill is low);
  border_edge       share of a thin ring on the box outline that is edge (a real control or cell has a drawn border);
  edge_ratio        border_edge over interior_edge: a drawn outline around emptiness;
  ring_contrast     |mean inside - mean of a thin ring just outside| (how much the box stands out of its surround);
  below_minus_above mean of the strip under the box minus the strip above it (a drop shadow makes this negative; Apple's depth cue);
  mean_gray         mean luminance inside.
Boxes are clipped to the image; one integral image per quantity makes every box O(1).
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path
from typing import Any

import numpy as np
from scipy import ndimage

EDGE_THRESHOLD = 40.0
NAMES = ("interior_edge", "interior_std", "border_edge", "edge_ratio", "ring_contrast", "below_minus_above", "mean_gray")
RING = 4
LINE = 2


def _integral(a: np.ndarray) -> np.ndarray:
    return np.pad(a.astype(np.float64).cumsum(0).cumsum(1), ((1, 0), (1, 0)))


def _sum(i: np.ndarray, x0: float, y0: float, x1: float, y1: float) -> tuple[float, float]:
    h, w = i.shape[0] - 1, i.shape[1] - 1
    x0, x1 = int(max(0, min(w, x0))), int(max(0, min(w, x1)))
    y0, y1 = int(max(0, min(h, y0))), int(max(0, min(h, y1)))
    if x1 <= x0 or y1 <= y0:
        return 0.0, 0.0
    return float(i[y1, x1] - i[y0, x1] - i[y1, x0] + i[y0, x0]), float((x1 - x0) * (y1 - y0))


def _mean(i: np.ndarray, x0: float, y0: float, x1: float, y1: float, default: float = 0.0) -> float:
    total, area = _sum(i, x0, y0, x1, y1)
    return total / area if area else default


def _ring_mean(i: np.ndarray, outer: tuple[float, ...], inner: tuple[float, ...]) -> float:
    s_out, a_out = _sum(i, *outer)
    s_in, a_in = _sum(i, *inner)
    return (s_out - s_in) / (a_out - a_in) if a_out - a_in > 0 else 0.0


def box_features(gray: np.ndarray, boxes: list[list[float]]) -> np.ndarray:
    g = gray.astype(np.float32)
    edge = (np.hypot(ndimage.sobel(g, axis=1), ndimage.sobel(g, axis=0)) > EDGE_THRESHOLD).astype(np.float32)
    ie, ig, ig2 = _integral(edge), _integral(g), _integral(g * g)
    out = np.zeros((len(boxes), len(NAMES)), dtype=np.float32)
    for k, (x, y, w, h) in enumerate(boxes):
        x1, y1 = x + w, y + h
        inset = min(LINE, w / 4, h / 4)
        inner = (x + inset, y + inset, x1 - inset, y1 - inset)
        interior_edge = _mean(ie, *inner)
        mean_in = _mean(ig, *inner, default=_mean(ig, x, y, x1, y1))
        var = max(_mean(ig2, *inner, default=0.0) - mean_in ** 2, 0.0)
        border_edge = _ring_mean(ie, (x - LINE, y - LINE, x1 + LINE, y1 + LINE), (x + LINE, y + LINE, x1 - LINE, y1 - LINE)) if w > 2 * LINE and h > 2 * LINE else interior_edge
        ring = _ring_mean(ig, (x - RING, y - RING, x1 + RING, y1 + RING), (x, y, x1, y1))
        below = _mean(ig, x, y1, x1, y1 + RING, default=mean_in)
        above = _mean(ig, x, y - RING, x1, y, default=mean_in)
        out[k] = (interior_edge, var ** 0.5, border_edge, border_edge / (interior_edge + 0.02), abs(mean_in - ring), below - above, mean_in)
    return out


def main(argv: list[str] | None = None) -> int:
    from PIL import Image

    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--pool", required=True)
    parser.add_argument("--images", required=True)
    parser.add_argument("--out", required=True)
    args = parser.parse_args(argv)
    pool = json.loads(Path(args.pool).read_text())
    frames: dict[str, Any] = {}
    for frame in pool["frames"]:
        gray = np.asarray(Image.open(Path(args.images) / f"{frame['id']}.png").convert("L"))
        frames[str(frame["id"])] = np.round(box_features(gray, [b["bbox"] for b in frame.get("boxes", [])]), 4).tolist()
    Path(args.out).write_text(json.dumps({"names": list(NAMES), "frames": frames}))
    print(json.dumps({"frames": len(frames), "boxes": sum(len(v) for v in frames.values())}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
