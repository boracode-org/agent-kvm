#!/usr/bin/env python3
"""Keep only the frames of a truth or prediction file that another truth file also contains.

    python3 -m scripts.ui_eval.subset_frames SOURCE.json --like REFERENCE.json OUT.json

Used to score a detector on exactly the frames a second labeller redid. A reference frame missing from SOURCE is an error, never a silent gap. Input is not modified.
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path
from typing import Any


def subset(doc: dict[str, Any], ids: list[str]) -> dict[str, Any]:
    by_id = {f["id"]: f for f in doc["frames"]}
    missing = [i for i in ids if i not in by_id]
    if missing:
        raise ValueError(f"frames not in the source: {', '.join(missing)}")
    return {**doc, "frames": [by_id[i] for i in ids]}


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("source")
    parser.add_argument("--like", required=True)
    parser.add_argument("out")
    args = parser.parse_args(argv)
    ids = [f["id"] for f in json.loads(Path(args.like).read_text())["frames"]]
    doc = subset(json.loads(Path(args.source).read_text()), ids)
    Path(args.out).write_text(json.dumps(doc))
    print(json.dumps({"frames": len(doc["frames"])}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
