#!/usr/bin/env python3
"""Survey the GroundCUA annotation files: which categories exist, how many elements are uncategorised, boxes per frame.

    python3 -m scripts.ui_eval.groundcua survey DATA_DIR [--max-files 3000]

GroundCUA (MIT, ServiceNow/GroundCUA): `data/<platform>/<sha256>.json` is a list of `{image_path, bbox [x1,y1,x2,y2], text, category?, id}`
and `images/<platform>/<sha256>.png` the screenshot. The card says `category` is present for only about half the elements and does not
list the vocabulary, so the mapping to our four control roles is decided from this survey, not guessed. Read-only, bounded.
"""
from __future__ import annotations

import argparse
import json
import sys
from collections import Counter
from pathlib import Path
from typing import Any


def to_xywh(bbox: list[float]) -> list[float] | None:
    x1, y1, x2, y2 = bbox
    w, h = x2 - x1, y2 - y1
    return [x1, y1, w, h] if w > 1 and h > 1 else None


def survey(data_dir: Path, max_files: int = 3000) -> dict[str, Any]:
    categories: Counter[str] = Counter()
    platforms: Counter[str] = Counter()
    elements = uncategorised = unreadable = frames = 0
    for path in sorted(data_dir.glob("*/*.json"))[:max_files]:
        try:
            items = json.loads(path.read_text())
            if not isinstance(items, list):
                raise ValueError("not a list")
        except (OSError, ValueError):
            unreadable += 1
            continue
        frames += 1
        platforms[path.parent.name] += 1
        for item in items:
            elements += 1
            category = item.get("category")
            if category:
                categories[str(category)] += 1
            else:
                uncategorised += 1
    return {"frames": frames, "elements": elements, "uncategorised": uncategorised, "unreadable": unreadable,
            "categories": dict(categories.most_common()), "platforms": dict(platforms)}


CONTROL_CATEGORIES = frozenset({"Button", "Menu", "Navigation", "Input Elements"})


def role(category: str | None) -> str:
    """Two classes: an interactive category is a `control`; everything else, including the 41% with no category, is `other`.

    Every element stays labelled: dropping the others would make real (uncategorised) controls look like background to the detector.
    """
    return "control" if category in CONTROL_CATEGORIES else "other"


def convert(root: Path, out: Path, max_frames: int = 20000, per_platform: int | None = None) -> dict[str, int]:
    """Write OUT/ground_truth.json (score_boxes format, types control/other) and OUT/images/<platform>__<hash>.png symlinks.

    `per_platform` caps frames per software platform so a small sample covers many applications, not the first few alphabetically.
    """
    from PIL import Image

    (out / "images").mkdir(parents=True, exist_ok=True)
    frames: list[dict[str, Any]] = []
    counts = {"control": 0, "other": 0, "skipped_degenerate": 0}
    taken: Counter[str] = Counter()
    for ann in sorted((root / "data").glob("*/*.json")):
        if len(frames) >= max_frames:
            break
        if per_platform is not None and taken[ann.parent.name] >= per_platform:
            continue
        image = root / "images" / ann.parent.name / f"{ann.stem}.png"
        try:
            items = json.loads(ann.read_text())
            if not isinstance(items, list) or not image.is_file():
                continue
            with Image.open(image) as im:
                width, height = im.size
        except (OSError, ValueError):
            continue
        boxes = []
        for item in items:
            xywh = to_xywh(item["bbox"]) if len(item.get("bbox", [])) == 4 else None
            if xywh is None:
                counts["skipped_degenerate"] += 1
                continue
            kind = role(item.get("category"))
            counts[kind] += 1
            boxes.append({"bbox": xywh, "type": kind})
        taken[ann.parent.name] += 1
        frame_id = f"{ann.parent.name}__{ann.stem}"
        link = out / "images" / f"{frame_id}.png"
        if not link.exists():
            link.symlink_to(image)
        frames.append({"id": frame_id, "width": width, "height": height, "boxes": boxes})
    (out / "ground_truth.json").write_text(json.dumps({"frames": frames}))
    return {"frames": len(frames), "boxes": counts["control"] + counts["other"], **counts}


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("command", choices=("survey", "convert"))
    parser.add_argument("data_dir")
    parser.add_argument("--out")
    parser.add_argument("--max-files", type=int, default=3000)
    parser.add_argument("--max-frames", type=int, default=20000)
    parser.add_argument("--per-platform", type=int, default=None)
    args = parser.parse_args(argv)
    if args.command == "survey":
        print(json.dumps(survey(Path(args.data_dir) / "data" if (Path(args.data_dir) / "data").is_dir() else Path(args.data_dir), args.max_files), indent=1))
        return 0
    if not args.out:
        print("groundcua: convert needs --out", file=sys.stderr)
        return 2
    print(json.dumps(convert(Path(args.data_dir), Path(args.out), args.max_frames, args.per_platform)))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
