#!/usr/bin/env python3
"""Look at the false positives: draw predictions that touch NO labelled control (red) over the labelled controls (green), on the real frame.

    python3 -m scripts.ui_eval.fp_audit_sheet TRUTH.json PREDICTIONS.json --list [--min-conf 0.5] [--top 4]
    python3 -m scripts.ui_eval.fp_audit_sheet TRUTH.json PREDICTIONS.json --images DIR --out DIR2 [--min-conf 0.5] [--top 4] [--scale 1]

`--list` prints the frames with the most such predictions (so only those images need fetching); the second form writes one PNG per frame, named <frame>.png, from DIR/<frame>.png.
A red box on a real control means the label set is incomplete (precision is understated); a red box on empty background or text means the detector hallucinated it.
Read-only: it writes only the PNGs.
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path
from typing import Any

from PIL import Image, ImageDraw

from scripts.ui_eval.score_boxes import iou

RED = (230, 30, 30)
GREEN = (20, 170, 60)


def unmatched(truth: dict[str, Any], predicted: dict[str, Any], min_conf: float = 0.5) -> dict[str, list[dict[str, Any]]]:
    """Per frame, the predictions at or above min_conf that overlap NO truth box at all and are not inside one."""
    truths = {str(f["id"]): [b["bbox"] for b in f.get("boxes", [])] for f in truth["frames"]}
    out: dict[str, list[dict[str, Any]]] = {}
    for frame in predicted["frames"]:
        fid = str(frame["id"])
        boxes = truths.get(fid, [])
        for p in frame.get("boxes", []):
            if float(p.get("confidence", 0.0)) < min_conf:
                continue
            x, y, w, h = p["bbox"]
            touches = any(iou(p["bbox"], t) > 0.0 or (t[0] <= x and t[1] <= y and x + w <= t[0] + t[2] and y + h <= t[1] + t[3]) for t in boxes)
            if not touches:
                out.setdefault(fid, []).append(p)
    return out


def top_frames(found: dict[str, list[Any]], n: int) -> list[str]:
    return [fid for fid, _ in sorted(found.items(), key=lambda kv: (-len(kv[1]), kv[0]))[:n]]


def render(image: Image.Image, truth_boxes: list[dict[str, Any]], unmatched_boxes: list[dict[str, Any]], out: Path, scale: int = 1) -> None:
    canvas = image.convert("RGB").resize((image.width * scale, image.height * scale))
    draw = ImageDraw.Draw(canvas)
    for boxes, colour in ((truth_boxes, GREEN), (unmatched_boxes, RED)):
        for b in boxes:
            x, y, w, h = (v * scale for v in b["bbox"])
            draw.rectangle([x, y, x + w, y + h], outline=colour, width=2)
    canvas.save(out)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("truth")
    parser.add_argument("predictions")
    parser.add_argument("--min-conf", type=float, default=0.5)
    parser.add_argument("--top", type=int, default=4)
    parser.add_argument("--list", action="store_true")
    parser.add_argument("--images")
    parser.add_argument("--out")
    parser.add_argument("--scale", type=int, default=1)
    args = parser.parse_args(argv)
    truth = json.loads(Path(args.truth).read_text())
    found = unmatched(truth, json.loads(Path(args.predictions).read_text()), args.min_conf)
    frames = top_frames(found, args.top)
    if args.list:
        for fid in frames:
            print(f"{fid}\t{len(found[fid])}")
        return 0
    if not (args.images and args.out):
        parser.error("--images and --out are required unless --list")
    out_dir = Path(args.out)
    out_dir.mkdir(parents=True, exist_ok=True)
    truth_by = {str(f["id"]): f.get("boxes", []) for f in truth["frames"]}
    for fid in frames:
        render(Image.open(Path(args.images) / f"{fid}.png"), truth_by.get(fid, []), found[fid], out_dir / f"{fid}.png", args.scale)
        print(out_dir / f"{fid}.png")
    return 0


if __name__ == "__main__":
    sys.exit(main())
