#!/usr/bin/env python3
"""Pooled adjudication of missing labels: reviewers judge the confident predictions that match no ground-truth box.

    python3 -m scripts.ui_eval.adjudicate pool  --truth T.json --images DIR --out OUT --system NAME=PRED.json [--system ...] [--min-conf 0.5] [--types A,B]
    python3 -m scripts.ui_eval.adjudicate apply --truth T.json --candidates OUT/candidates.json --verdicts V.json [V2.json ...] --out OUT

`pool` merges the unmatched confident boxes of several systems (the same find from two systems is one candidate) and writes numbered
contact sheets. What a reviewer sees is a tile id and the box: never a confidence, a system or a predicted type, so the judgement is blind
to who proposed it. `candidates.json` (private) keeps that provenance. A reviewer answers one word per id:
AXButton | AXLink | AXTextArea | AXDisclosureTriangle | OTHER_INTERACTIVE | NOT_CONTROL | BAD_BOX | UNSURE.

`apply` NEVER edits the original truth. It writes two additions: STRICT adds only the four goal roles, BROAD also adds OTHER_INTERACTIVE
(clickable rows, tabs, menu items). Each added box carries `source: adjudicated`. Limits worth stating with any number from the result:
the pool only holds what some system found at the cut-off (a control every system missed stays unlabelled, so recall is a little
generous); predictions below the cut-off keep their old, pessimistic scoring; and a model reviewer is not a human ground truth.
"""
from __future__ import annotations

import argparse
import copy
import json
import sys
from collections import Counter
from pathlib import Path
from typing import Any

from scripts.ui_eval.audit import _frames, _is_degenerate, _match
from scripts.ui_eval.fp_sheet import tile
from scripts.ui_eval.score_boxes import iou

from PIL import Image

ROLES = ("AXButton", "AXDisclosureTriangle", "AXLink", "AXTextArea")
OTHER, NOT_CONTROL, BAD_BOX, UNSURE = "OTHER_INTERACTIVE", "NOT_CONTROL", "BAD_BOX", "UNSURE"
VERDICTS = frozenset(ROLES) | {OTHER, NOT_CONTROL, BAD_BOX, UNSURE}
SOURCE = "adjudicated"


def pool(truth: dict[str, Any], systems: dict[str, dict[str, Any]], min_conf: float = 0.5, iou_threshold: float = 0.5,
         types: set[str] | None = None) -> list[dict[str, Any]]:
    per_frame: dict[str, list[dict[str, Any]]] = {}
    truth_by = _frames(truth)
    for name, predicted in systems.items():
        pred_by = _frames(predicted)
        for frame, boxes in truth_by.items():
            valid = [b for b in boxes if not _is_degenerate(b)]
            confident = [p for p in pred_by.get(frame, []) if float(p.get("confidence", 0.0)) >= min_conf and (types is None or p.get("type") in types)]
            _, unmatched = _match(valid, confident, iou_threshold)
            per_frame.setdefault(frame, []).extend({**p, "system": name} for p in unmatched)
    candidates: list[dict[str, Any]] = []
    for frame in sorted(per_frame):
        kept: list[dict[str, Any]] = []
        for p in sorted(per_frame[frame], key=lambda p: -float(p["confidence"])):
            if all(iou(p["bbox"], k["bbox"]) < iou_threshold for k in kept):
                kept.append(p)
        candidates += [{"frame": frame, "bbox": p["bbox"], "confidence": float(p["confidence"]), "system": p["system"], "pred_type": p.get("type")}
                       for p in sorted(kept, key=lambda p: (p["bbox"][1], p["bbox"][0]))]
    for number, candidate in enumerate(candidates, 1):
        candidate["id"] = f"c{number:04d}"
    return candidates


