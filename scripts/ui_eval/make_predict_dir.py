#!/usr/bin/env python3
"""Build the folder `train_detector --predict` reads from real frames: `images/<id>.png` for every frame in a truth file, plus a copy of that truth as `ground_truth.json`.

    python3 -m scripts.ui_eval.make_predict_dir --frames DIR --truth real15_broad.json --out DATA_DIR

Frames may be .png or .jpg; each is re-saved as PNG under its id. A truth frame with no image is an error. Read-only on the sources.
"""
from __future__ import annotations

import argparse
import json
import shutil
import sys
from pathlib import Path

from PIL import Image


def make(frames: Path | list[Path], truth: Path, out: Path) -> list[str]:
    """`frames` is one folder or several; a frame id is looked up in each in order."""
    folders = [frames] if isinstance(frames, Path) else list(frames)
    ids = [f["id"] for f in json.loads(truth.read_text())["frames"]]
    (out / "images").mkdir(parents=True, exist_ok=True)
    for frame_id in ids:
        source = next((p for folder in folders for p in (folder / f"{frame_id}.png", folder / f"{frame_id}.jpg", folder / f"{frame_id}.jpeg") if p.exists()), None)
        if source is None:
            raise FileNotFoundError(f"no image for frame {frame_id} in {', '.join(str(f) for f in folders)}")
        Image.open(source).convert("RGB").save(out / "images" / f"{frame_id}.png")
    shutil.copyfile(truth, out / "ground_truth.json")
    return ids


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--frames", required=True, nargs="+", help="one or more folders holding <id>.png/.jpg")
    parser.add_argument("--truth", required=True)
    parser.add_argument("--out", required=True)
    args = parser.parse_args(argv)
    print(json.dumps({"frames": make([Path(f) for f in args.frames], Path(args.truth), Path(args.out))}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
