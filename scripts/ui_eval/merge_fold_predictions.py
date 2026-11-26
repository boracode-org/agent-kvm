#!/usr/bin/env python3
"""Merge per-fold held-out predictions into ONE score_boxes prediction file covering every frame exactly once.

    python3 -m scripts.ui_eval.merge_fold_predictions --truth real15_broad.json --out merged.json fold0.json fold1.json

Every frame of the truth file must be predicted by exactly one fold (held out once); a frame predicted twice or never is an error, so a merged number cannot quietly include a frame the model trained on.
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path
from typing import Any


def merge(paths: list[Path], expected: list[str]) -> dict[str, Any]:
    frames: dict[str, dict[str, Any]] = {}
    settings = []
    for path in paths:
        doc = json.loads(path.read_text())
        settings.append({"file": path.name, **doc.get("settings", {})})
        for frame in doc["frames"]:
            if frame["id"] in frames:
                raise ValueError(f"frame {frame['id']} is predicted by more than one fold")
            frames[frame["id"]] = frame
    missing = [i for i in expected if i not in frames]
    if missing:
        raise ValueError(f"no fold predicted frame(s) {', '.join(missing)}")
    return {"detector": "dfine-tiles-real-finetune-cv", "settings": {"folds": settings}, "frames": [frames[i] for i in expected]}


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--truth", required=True)
    parser.add_argument("--out", required=True)
    parser.add_argument("folds", nargs="+")
    args = parser.parse_args(argv)
    expected = [f["id"] for f in json.loads(Path(args.truth).read_text())["frames"]]
    Path(args.out).write_text(json.dumps(merge([Path(p) for p in args.folds], expected)))
    print(json.dumps({"frames": len(expected), "folds": len(args.folds)}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
