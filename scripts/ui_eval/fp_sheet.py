#!/usr/bin/env python3
"""Contact sheet of the most confident predictions that match no ground-truth box, to see whether they are real unlabelled controls.

    python3 -m scripts.ui_eval.fp_sheet TRUTH PREDICTIONS IMAGES_DIR OUT.png [--min-conf 0.6] [--limit 48] [--cell 200] [--columns 6] [--types AXButton,...]

Each tile is the predicted box (red) with surrounding context. If many confident "false positives" are real buttons the ground truth omits,
precision on this set is capped by the labels, not by the detector. A missing image raises. Read-only.
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path
from typing import Any

from PIL import Image, ImageDraw, ImageFont

from scripts.ui_eval.audit import review
from scripts.ui_eval.score_boxes import filter_types

CONTEXT = 0.6  # margin around the box, as a fraction of its larger side


def cells(truth: dict[str, Any], predicted: dict[str, Any], images: Path, min_conf: float, limit: int) -> list[dict[str, Any]]:
    unmatched = sorted(review(truth, predicted, min_conf)["unmatched_confident"], key=lambda b: -float(b["confidence"]))[:limit]
    for item in unmatched:
        if not (images / f"{item['frame']}.png").is_file():
            raise FileNotFoundError(f"no image for frame {item['frame']} in {images}")
    return unmatched


def tile(images: Path, item: dict[str, Any], cell: int, label: str | None = None) -> Image.Image:
    """One tile: the box in red with context. `label` defaults to `type confidence`; pass an id to keep a reviewer blind to both."""
    x, y, w, h = item["bbox"]
    pad = CONTEXT * max(w, h, 24)
    with Image.open(images / f"{item['frame']}.png") as image:
        left, top = max(0, int(x - pad)), max(0, int(y - pad))
        right, bottom = min(image.width, int(x + w + pad)), min(image.height, int(y + h + pad))
        crop = image.convert("RGB").crop((left, top, max(right, left + 1), max(bottom, top + 1)))
    scale = cell / max(crop.width, crop.height)
    crop = crop.resize((max(1, int(crop.width * scale)), max(1, int(crop.height * scale))))
    ImageDraw.Draw(crop).rectangle([(x - left) * scale, (y - top) * scale, (x + w - left) * scale, (y + h - top) * scale], outline="red", width=2)
    canvas = Image.new("RGB", (cell, cell), "white")
    canvas.paste(crop, (0, 0))
    text = label if label is not None else f"{item.get('type', '?')} {float(item['confidence']):.2f}"
    try:
        font = ImageFont.load_default(size=16)
    except TypeError:  # an older Pillow has only the fixed small font
        font = ImageFont.load_default()
    ImageDraw.Draw(canvas).text((3, cell - 20), text, fill="blue", font=font)
    return canvas


def write_sheet(truth: dict[str, Any], predicted: dict[str, Any], images: Path, out: Path, min_conf: float = 0.6, limit: int = 48, cell: int = 200, columns: int = 6) -> int:
    items = cells(truth, predicted, images, min_conf, limit)
    rows = max(1, -(-len(items) // columns))
    sheet = Image.new("RGB", (cell * columns if len(items) >= columns else cell * max(len(items), 1), cell * rows), "white")
    for index, item in enumerate(items):
        sheet.paste(tile(images, item, cell), ((index % columns) * cell, (index // columns) * cell))
    out.parent.mkdir(parents=True, exist_ok=True)
    sheet.save(out)
    return len(items)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    for name in ("truth", "predictions", "images", "out"):
        parser.add_argument(name)
    parser.add_argument("--min-conf", type=float, default=0.6)
    parser.add_argument("--limit", type=int, default=48)
    parser.add_argument("--cell", type=int, default=200)
    parser.add_argument("--columns", type=int, default=6)
    parser.add_argument("--types", default="")
    args = parser.parse_args(argv)
    try:
        truth = json.loads(Path(args.truth).read_text())
        predicted = json.loads(Path(args.predictions).read_text())
        if args.types:
            predicted = filter_types(predicted, set(args.types.split(",")))
        count = write_sheet(truth, predicted, Path(args.images), Path(args.out), args.min_conf, args.limit, args.cell, args.columns)
    except (OSError, ValueError, KeyError) as exc:
        print(f"fp_sheet: {exc}", file=sys.stderr)
        return 2
    print(json.dumps({"cells": count, "out": args.out}))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
