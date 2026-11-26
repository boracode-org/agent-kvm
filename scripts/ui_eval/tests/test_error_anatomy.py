from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[3]))
from scripts.ui_eval import error_anatomy as e  # noqa: E402


def _doc(boxes):
    return {"frames": [{"id": "f", "boxes": boxes}]}


def test_every_false_positive_gets_exactly_one_cause() -> None:
    truth = _doc([{"bbox": [0, 0, 100, 100]}, {"bbox": [500, 500, 100, 100]}])
    pred = _doc([
        {"bbox": [0, 0, 100, 100], "confidence": 0.9},      # hit
        {"bbox": [2, 2, 100, 100], "confidence": 0.8},      # duplicate of the hit (IoU high, truth already taken)
        {"bbox": [60, 0, 100, 100], "confidence": 0.7},     # poor localisation (IoU in 0.1..0.5 with a truth box)
        {"bbox": [20, 20, 40, 40], "confidence": 0.6},      # nested inside a truth box (small IoU, contained)
        {"bbox": [900, 100, 50, 50], "confidence": 0.5},    # touches no truth at all
    ])
    out = e.anatomy(truth, pred, iou=0.5, min_conf=0.0)
    assert out["tp"] == 1 and out["fp"] == 4
    assert out["fp_causes"] == {"duplicate": 1, "poor_localisation": 1, "nested_in_truth": 1, "no_truth_nearby": 1}


def test_every_miss_says_whether_a_near_prediction_existed_and_how_big_the_box_was() -> None:
    truth = _doc([{"bbox": [0, 0, 100, 100]}, {"bbox": [300, 0, 10, 10]}, {"bbox": [600, 0, 100, 100]}])
    pred = _doc([{"bbox": [0, 0, 100, 100], "confidence": 0.9}, {"bbox": [660, 0, 100, 100], "confidence": 0.9}])
    out = e.anatomy(truth, pred, iou=0.5, min_conf=0.0)
    assert out["fn"] == 2
    assert out["fn_causes"] == {"localisation_near_miss": 1, "nothing_predicted": 1}
    assert out["fn_small_fraction"] == 0.5, "one of the two misses is under 24 px on a side"


def test_the_confidence_floor_removes_weak_predictions_before_counting() -> None:
    truth = _doc([{"bbox": [0, 0, 100, 100]}])
    pred = _doc([{"bbox": [0, 0, 100, 100], "confidence": 0.2}])
    assert e.anatomy(truth, pred, iou=0.5, min_conf=0.5)["fn"] == 1
