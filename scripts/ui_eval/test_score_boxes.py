from __future__ import annotations

import json
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from scripts.ui_eval import score_boxes as sb  # noqa: E402


def gt(*frames):
    return {"frames": [{"id": fid, "boxes": [{"bbox": b} for b in boxes]} for fid, boxes in frames]}


def pred(*frames):
    return {"frames": [{"id": fid, "boxes": [{"bbox": b, "confidence": c} for b, c in boxes]} for fid, boxes in frames]}


def test_iou_basics() -> None:
    assert sb.iou([0, 0, 10, 10], [0, 0, 10, 10]) == 1.0
    assert sb.iou([0, 0, 10, 10], [20, 20, 5, 5]) == 0.0
    assert sb.iou([0, 0, 10, 10], [5, 0, 10, 10]) == pytest.approx(50 / 150)


def test_perfect_and_empty_predictions() -> None:
    truth = gt(("a", [[0, 0, 10, 10], [50, 50, 20, 20]]))
    perfect = sb.score(truth, pred(("a", [([0, 0, 10, 10], 0.9), ([50, 50, 20, 20], 0.8)])))
    assert (perfect["recall"], perfect["precision"]) == (1.0, 1.0)
    none = sb.score(truth, pred(("a", [])))
    assert (none["recall"], none["precision"]) == (0.0, 0.0), "no predictions: recall 0, and precision is 0 not 1 (nothing was right)"


def test_a_duplicate_prediction_is_a_false_positive_not_a_second_hit() -> None:
    truth = gt(("a", [[0, 0, 10, 10]]))
    result = sb.score(truth, pred(("a", [([0, 0, 10, 10], 0.9), ([1, 1, 10, 10], 0.8)])))
    assert result["tp"] == 1 and result["fp"] == 1 and result["fn"] == 0
    assert result["precision"] == 0.5 and result["recall"] == 1.0


def test_matching_is_one_to_one_and_highest_confidence_first() -> None:
    truth = gt(("a", [[0, 0, 10, 10]]))
    # The lower-confidence box fits better, but the higher-confidence one claims the truth first (and still clears IoU 0.5).
    result = sb.score(truth, pred(("a", [([2, 0, 10, 10], 0.9), ([0, 0, 10, 10], 0.5)])))
    assert result["tp"] == 1 and result["fp"] == 1


def test_iou_threshold_is_respected() -> None:
    truth = gt(("a", [[0, 0, 10, 10]]))
    assert sb.score(truth, pred(("a", [([6, 0, 10, 10], 0.9)])), iou_threshold=0.5)["tp"] == 0
    assert sb.score(truth, pred(("a", [([6, 0, 10, 10], 0.9)])), iou_threshold=0.2)["tp"] == 1


def test_frames_are_scored_together_and_by_id() -> None:
    truth = gt(("a", [[0, 0, 10, 10]]), ("b", [[0, 0, 10, 10], [30, 30, 10, 10]]))
    result = sb.score(truth, pred(("a", [([0, 0, 10, 10], 0.9)]), ("b", [([0, 0, 10, 10], 0.9)])))
    assert (result["tp"], result["fp"], result["fn"], result["frames"]) == (2, 0, 1, 2)
    assert result["recall"] == pytest.approx(2 / 3)


def test_a_missing_prediction_frame_counts_all_its_truth_as_missed() -> None:
    result = sb.score(gt(("a", [[0, 0, 10, 10]]), ("b", [[0, 0, 10, 10]])), pred(("a", [([0, 0, 10, 10], 0.9)])))
    assert result["fn"] == 1 and result["frames"] == 2


def test_a_prediction_for_an_unknown_frame_is_refused() -> None:
    with pytest.raises(ValueError, match="unknown frame"):
        sb.score(gt(("a", [[0, 0, 10, 10]])), pred(("zzz", [([0, 0, 10, 10], 0.9)])))


def test_the_goal_check_needs_both_numbers_and_enough_frames() -> None:
    good = {"recall": 0.85, "precision": 0.72, "frames": 50}
    assert sb.meets_goal(good, min_recall=0.8, min_precision=0.7, min_frames=50)["met"] is True
    assert sb.meets_goal({**good, "precision": 0.69}, min_recall=0.8, min_precision=0.7, min_frames=50)["met"] is False
    few = sb.meets_goal({**good, "frames": 12}, min_recall=0.8, min_precision=0.7, min_frames=50)
    assert few["met"] is False and "12" in few["why"], "a great score on too few frames is not the goal"


