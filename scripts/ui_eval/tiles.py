"""Native-resolution tiling for small-element detection (Fable plan step 2).

Controls are often 12-20 px; downscaling a 3000 px frame to a detector's input erases them (YOLO at 1280 px found more than at 640).
So a detector is trained and run on overlapping tiles at native resolution, then the per-tile boxes are mapped back and merged.
Pure functions: no imaging library needed here.
"""
from __future__ import annotations

from typing import Any

from scripts.ui_eval.candidates import nms

CLASSES = ("AXButton", "AXDisclosureTriangle", "AXLink", "AXTextArea")  # the four control roles; AXImage is not a control
Tile = tuple[int, int, int, int]  # x, y, width, height


def class_id(name: str) -> int:
    if name not in CLASSES:
        raise ValueError(f"{name} is not one of the control roles {CLASSES}")
    return CLASSES.index(name)


def _starts(length: int, size: int, overlap: float) -> list[int]:
    if length <= size:
        return [0]
    step = max(1, int(size * (1 - overlap)))
    starts = list(range(0, length - size, step)) + [length - size]
    return sorted(set(starts))


def tile_grid(width: int, height: int, size: int = 1024, overlap: float = 0.2) -> list[Tile]:
    xs, ys = _starts(width, size, overlap), _starts(height, size, overlap)
    return [(x, y, min(size, width - x), min(size, height - y)) for y in ys for x in xs]


def boxes_in_tile(boxes: list[dict[str, Any]], tile: Tile, min_visible: float = 0.6) -> list[dict[str, Any]]:
    """Boxes clipped to the tile and shifted to tile coordinates; a box with less than `min_visible` of its area inside is dropped."""
    tx, ty, tw, th = tile
    out = []
    for box in boxes:
        x, y, w, h = box["bbox"]
        x0, y0, x1, y1 = max(x, tx), max(y, ty), min(x + w, tx + tw), min(y + h, ty + th)
        if x1 <= x0 or y1 <= y0 or w <= 0 or h <= 0:
            continue
        if (x1 - x0) * (y1 - y0) / (w * h) < min_visible:
            continue
        out.append({**box, "bbox": [x0 - tx, y0 - ty, x1 - x0, y1 - y0]})
    return out


def boxes_to_frame(boxes: list[dict[str, Any]], tile: Tile) -> list[dict[str, Any]]:
    tx, ty, _, _ = tile
    return [{**b, "bbox": [b["bbox"][0] + tx, b["bbox"][1] + ty, b["bbox"][2], b["bbox"][3]]} for b in boxes]


def merge(boxes: list[dict[str, Any]], iou_threshold: float = 0.5) -> list[dict[str, Any]]:
    """Per-tile detections in frame coordinates, with the overlap region's duplicates removed (highest confidence kept)."""
    return nms(boxes, "confidence", iou_threshold)
