#!/usr/bin/env python3
"""Export labelled real frames from the Screen2AX-Element dataset (macOS app screenshots) as images + ground truth.

    python3 -m scripts.ui_eval.screen2ax PARQUET OUT_DIR [--limit 50] [--classes controls|all]

Dataset: macpaw-research/Screen2AX-Element (apache-2.0, 158 test screenshots, boxes `[x_min, y_min, x_max, y_max]`,
classes AXButton, AXDisclosureTriangle, AXLink, AXTextArea, AXImage). "Controls" is defined here as the four INTERACTIVE
classes (AXButton, AXDisclosureTriangle, AXLink, AXTextArea); AXImage is not a control. This definition is the
operator's to change: it decides what the 0.8 / 0.7 goal means.

Selection is deterministic and not cherry-picked: frames are ordered by sha256 of their id and the first `--limit` that
have at least one box of the requested classes are kept, so the same 50 frames come out whatever the file order.
Writes OUT_DIR/images/<id>.png and OUT_DIR/ground_truth.json in the `score_boxes.py` format.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import sys
from collections import Counter
from pathlib import Path
from typing import Any, Iterable

CONTROL_CLASSES = frozenset({"AXButton", "AXDisclosureTriangle", "AXLink", "AXTextArea"})
ALL_CLASSES = CONTROL_CLASSES | {"AXImage"}


def _frame(row: dict[str, Any], classes: frozenset[str]) -> dict[str, Any]:
    objects = row["objects"]
    boxes, cats = objects["bbox"], objects["category"]
    if len(boxes) != len(cats):
        raise ValueError(f"frame {row['id']}: bbox/category lengths differ ({len(boxes)} vs {len(cats)})")
    width, height = int(row["width"]), int(row["height"])
    kept = []
    for (x0, y0, x1, y1), cat in zip(boxes, cats):
        if cat not in classes:
            continue
        x0, y0, x1, y1 = max(0, x0), max(0, y0), min(width, x1), min(height, y1)
        if x1 > x0 and y1 > y0:
            kept.append({"bbox": [x0, y0, x1 - x0, y1 - y0], "type": cat})
    return {"id": str(row["id"]), "width": width, "height": height, "boxes": kept}


def rows_to_ground_truth(rows: Iterable[dict[str, Any]], classes: frozenset[str] = CONTROL_CLASSES, limit: int | None = None) -> dict[str, Any]:
    frames = [f for f in (_frame(r, classes) for r in rows) if f["boxes"]]
    frames.sort(key=lambda f: hashlib.sha256(f["id"].encode()).hexdigest())
    return {"frames": frames[:limit] if limit else frames}


def class_counts(gt: dict[str, Any]) -> dict[str, int]:
    return dict(Counter(b["type"] for f in gt["frames"] for b in f["boxes"]))


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("parquet")
    parser.add_argument("out_dir")
    parser.add_argument("--limit", type=int, default=50)
    parser.add_argument("--classes", choices=("controls", "all"), default="controls")
    args = parser.parse_args(argv)
    try:
        import io

        import pyarrow.parquet as pq
        from PIL import Image
    except ImportError as exc:
        print(f"screen2ax: needs pyarrow and pillow ({exc})", file=sys.stderr)
        return 2
    table = pq.read_table(args.parquet).to_pylist()
    rows = []
    images: dict[str, bytes] = {}
    for index, record in enumerate(table):
        image_bytes = record["image"]["bytes"]
        rid = f"s2ax-{hashlib.sha256(image_bytes).hexdigest()[:12]}"  # content-addressed: stable across file order and reruns
        with Image.open(io.BytesIO(image_bytes)) as im:
            width, height = im.size
        images[rid] = image_bytes
        rows.append({"id": rid, "width": width, "height": height, "objects": record["objects"]})
    gt = rows_to_ground_truth(rows, CONTROL_CLASSES if args.classes == "controls" else ALL_CLASSES, args.limit)
    out = Path(args.out_dir)
    (out / "images").mkdir(parents=True, exist_ok=True)
    for frame in gt["frames"]:
        with Image.open(io.BytesIO(images[frame["id"]])) as im:
            im.convert("RGB").save(out / "images" / f"{frame['id']}.png")
    (out / "ground_truth.json").write_text(json.dumps(gt, indent=1))
    print(json.dumps({"frames": len(gt["frames"]), "boxes": sum(len(f["boxes"]) for f in gt["frames"]), "classes": class_counts(gt), "source_rows": len(rows)}))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
