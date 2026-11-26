#!/usr/bin/env python3
"""Inventory real KVM captures: size, sha256, exact-duplicate groups and near-duplicates, so a labelled set uses distinct frames only.

    python3 -m scripts.ui_eval.real_frames DIR [DIR ...] --out manifest.json [--near 6]

Every .jpg/.png under each DIR is listed with its pixel size and sha256. Frames with the same sha256 form an exact group; frames whose 16x16 grayscale
thumbnails differ by a mean of at most `--near` grey levels form a near group (same screen, a cursor or clock changed). `distinct` keeps the first frame
of every near group, largest file first. Read-only.
"""
from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path
from typing import Any

from PIL import Image

THUMB = 16


def thumbnail(path: Path) -> list[int]:
    with Image.open(path) as image:
        return list(image.convert("L").resize((THUMB, THUMB)).getdata())


def distance(a: list[int], b: list[int]) -> float:
    return sum(abs(x - y) for x, y in zip(a, b)) / len(a)


def group_near(items: list[dict[str, Any]], threshold: float) -> list[list[int]]:
    """Indexes grouped greedily: an item joins the first group whose first member is within `threshold`."""
    groups: list[list[int]] = []
    for index, item in enumerate(items):
        for group in groups:
            if distance(items[group[0]]["thumb"], item["thumb"]) <= threshold:
                group.append(index)
                break
        else:
            groups.append([index])
    return groups


def inventory(directories: list[Path], near: float) -> dict[str, Any]:
    items: list[dict[str, Any]] = []
    for directory in directories:
        for path in sorted(directory.rglob("*")):
            if path.suffix.lower() not in {".jpg", ".jpeg", ".png"} or not path.is_file():
                continue
            with Image.open(path) as image:
                width, height = image.size
            items.append({"path": str(path), "bytes": path.stat().st_size, "width": width, "height": height, "sha256": hashlib.sha256(path.read_bytes()).hexdigest(), "thumb": thumbnail(path)})
    items.sort(key=lambda item: -item["bytes"])
    groups = group_near(items, near)
    distinct = [items[group[0]]["path"] for group in groups]
    exact = len({item["sha256"] for item in items})
    return {
        "frames": len(items),
        "exact_distinct": exact,
        "near_groups": len(groups),
        "sizes": sorted({(item["width"], item["height"]) for item in items}),
        "distinct": distinct,
        "items": [{key: value for key, value in item.items() if key != "thumb"} for item in items],
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directories", nargs="+")
    parser.add_argument("--out", required=True)
    parser.add_argument("--near", type=float, default=6.0)
    args = parser.parse_args(argv)
    result = inventory([Path(d) for d in args.directories], args.near)
    Path(args.out).write_text(json.dumps(result, indent=1, default=list))
    print(json.dumps({key: result[key] for key in ("frames", "exact_distinct", "near_groups", "sizes")}, default=list))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
