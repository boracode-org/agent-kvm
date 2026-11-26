#!/usr/bin/env python3
"""Copy the DISTINCT real KVM frames of an inventory (real_frames.py output) into one folder under short names f01.jpg, f02.png, ... plus mapping.json (name, source, sha256).

    python3 -m scripts.ui_eval.stage_real_frames INVENTORY.json --dest DIR [--size 1920x1080]

Short names keep the labelling commands short and give every frame a stable id. Re-running keeps existing files and names. Read-only on the sources.
"""
from __future__ import annotations

import argparse
import json
import shutil
import sys
from pathlib import Path
from typing import Any


def stage(inventory: Path, dest: Path, size: tuple[int, int] | None = None) -> list[dict[str, Any]]:
    doc = json.loads(inventory.read_text())
    meta = {item["path"]: item for item in doc["items"]}
    dest.mkdir(parents=True, exist_ok=True)
    mapping_path = dest / "mapping.json"
    mapping: list[dict[str, Any]] = json.loads(mapping_path.read_text()) if mapping_path.exists() else []
    known = {m["source"] for m in mapping}
    for path in doc["distinct"]:
        item = meta[path]
        if size and (item["width"], item["height"]) != size or path in known:
            continue
        name = f"f{len(mapping) + 1:02d}{Path(path).suffix}"
        shutil.copyfile(path, dest / name)
        mapping.append({"name": name, "source": path, "sha256": item["sha256"], "width": item["width"], "height": item["height"]})
    mapping_path.write_text(json.dumps(mapping, indent=1))
    return [m for m in mapping if not size or (m["width"], m["height"]) == size]


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("inventory")
    parser.add_argument("--dest", required=True)
    parser.add_argument("--size")
    args = parser.parse_args(argv)
    size = tuple(int(v) for v in args.size.split("x")) if args.size else None
    for m in stage(Path(args.inventory), Path(args.dest), size):  # type: ignore[arg-type]
        print(m["name"], m["width"], m["height"])
    return 0


if __name__ == "__main__":
    sys.exit(main())