def test_predictions_of_classes_outside_the_goal_are_not_false_positives() -> None:
    """A detector that also finds images must not be charged for them when the goal is about controls."""
    truth = gt(("a", [[0, 0, 10, 10]]))
    p = {"frames": [{"id": "a", "boxes": [{"bbox": [0, 0, 10, 10], "confidence": 0.9, "type": "AXButton"}, {"bbox": [50, 50, 20, 20], "confidence": 0.9, "type": "AXImage"}]}]}
    assert sb.score(truth, p)["fp"] == 1
    kept = sb.filter_types(p, {"AXButton", "AXLink"})
    assert sb.score(truth, kept)["fp"] == 0
    assert len(p["frames"][0]["boxes"]) == 2, "the input is not mutated"


def test_recall_is_broken_down_by_ground_truth_type() -> None:
    truth = {"frames": [{"id": "a", "boxes": [{"bbox": [0, 0, 10, 10], "type": "AXButton"}, {"bbox": [50, 0, 10, 10], "type": "AXButton"}, {"bbox": [0, 50, 10, 10], "type": "AXLink"}]}]}
    result = sb.score(truth, pred(("a", [([0, 0, 10, 10], 0.9), ([0, 50, 10, 10], 0.9)])))
    assert result["by_type"] == {"AXButton": {"tp": 1, "fn": 1, "recall": 0.5}, "AXLink": {"tp": 1, "fn": 0, "recall": 1.0}}


def test_a_looser_iou_can_only_raise_recall() -> None:
    truth = gt(("a", [[0, 0, 10, 10]]))
    p = pred(("a", [([4, 0, 10, 10], 0.9)]))  # IoU 6/14 = 0.43: found, but boxed loosely
    assert sb.score(truth, p, 0.5)["recall"] == 0.0 and sb.score(truth, p, 0.3)["recall"] == 1.0


def test_filtering_by_confidence_keeps_only_boxes_at_or_above_the_threshold() -> None:
    p = pred(("a", [([0, 0, 10, 10], 0.9), ([50, 50, 10, 10], 0.3)]))
    kept = sb.filter_confidence(p, 0.5)
    assert [b["bbox"] for b in kept["frames"][0]["boxes"]] == [[0, 0, 10, 10]]
    assert len(p["frames"][0]["boxes"]) == 2, "the input is not mutated"


def test_sweep_trades_recall_for_precision_as_the_threshold_rises() -> None:
    truth = gt(("a", [[0, 0, 10, 10], [50, 50, 10, 10]]))
    p = pred(("a", [([0, 0, 10, 10], 0.9), ([50, 50, 10, 10], 0.4), ([200, 200, 10, 10], 0.35)]))
    rows = sb.sweep(truth, p, [0.3, 0.5])
    assert [(r["threshold"], r["tp"], r["fp"]) for r in rows] == [(0.3, 2, 1), (0.5, 1, 0)]
    assert rows[0]["recall"] > rows[1]["recall"] and rows[0]["precision"] < rows[1]["precision"]


def test_best_f1_picks_the_balanced_operating_point() -> None:
    rows = [{"threshold": 0.1, "recall": 0.9, "precision": 0.2}, {"threshold": 0.4, "recall": 0.6, "precision": 0.55}, {"threshold": 0.8, "recall": 0.2, "precision": 0.9}]
    assert sb.best_f1(rows)["threshold"] == 0.4


def test_cli_exit_codes_follow_the_goal(tmp_path) -> None:
    truth = tmp_path / "gt.json"
    truth.write_text(json.dumps(gt(("a", [[0, 0, 10, 10]]))))
    good = tmp_path / "good.json"
    good.write_text(json.dumps(pred(("a", [([0, 0, 10, 10], 0.9)]))))
    bad = tmp_path / "bad.json"
    bad.write_text(json.dumps(pred(("a", [([80, 80, 10, 10], 0.9)]))))
    assert sb.main([str(truth), str(good), "--min-frames", "1"]) == 0
    assert sb.main([str(truth), str(bad), "--min-frames", "1"]) == 1
