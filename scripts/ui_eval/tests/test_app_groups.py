from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[3]))
from scripts.ui_eval import app_groups as g  # noqa: E402


def _frame(fid, w, h, boxes):
    return {"id": fid, "width": w, "height": h, "boxes": [{"bbox": b} for b in boxes]}


TOOLBAR = [[10, 10, 80, 30], [100, 10, 80, 30], [190, 10, 80, 30], [280, 10, 80, 30]]


def test_frames_of_one_size_that_share_their_layout_are_one_group_and_others_are_not() -> None:
    truth = {"frames": [
        _frame("a", 1000, 700, TOOLBAR + [[10, 100, 60, 20]]),
        _frame("b", 1000, 700, TOOLBAR + [[300, 400, 90, 25]]),       # same app, other content
        _frame("c", 1000, 700, [[500, 500, 40, 40], [600, 500, 40, 40], [700, 500, 40, 40], [800, 500, 40, 40]]),  # other layout, same size
        _frame("d", 1400, 900, TOOLBAR),                                # same boxes but another window size
    ]}
    groups = g.groups(truth)
    assert groups["a"] == groups["b"] and len({groups[k] for k in "abcd"}) == 3


def test_folds_by_group_keep_every_group_whole_and_cover_every_frame_once() -> None:
    groups = {f"f{i}": f"g{i % 3}" for i in range(12)}
    folds = g.folds_by_group(groups, 3)
    held = [f for _, test in folds for f in test]
    assert sorted(held) == sorted(groups)
    for train, test in folds:
        assert not {groups[f] for f in train} & {groups[f] for f in test}


def test_fewer_groups_than_folds_still_returns_that_many_non_empty_folds() -> None:
    groups = {"a": "x", "b": "x", "c": "y"}
    folds = g.folds_by_group(groups, 5)
    assert len(folds) == 2 and all(test for _, test in folds)
