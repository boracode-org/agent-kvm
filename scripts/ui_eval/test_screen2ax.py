from __future__ import annotations

import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from scripts.ui_eval import screen2ax as s  # noqa: E402


def row(rid, boxes, cats, w=1000, h=800):
    return {"id": rid, "width": w, "height": h, "objects": {"bbox": boxes, "category": cats}}


def test_boxes_become_xywh_and_only_the_requested_classes_are_kept() -> None:
    gt = s.rows_to_ground_truth([row("a", [[10, 20, 110, 70], [0, 0, 5, 5]], ["AXButton", "AXImage"])], classes=s.CONTROL_CLASSES)
    assert gt["frames"][0]["boxes"] == [{"bbox": [10, 20, 100, 50], "type": "AXButton"}]
    assert gt["frames"][0]["width"] == 1000


def test_degenerate_and_out_of_frame_boxes_are_clamped_or_dropped() -> None:
    boxes = [[-5, -5, 20, 20], [10, 10, 10, 50], [900, 700, 1200, 900], [30, 30, 20, 20]]
    gt = s.rows_to_ground_truth([row("a", boxes, ["AXButton"] * 4)], classes=s.CONTROL_CLASSES)
    assert [b["bbox"] for b in gt["frames"][0]["boxes"]] == [[0, 0, 20, 20], [900, 700, 100, 100]], "zero-width, inverted and fully-clamped-away boxes are dropped"


def test_ragged_rows_are_refused_not_zipped_short() -> None:
    with pytest.raises(ValueError, match="bbox/category"):
        s.rows_to_ground_truth([row("a", [[0, 0, 10, 10]], ["AXButton", "AXLink"])], classes=s.CONTROL_CLASSES)


def test_selection_is_deterministic_by_id_hash_and_not_by_file_order() -> None:
    rows = [row(f"f{i}", [[0, 0, 10, 10]], ["AXButton"]) for i in range(30)]
    first = s.rows_to_ground_truth(rows, classes=s.CONTROL_CLASSES, limit=10)
    second = s.rows_to_ground_truth(list(reversed(rows)), classes=s.CONTROL_CLASSES, limit=10)
    assert [f["id"] for f in first["frames"]] == [f["id"] for f in second["frames"]]
    assert len(first["frames"]) == 10


def test_frames_with_no_boxes_of_the_requested_classes_are_dropped_before_the_limit() -> None:
    rows = [row("only_images", [[0, 0, 10, 10]], ["AXImage"])] + [row(f"c{i}", [[0, 0, 10, 10]], ["AXLink"]) for i in range(5)]
    gt = s.rows_to_ground_truth(rows, classes=s.CONTROL_CLASSES, limit=3)
    assert len(gt["frames"]) == 3 and all(f["id"] != "only_images" for f in gt["frames"])


def test_class_counts_are_reported_for_the_record() -> None:
    gt = s.rows_to_ground_truth([row("a", [[0, 0, 10, 10], [20, 20, 40, 40], [50, 50, 70, 70]], ["AXButton", "AXButton", "AXLink"])], classes=s.CONTROL_CLASSES)
    assert s.class_counts(gt) == {"AXButton": 2, "AXLink": 1}
