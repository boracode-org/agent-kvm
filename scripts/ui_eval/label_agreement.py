#!/usr/bin/env python3
"""How much do two independent labellers agree, and the two truth sets that follow from it.

    python3 -m scripts.ui_eval.label_agreement TRUTH_A.json TRUTH_B.json --strict strict.json --broad broad.json [--iou 0.5]

Per frame the two label sets are matched one-to-one by IoU (greedy, best first). strict = the boxes both labellers marked (A's extent); broad = every box either marked, matched
pairs once. Reported: counts per frame, how many agreed pairs also agree on the ROLE, the Dice agreement 2*agreed/(nA+nB) over all frames, and frames only one labeller did.
A recall or precision measured against `strict` can only be too pessimistic about what is a control; against `broad` too optimistic: report both.
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path
from typing import Any

from scripts.ui_eval.score_boxes import iou


def _match(a: list[dict[str, Any]], b: list[dict[str, Any]], threshold: float) -> list[tuple[int, int]]:
    pairs = sorted(((iou(x["bbox"], y["bbox"]), i, j) for i, x in enumerate(a) for j, y in enumerate(b)), reverse=True)
    used_a: set[int] = set()
    used_b: set[int] = set()
    out = []
    for value, i, j in pairs:
        if value < threshold:
            break
        if i not in used_a and j not in used_b:
            used_a.add(i)
            used_b.add(j)
            out.append((i, j))
    return out


def _frames(doc: dict[str, Any]) -> dict[str, dict[str, Any]]:
    return {str(f["id"]): f for f in doc["frames"]}


def compare(a: dict[str, Any], b: dict[str, Any], threshold: float = 0.5) -> dict[str, Any]:
    fa, fb = _frames(a), _frames(b)
    frames: dict[str, dict[str, int]] = {}
    for fid in sorted(set(fa) & set(fb)):
        boxes_a, boxes_b = fa[fid]["boxes"], fb[fid]["boxes"]
        pairs = _match(boxes_a, boxes_b, threshold)
        frames[fid] = {"a": len(boxes_a), "b": len(boxes_b), "agreed": len(pairs), "role_agreed": sum(1 for i, j in pairs if boxes_a[i].get("type") == boxes_b[j].get("type")),
                       "only_a": len(boxes_a) - len(pairs), "only_b": len(boxes_b) - len(pairs)}
    total = {k: sum(f[k] for f in frames.values()) for k in ("a", "b", "agreed", "role_agreed", "only_a", "only_b")}
    dice = 2 * total["agreed"] / (total["a"] + total["b"]) if total["a"] + total["b"] else 0.0
    return {"frames": frames, "total": total, "dice": dice, "missing_in_a": sorted(set(fb) - set(fa)), "missing_in_b": sorted(set(fa) - set(fb))}


def truths(a: dict[str, Any], b: dict[str, Any], threshold: float = 0.5) -> tuple[dict[str, Any], dict[str, Any]]:
    fa, fb = _frames(a), _frames(b)
    strict, broad = [], []
    for fid in sorted(set(fa) & set(fb)):
        boxes_a, boxes_b = fa[fid]["boxes"], fb[fid]["boxes"]
        pairs = _match(boxes_a, boxes_b, threshold)
        agreed = [boxes_a[i] for i, _ in pairs]
        only_a = [x for i, x in enumerate(boxes_a) if i not in {p[0] for p in pairs}]
        only_b = [y for j, y in enumerate(boxes_b) if j not in {p[1] for p in pairs}]
        head = {"id": fid, "width": fa[fid].get("width"), "height": fa[fid].get("height")}
        strict.append({**head, "boxes": agreed})
        broad.append({**head, "boxes": agreed + only_a + only_b})
    return {"frames": strict}, {"frames": broad}


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("a")
    parser.add_argument("b")
    parser.add_argument("--strict", required=True)
    parser.add_argument("--broad", required=True)
    parser.add_argument("--iou", type=float, default=0.5)
    args = parser.parse_args(argv)
    doc_a, doc_b = json.loads(Path(args.a).read_text()), json.loads(Path(args.b).read_text())
    report = compare(doc_a, doc_b, args.iou)
    strict, broad = truths(doc_a, doc_b, args.iou)
    Path(args.strict).write_text(json.dumps(strict))
    Path(args.broad).write_text(json.dumps(broad))
    print(json.dumps(report, indent=1))
    return 0


if __name__ == "__main__":
    sys.exit(main())
