"""Group frames that are the same app window, from their labelled boxes alone (no app name is stored), so folds can be split by app, not by frame.

Two frames are the same group when they have the same pixel size and at least `SHARE` of the smaller box set appears in the other at IoU >= 0.9
(toolbars, title bars and headers repeat exactly between screenshots of one app). Groups are the connected components of that relation.
"""
from __future__ import annotations

from typing import Any

from scripts.ui_eval.score_boxes import iou

SHARE = 0.25
MATCH_IOU = 0.9


def _shared(a: list[list[float]], b: list[list[float]]) -> float:
    if not a or not b:
        return 0.0
    hits = sum(1 for x in a if any(iou(x, y) >= MATCH_IOU for y in b))
    return hits / min(len(a), len(b))


def groups(truth: dict[str, Any], share: float = SHARE) -> dict[str, str]:
    """`share` is the fraction of the smaller box set that must repeat. Screens from one OS share a dock and menu bar, so on real full-screen frames a high value (0.6+) is needed to group only true near-duplicates."""
    frames = [(str(f["id"]), (f.get("width"), f.get("height")), [b["bbox"] for b in f.get("boxes", [])]) for f in truth["frames"]]
    parent = {fid: fid for fid, _, _ in frames}

    def find(x: str) -> str:
        while parent[x] != x:
            parent[x] = parent[parent[x]]
            x = parent[x]
        return x

    for i, (fa, sa, ba) in enumerate(frames):
        for fb, sb, bb in frames[i + 1:]:
            if sa == sb and _shared(ba, bb) >= share:
                parent[find(fa)] = find(fb)
    return {fid: find(fid) for fid, _, _ in frames}


def folds_by_group(group_of: dict[str, str], k: int) -> list[tuple[list[str], list[str]]]:
    """k folds (fewer if there are fewer groups): whole groups go to the lightest fold, largest first, so no group is split between train and test."""
    members: dict[str, list[str]] = {}
    for fid, gid in sorted(group_of.items()):
        members.setdefault(gid, []).append(fid)
    n = min(k, len(members))
    buckets: list[list[str]] = [[] for _ in range(n)]
    for gid in sorted(members, key=lambda x: (-len(members[x]), x)):
        min(buckets, key=len).extend(members[gid])
    return [([f for j, b in enumerate(buckets) if j != i for f in b], buckets[i]) for i in range(n)]
