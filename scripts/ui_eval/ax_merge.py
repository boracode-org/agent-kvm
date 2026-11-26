#!/usr/bin/env python3
"""Merge the operating system's accessibility tree with the pixel detector into one list of controls.

    from scripts.ui_eval.ax_merge import merge
    nodes = merge(ax_elements, detections, scale=1.0)

`ax_elements` are what the companion app reports (`role`, `title`, `x`, `y`, `w`, `h` in screen POINTS); `detections` are detector boxes (`type`, `bbox` = [x, y, w, h] in PIXELS,
`confidence`). Each result node has a `ref` (@k1, @k2 ... in reading order), `role`, `name`, `bbox` (pixels), `confidence` and a `source`:

  both      the tree and the detector agree on a control: the tree's role, name and exact box win; the detector's confidence is kept.
  ax        only the tree has it (off-screen-looking, tiny, or a style the detector misses).
  detector  only the detector has it: no name yet (OCR fills it in downstream).

Matching is greedy by IoU, best first, one detection to one tree node. Pure function, no I/O.
"""
from __future__ import annotations

from typing import Any

IOU_MIN = 0.5


def iou(a: list[float], b: list[float]) -> float:
    ax1, ay1, ax2, ay2 = a[0], a[1], a[0] + a[2], a[1] + a[3]
    bx1, by1, bx2, by2 = b[0], b[1], b[0] + b[2], b[1] + b[3]
    inter_w, inter_h = min(ax2, bx2) - max(ax1, bx1), min(ay2, by2) - max(ay1, by1)
    if inter_w <= 0 or inter_h <= 0:
        return 0.0
    inter = inter_w * inter_h
    return inter / (a[2] * a[3] + b[2] * b[3] - inter)


def _ax_box(element: dict[str, Any], scale: float) -> list[int]:
    return [round(element["x"] * scale), round(element["y"] * scale), round(element["w"] * scale), round(element["h"] * scale)]


def merge(ax_elements: list[dict[str, Any]], detections: list[dict[str, Any]], scale: float = 1.0, iou_min: float = IOU_MIN) -> list[dict[str, Any]]:
    tree = [{"box": _ax_box(e, scale), "role": e["role"], "name": e.get("title", "")} for e in ax_elements]
    pairs = sorted(((iou(t["box"], d["bbox"]), i, j) for i, t in enumerate(tree) for j, d in enumerate(detections)), reverse=True)
    used_tree: set[int] = set()
    used_det: set[int] = set()
    nodes: list[dict[str, Any]] = []
    for score, i, j in pairs:
        if score < iou_min:
            break
        if i in used_tree or j in used_det:
            continue
        used_tree.add(i)
        used_det.add(j)
        nodes.append({"role": tree[i]["role"], "name": tree[i]["name"], "bbox": tree[i]["box"], "confidence": detections[j].get("confidence", 1.0), "source": "both"})
    nodes += [{"role": t["role"], "name": t["name"], "bbox": t["box"], "confidence": 1.0, "source": "ax"} for i, t in enumerate(tree) if i not in used_tree]
    nodes += [{"role": d.get("type", ""), "name": "", "bbox": list(d["bbox"]), "confidence": d.get("confidence", 1.0), "source": "detector"} for j, d in enumerate(detections) if j not in used_det]
    nodes.sort(key=lambda n: (n["bbox"][1], n["bbox"][0]))
    for number, node in enumerate(nodes, start=1):
        node["ref"] = f"@k{number}"
    return nodes
