from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[3]))
from scripts.ui_eval import label_agreement as a  # noqa: E402


def _doc(frames):
    return {"frames": [{"id": fid, "width": 100, "height": 100, "boxes": [{"bbox": b, "type": t} for b, t in boxes]} for fid, boxes in frames.items()]}


def test_matching_is_one_to_one_by_iou_and_strict_is_the_agreed_boxes_broad_is_everything_once() -> None:
    A = _doc({"f": [([0, 0, 40, 20], "AXButton"), ([100, 0, 40, 20], "AXLink"), ([300, 0, 40, 20], "AXButton")]})
    B = _doc({"f": [([2, 1, 40, 20], "AXButton"), ([100, 0, 40, 20], "AXButton"), ([500, 0, 40, 20], "AXButton")]})
    out = a.compare(A, B)
    assert out["frames"]["f"] == {"a": 3, "b": 3, "agreed": 2, "role_agreed": 1, "only_a": 1, "only_b": 1}
    strict, broad = a.truths(A, B)
    assert len(strict["frames"][0]["boxes"]) == 2 and len(broad["frames"][0]["boxes"]) == 4, "2 agreed + 1 only A + 1 only B"


def test_the_agreement_score_is_dice_over_all_frames_and_a_box_matches_at_most_once() -> None:
    A = _doc({"f": [([0, 0, 40, 20], "AXButton"), ([1, 0, 40, 20], "AXButton")]})
    B = _doc({"f": [([0, 0, 40, 20], "AXButton")]})
    out = a.compare(A, B)
    assert out["total"]["agreed"] == 1 and out["total"]["only_a"] == 1
    assert abs(out["dice"] - 2 * 1 / (2 + 1)) < 1e-9


def test_a_frame_labelled_by_only_one_labeller_is_reported_not_silently_dropped() -> None:
    A = _doc({"f": [([0, 0, 40, 20], "AXButton")], "g": [([0, 0, 40, 20], "AXButton")]})
    B = _doc({"f": [([0, 0, 40, 20], "AXButton")]})
    out = a.compare(A, B)
    assert out["missing_in_b"] == ["g"] and set(out["frames"]) == {"f"}
