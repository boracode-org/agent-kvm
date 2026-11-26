#!/usr/bin/env python3
"""Concatenate the frames of several truth files (score_boxes format) into one. A frame id that appears twice is an error, never a silent overwrite.

    python3 -m scripts.ui_eval.merge_truth A.json B.json [...] --out merged.json
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path
from typing import Any


def merge(docs: list[dict[str, Any]]) -> dict[str, Any]:
    seen: set[str] = set()
    frames: list[dict[str, Any]] = []
    for doc in docs:
        for frame in doc["frames"]:
            fid = str(frame["id"])
            if fid in seen:
                raise ValueError(f"frame {fid} appears in more than one file")
            seen.add(fid)
            frames.append(frame)
    return {"frames": frames}


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("files", nargs="+")
    parser.add_argument("--out", required=True)
    args = parser.parse_args(argv)
    merged = merge([json.loads(Path(p).read_text()) for p in args.files])
    Path(args.out).write_text(json.dumps(merged))
    print(json.dumps({"frames": len(merged["frames"]), "boxes": sum(len(f["boxes"]) for f in merged["frames"])}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
