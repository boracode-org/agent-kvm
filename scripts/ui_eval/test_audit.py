from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from scripts.ui_eval import audit as a  # noqa: E402


def gt(*boxes):
    return {"frames": [{"id": "f", "boxes": [{"bbox": list(b), "type": t} for b, t in boxes]}]}


def pred(*boxes):
    return {"frames": [{"id": "f", "boxes": [{"bbox": list(b), "confidence": c, "type": "AXButton"} for b, c in boxes]}]}


def test_size_buckets_use_the_smaller_side() -> None:
    assert [a.size_bucket([0, 0, w, h]) for w, h in ((10, 200), (20, 20), (40, 90), (200, 80))] == ["<16", "16-32", "32-64", ">=64"]


def test_recall_is_broken_down_by_size_and_type_with_counts() -> None:
    truth = gt(([0, 0, 10, 10], "AXButton"), ([100, 0, 100, 100], "AXLink"))
    result = a.breakdown(truth, pred(([100, 0, 100, 100], 0.9)))
    assert result["by_size"]["<16"] == {"tp": 0, "fn": 1, "recall": 0.0}
    assert result["by_size"][">=64"]["recall"] == 1.0
    assert result["by_type"]["AXLink"]["recall"] == 1.0 and result["by_type"]["AXButton"]["recall"] == 0.0


def test_loose_boxes_are_found_at_a_looser_iou_but_not_a_strict_one() -> None:
    truth = gt(([0, 0, 100, 100], "AXButton"))
    loose = pred(([0, 0, 100, 150], 0.9))  # IoU .667
    assert a.breakdown(truth, loose, iou_threshold=0.5)["recall"] == 1.0
    assert a.breakdown(truth, pred(([0, 0, 100, 250], 0.9)), iou_threshold=0.5)["recall"] == 0.0
    assert a.breakdown(truth, pred(([0, 0, 100, 250], 0.9)), iou_threshold=0.3)["recall"] == 1.0


def test_degenerate_truth_boxes_are_counted_and_excluded_from_recall() -> None:
    truth = gt(([0, 0, 0, 5], "AXButton"), ([0, 0, 1, 1], "AXButton"), ([50, 50, 40, 40], "AXButton"))
    result = a.breakdown(truth, pred(([50, 50, 40, 40], 0.9)))
    assert result["degenerate_truth"] == 2 and result["recall"] == 1.0


def test_review_lists_confident_unmatched_detections_and_missed_truth() -> None:
    truth = gt(([0, 0, 40, 40], "AXButton"), ([200, 200, 40, 40], "AXLink"))
    result = a.review(truth, pred(([0, 0, 40, 40], 0.9), ([500, 500, 40, 40], 0.8), ([600, 600, 40, 40], 0.2)), min_conf=0.5)
    assert [b["bbox"] for b in result["unmatched_confident"]] == [[500, 500, 40, 40]]
    assert [b["bbox"] for b in result["missed_truth"]] == [[200, 200, 40, 40]]


def test_class_coverage_names_truth_types_no_prediction_ever_carries() -> None:
    truth = gt(([0, 0, 40, 40], "AXButton"), ([50, 0, 40, 40], "AXDisclosureTriangle"))
    assert a.class_coverage(truth, pred(([0, 0, 40, 40], 0.9))) == {"truth_types": ["AXButton", "AXDisclosureTriangle"], "predicted_types": ["AXButton"], "never_predicted": ["AXDisclosureTriangle"]}