def public(candidates: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """What a reviewer may know: where the box is. Nothing about who proposed it or how sure they were."""
    return [{"id": c["id"], "frame": c["frame"], "bbox": c["bbox"]} for c in candidates]


def write_sheets(candidates: list[dict[str, Any]], images: Path, out: Path, per_sheet: int = 12, cell: int = 280, columns: int = 4) -> list[dict[str, Any]]:
    out.mkdir(parents=True, exist_ok=True)
    manifest: list[dict[str, Any]] = []
    for start in range(0, len(candidates), per_sheet):
        batch = candidates[start:start + per_sheet]
        for item in batch:
            if not (images / f"{item['frame']}.png").is_file():
                raise FileNotFoundError(f"no image for frame {item['frame']} in {images}")
        rows = -(-len(batch) // columns)
        sheet = Image.new("RGB", (cell * min(columns, len(batch)), cell * rows), "white")
        for index, item in enumerate(batch):
            sheet.paste(tile(images, item, cell, label=item["id"]), ((index % columns) * cell, (index // columns) * cell))
        name = f"sheet_{len(manifest) + 1:03d}.png"
        sheet.save(out / name)
        manifest.append({"sheet": name, "ids": [c["id"] for c in batch]})
    return manifest


def apply_verdicts(truth: dict[str, Any], candidates: list[dict[str, Any]], verdicts: dict[str, str], scope: str) -> tuple[dict[str, Any], dict[str, int]]:
    known = {c["id"] for c in candidates}
    for cid, verdict in verdicts.items():
        if cid not in known:
            raise ValueError(f"verdict for unknown candidate {cid}")
        if verdict not in VERDICTS:
            raise ValueError(f"unknown verdict {verdict!r} for {cid}")
    accepted = set(ROLES) | ({OTHER} if scope == "broad" else set())
    result = copy.deepcopy(truth)
    frames = {str(f["id"]): f for f in result["frames"]}
    added = 0
    for c in candidates:
        verdict = verdicts.get(c["id"])
        if verdict in accepted:
            frames[c["frame"]].setdefault("boxes", []).append({"bbox": c["bbox"], "type": "AXOtherInteractive" if verdict == OTHER else verdict, "source": SOURCE})
            added += 1
    judged = [verdicts[c["id"]] for c in candidates if c["id"] in verdicts]
    return result, {"added": added, "rejected": sum(v in (NOT_CONTROL, BAD_BOX) for v in judged), "other_interactive": judged.count(OTHER),
                    "unsure": judged.count(UNSURE), "unreviewed": len(candidates) - len(judged), "candidates": len(candidates)}


def agreement(first: dict[str, str], second: dict[str, str]) -> dict[str, float]:
    both = sorted(set(first) & set(second))
    control = lambda v: v in ROLES or v == OTHER  # noqa: E731
    same = sum(first[i] == second[i] for i in both)
    same_is_control = sum(control(first[i]) == control(second[i]) for i in both)
    return {"both_judged": len(both), "same_verdict": same / len(both) if both else 0.0, "same_is_control": same_is_control / len(both) if both else 0.0}


def _load_verdicts(paths: list[str]) -> dict[str, str]:
    merged: dict[str, str] = {}
    for path in paths:
        for cid, verdict in json.loads(Path(path).read_text()).items():
            if cid in merged and merged[cid] != verdict:
                raise ValueError(f"{cid}: conflicting verdicts across files ({merged[cid]} vs {verdict}); report agreement separately")
            merged[cid] = verdict
    return merged


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest="command", required=True)
    p = sub.add_parser("pool")
    p.add_argument("--truth", required=True)
    p.add_argument("--images", required=True)
    p.add_argument("--out", required=True)
    p.add_argument("--system", action="append", required=True, metavar="NAME=PRED.json")
    p.add_argument("--min-conf", type=float, default=0.5)
    p.add_argument("--types", default="")
    p.add_argument("--per-sheet", type=int, default=12)
    q = sub.add_parser("apply")
    q.add_argument("--truth", required=True)
    q.add_argument("--candidates", required=True)
    q.add_argument("--verdicts", nargs="+", required=True)
    q.add_argument("--out", required=True)
    r = sub.add_parser("agree")
    r.add_argument("--a", nargs="+", required=True, help="reviewer A's verdict files (merged)")
    r.add_argument("--b", nargs="+", required=True, help="reviewer B's verdict files (merged)")
    args = parser.parse_args(argv)
    if args.command == "agree":
        try:
            first, second = _load_verdicts(args.a), _load_verdicts(args.b)
        except (OSError, ValueError) as exc:
            print(f"adjudicate: {exc}", file=sys.stderr)
            return 2
        differences = Counter(f"{first[i]} vs {second[i]}" for i in sorted(set(first) & set(second)) if first[i] != second[i])
        print(json.dumps({**agreement(first, second), "differences": dict(differences.most_common())}))
        return 0
    try:
        truth = json.loads(Path(args.truth).read_text())
        out = Path(args.out)
        out.mkdir(parents=True, exist_ok=True)
        if args.command == "pool":
            systems = {name: json.loads(Path(path).read_text()) for name, _, path in (s.partition("=") for s in args.system)}
            candidates = pool(truth, systems, args.min_conf, types=set(args.types.split(",")) if args.types else None)
            manifest = write_sheets(candidates, Path(args.images), out, args.per_sheet)
            (out / "candidates.json").write_text(json.dumps(candidates, indent=1))
            (out / "reviewer_manifest.json").write_text(json.dumps(public(candidates), indent=1))
            (out / "sheets.json").write_text(json.dumps(manifest, indent=1))
            print(json.dumps({"candidates": len(candidates), "sheets": len(manifest), "min_conf": args.min_conf}))
            return 0
        candidates = json.loads(Path(args.candidates).read_text())
        verdicts = _load_verdicts(args.verdicts)
        report = {}
        for scope in ("strict", "broad"):
            result, report[scope] = apply_verdicts(truth, candidates, verdicts, scope)
            (out / f"ground_truth_{scope}.json").write_text(json.dumps(result))
        (out / "adjudication_report.json").write_text(json.dumps(report, indent=1))
        print(json.dumps(report))
        return 0
    except (OSError, ValueError, KeyError) as exc:
        print(f"adjudicate: {exc}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
