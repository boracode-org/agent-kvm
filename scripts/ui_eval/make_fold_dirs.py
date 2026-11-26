#!/usr/bin/env python3
"""Split a predict folder (images/ + ground_truth.json) into APP-GROUPED cross-validation folds: fold<i>/train and fold<i>/test, each its own images/ + ground_truth.json.

    python3 -m scripts.ui_eval.make_fold_dirs --data real15_data --out real15_folds --folds 3

Frames that share an app layout (same window size, shared boxes) always land on the same side, so a held-out frame is never a near-twin of a training frame; every frame is held out exactly once.
Images are hard-linked when possible (no second copy), else copied. Read-only on the source.
"""
from __future__ import annotations

import argparse
import json
import os
import shutil
import sys
from pathlib import Path
from typing import Any

from scripts.ui_eval.app_groups import SHARE, folds_by_group, groups


def _write(frames: list[dict[str, Any]], data: Path, dest: Path) -> None:
    (dest / "images").mkdir(parents=True, exist_ok=True)
    for f in frames:
        src, dst = data / "images" / f"{f['id']}.png", dest / "images" / f"{f['id']}.png"
        if dst.exists():
            continue
        try:
            os.link(src, dst)
        except OSError:
            shutil.copyfile(src, dst)
    (dest / "ground_truth.json").write_text(json.dumps({"frames": frames}))


def make(data: Path, out: Path, k: int, share: float = SHARE) -> list[str]:
    truth = json.loads((data / "ground_truth.json").read_text())
    by_id = {f["id"]: f for f in truth["frames"]}
    names = []
    for i, (train_ids, test_ids) in enumerate(folds_by_group(groups(truth, share), k)):
        name = f"fold{i}"
        _write([by_id[x] for x in sorted(train_ids)], data, out / name / "train")
        _write([by_id[x] for x in sorted(test_ids)], data, out / name / "test")
        names.append(name)
    return names


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--data", required=True)
    parser.add_argument("--out", required=True)
    parser.add_argument("--folds", type=int, default=3)
    parser.add_argument("--share", type=float, default=SHARE, help="fraction of boxes that must repeat for two frames to be one group (use 0.6+ on full-screen real frames, which all share a dock and menu bar)")
    args = parser.parse_args(argv)
    names = make(Path(args.data), Path(args.out), args.folds, args.share)
    sizes = {n: len(json.loads((Path(args.out) / n / "test" / "ground_truth.json").read_text())["frames"]) for n in names}
    print(json.dumps({"folds": names, "test_frames_per_fold": sizes}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
