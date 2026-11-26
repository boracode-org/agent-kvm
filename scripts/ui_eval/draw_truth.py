#!/usr/bin/env python3
"""Draw one frame's truth (or prediction) boxes over its image, colour by role, so labels can be checked by eye.

    python3 -m scripts.ui_eval.draw_truth TRUTH.json FRAME_ID --image FRAME.jpg --out overlay.png [--crop X,Y,W,H] [--scale 2]

Colours: AXButton red, AXLink blue, AXTextArea green, AXDisclosureTriangle orange. Read-only on the inputs.
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path
from typing import Any

from PIL import Image, ImageDraw

COLOURS = {"AXButton": (230, 40, 40), "AXLink": (40, 90, 240), "AXTextArea": (20, 170, 60), "AXDisclosureTriangle": (240, 140, 0)}


def draw(image_path: Path, boxes: list[dict[str, Any]]) -> Image.Image:
    image = Image.open(image_path).convert("RGB")
    pen = ImageDraw.Draw(image)
    for box in boxes:
        x, y, w, h = box["bbox"]
        pen.rectangle((x, y, x + w, y + h), outline=COLOURS.get(box.get("type", ""), (255, 0, 255)), width=1)
    return image


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("truth")
    parser.add_argument("frame_id")
    parser.add_argument("--image", required=True)
    parser.add_argument("--out", required=True)
    parser.add_argument("--crop", help="X,Y,W,H region to keep")
    parser.add_argument("--scale", type=float, default=1.0)
    args = parser.parse_args(argv)
    frames = {f["id"]: f for f in json.loads(Path(args.truth).read_text())["frames"]}
    image = draw(Path(args.image), frames[args.frame_id]["boxes"])
    if args.crop:
        x, y, w, h = (int(v) for v in args.crop.split(","))
        image = image.crop((x, y, x + w, y + h))
    if args.scale != 1.0:
        image = image.resize((int(image.width * args.scale), int(image.height * args.scale)), Image.LANCZOS)
    image.save(args.out)
    return 0


if __name__ == "__main__":
    sys.exit(main())
