#!/usr/bin/env python3
"""Keep only boxes whose CENTRE lies in a horizontal band of the frame, in a truth file or a prediction file (both have frames[].boxes[].bbox = [x, y, w, h]).

    python3 -m scripts.ui_eval.region_filter IN.json OUT.json --y-min 0.05 --y-max 0.92 --fractions

Used to score the content area without the menu bar and dock, which are identical on every screen of one machine and so are the easiest boxes to learn. Apply the SAME band to the truth
and to the predictions before scoring. Input is not modified; other fields are kept.
"""
from __future__ import annotations

import argparse
import copy
import json
import sys
from pathlib import Path
from typing import Any


def filter_doc(doc: dict[str, Any], y_min: float, y_max: float, fractions: bool = False, heights: dict[str, float] | None = None) -> dict[str, Any]:
    """`heights` maps frame id -> height for files (predictions) whose frames carry none; a frame with no height anywhere is an error."""
    out = copy.deepcopy(doc)
    for frame in out["frames"]:
        if fractions:
            height = frame.get("height") or (heights or {}).get(frame["id"])
            if not height:
                raise ValueError(f"frame {frame['id']} has no height; pass --sizes TRUTH.json")
            lo, hi = y_min * height, y_max * height
        else:
            lo, hi = y_min, y_max
        frame["boxes"] = [b for b in frame["boxes"] if lo <= b["bbox"][1] + b["bbox"][3] / 2 <= hi]
    return out


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("source")
    parser.add_argument("dest")
    parser.add_argument("--y-min", type=float, required=True)
    parser.add_argument("--y-max", type=float, required=True)
    parser.add_argument("--fractions", action="store_true", help="--y-min/--y-max are fractions of each frame's height")
    parser.add_argument("--sizes", help="a truth file whose frames give each frame id's height (for prediction files that carry none)")
    args = parser.parse_args(argv)
    heights = {f["id"]: f["height"] for f in json.loads(Path(args.sizes).read_text())["frames"]} if args.sizes else None
    doc = filter_doc(json.loads(Path(args.source).read_text()), args.y_min, args.y_max, args.fractions, heights)
    Path(args.dest).write_text(json.dumps(doc))
    print(json.dumps({"frames": len(doc["frames"]), "boxes": sum(len(f["boxes"]) for f in doc["frames"])}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
