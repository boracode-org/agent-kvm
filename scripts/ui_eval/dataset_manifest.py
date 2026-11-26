#!/usr/bin/env python3
"""Release a labelled UI dataset WITHOUT its images: our labels (Apache-2.0) plus, per frame, where the pixels come from and their sha256.

Images that belong to someone else (Apple's site, a third-party dataset) are not ours to redistribute, and a licence we choose cannot grant them. So the
release is a manifest (`ui-controls-dataset/v1`); anyone rebuilds the full set from the original source, and a hash proves they got the same pixels.

    python3 -m scripts.ui_eval.dataset_manifest build    GROUND_TRUTH.json IMAGES_DIR --source-id ID --source-license L --attribution TEXT [--url-template https://.../{id}.png] --out manifest.json
    python3 -m scripts.ui_eval.dataset_manifest validate manifest.json
    python3 -m scripts.ui_eval.dataset_manifest fetch    manifest.json OUT_DIR [--ground-truth OUT_DIR/ground_truth.json]

`fetch` downloads each frame over HTTPS (never plain http or file), checks size and sha256, writes atomically, skips files already correct (so it resumes),
leaves no wrong file behind, and keeps going when one download fails. It then writes `ground_truth.json` for the frames it has, in the shape `score_boxes` reads.
A frame with `url: null` (a private capture) is in the manifest for its labels and hash but cannot be fetched.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import re
import sys
import tempfile
import urllib.request
from collections.abc import Callable
from pathlib import Path
from typing import Any

from scripts.ui_eval import licence_audit as la

SCHEMA = "ui-controls-dataset/v1"
MAX_BYTES = 64 * 1024 * 1024
HEX64 = re.compile(r"^[0-9a-f]{64}$")
EXTENSIONS = (".png", ".jpg", ".jpeg")


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def validate(doc: dict[str, Any]) -> list[str]:
    errors: list[str] = []
    if doc.get("schema") != SCHEMA:
        errors.append(f"schema must be {SCHEMA}")
    if doc.get("images_redistributed") is not False:
        errors.append("images_redistributed must be false: this format ships labels and hashes, never pixels")
    sources = {s.get("id"): s for s in doc.get("sources", [])}
    for source in sources.values():
        if la.classify(source.get("license")) not in ("apache-2.0", "permissive-notice"):
            errors.append(f"source {source.get('id')}: licence {source.get('license')!r} is not allowed in an Apache-2.0 release")
    seen: set[str] = set()
    for frame in doc.get("frames", []):
        fid = str(frame.get("id"))
        if fid in seen:
            errors.append(f"{fid}: duplicate frame id")
        seen.add(fid)
        if frame.get("source") not in sources:
            errors.append(f"{fid}: source {frame.get('source')!r} is not declared")
        url = frame.get("url")
        if url is not None and not str(url).startswith("https://"):
            errors.append(f"{fid}: url must be https (or null for a private capture)")
        if not HEX64.match(str(frame.get("sha256", ""))):
            errors.append(f"{fid}: sha256 must be 64 hex characters")
        width, height = frame.get("width", 0), frame.get("height", 0)
        for box in frame.get("boxes", []):
            x, y, w, h = box["bbox"]
            if x < 0 or y < 0 or w <= 0 or h <= 0 or x + w > width or y + h > height:
                errors.append(f"{fid}: box {box['bbox']} is outside the {width}x{height} frame")
    return errors


def fetchable(doc: dict[str, Any]) -> list[str]:
    return [f["id"] for f in doc["frames"] if f.get("url")]


def open_url(url: str) -> bytes:
    """HTTPS only, size-capped. A plain-http or file URL in a manifest is refused, not followed."""
    if not url.startswith("https://"):
        raise ValueError(f"refusing non-https url: {url[:60]}")
    with urllib.request.urlopen(url, timeout=60) as response:  # noqa: S310 - https enforced above
        data = response.read(MAX_BYTES + 1)
    if len(data) > MAX_BYTES:
        raise ValueError("download exceeds the size cap")
    return data


def _extension(url: str) -> str:
    suffix = Path(url.split("?")[0]).suffix.lower()
    return suffix if suffix in EXTENSIONS else ".png"


def _local_name(frame: dict[str, Any]) -> str:
    return f"{frame['id']}{_extension(frame['url'])}"


def fetch(doc: dict[str, Any], out_dir: Path, opener: Callable[[str], bytes] = open_url) -> dict[str, Any]:
    out_dir.mkdir(parents=True, exist_ok=True)
    fetched, skipped, failed = 0, 0, []
    for frame in doc["frames"]:
        if not frame.get("url"):
            continue
        target = out_dir / _local_name(frame)
        if target.is_file() and sha256_bytes(target.read_bytes()) == frame["sha256"]:
            skipped += 1
            continue
        try:
            data = opener(frame["url"])
        except (OSError, ValueError) as exc:
            failed.append((frame["id"], f"download failed: {exc}"))
            continue
        if sha256_bytes(data) != frame["sha256"]:
            failed.append((frame["id"], "sha256 of the download does not match the manifest"))
            continue
        with tempfile.NamedTemporaryFile(dir=out_dir, delete=False, suffix=".part") as handle:
            handle.write(data)
        Path(handle.name).replace(target)
        fetched += 1
    return {"fetched": fetched, "skipped": skipped, "failed": failed}


def to_ground_truth(doc: dict[str, Any], out_dir: Path) -> dict[str, Any]:
    frames = []
    for frame in doc["frames"]:
        if frame.get("url") and (out_dir / _local_name(frame)).is_file():
            frames.append({"id": frame["id"], "width": frame["width"], "height": frame["height"], "boxes": [dict(b) for b in frame["boxes"]]})
    return {"frames": frames}


def build(truth: dict[str, Any], images: Path, source: dict[str, Any], url_template: str | None) -> dict[str, Any]:
    frames = []
    for frame in truth["frames"]:
        path = next((images / f"{frame['id']}{ext}" for ext in EXTENSIONS if (images / f"{frame['id']}{ext}").is_file()), None)
        if path is None:
            raise FileNotFoundError(f"no image for frame {frame['id']} in {images}")
        data = path.read_bytes()
        frames.append({
            "id": frame["id"], "source": source["id"], "url": url_template.format(id=frame["id"]) if url_template else None,
            "sha256": sha256_bytes(data), "bytes": len(data), "width": frame["width"], "height": frame["height"],
            "boxes": [{"bbox": [round(float(v)) for v in b["bbox"]], "type": b.get("type", "untyped")} for b in frame["boxes"]],
        })
    return {"schema": SCHEMA, "labels_license": "Apache-2.0", "images_redistributed": False, "sources": [source], "frames": frames}


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest="command", required=True)
    b = sub.add_parser("build")
    b.add_argument("ground_truth")
    b.add_argument("images")
    b.add_argument("--source-id", required=True)
    b.add_argument("--source-license", required=True)
    b.add_argument("--attribution", default="")
    b.add_argument("--url-template")
    b.add_argument("--out", required=True)
    v = sub.add_parser("validate")
    v.add_argument("manifest")
    f = sub.add_parser("fetch")
    f.add_argument("manifest")
    f.add_argument("out_dir")
    f.add_argument("--ground-truth")
    args = parser.parse_args(argv)
    try:
        if args.command == "build":
            source = {"id": args.source_id, "license": args.source_license, "attribution": args.attribution}
            doc = build(json.loads(Path(args.ground_truth).read_text()), Path(args.images), source, args.url_template)
            errors = validate(doc)
            if errors:
                print("\n".join(errors), file=sys.stderr)
                return 1
            Path(args.out).write_text(json.dumps(doc, indent=1))
            print(json.dumps({"frames": len(doc["frames"]), "fetchable": len(fetchable(doc))}))
            return 0
        doc = json.loads(Path(args.manifest).read_text())
        errors = validate(doc)
        if errors:
            print("\n".join(errors), file=sys.stderr)
            return 1
        if args.command == "validate":
            print(json.dumps({"ok": True, "frames": len(doc["frames"]), "fetchable": len(fetchable(doc))}))
            return 0
        result = fetch(doc, Path(args.out_dir))
        truth_path = Path(args.ground_truth) if args.ground_truth else Path(args.out_dir) / "ground_truth.json"
        truth_path.write_text(json.dumps(to_ground_truth(doc, Path(args.out_dir))))
        print(json.dumps(result))
        return 0 if not result["failed"] else 1
    except (OSError, ValueError, KeyError) as exc:
        print(f"dataset_manifest: {exc}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
