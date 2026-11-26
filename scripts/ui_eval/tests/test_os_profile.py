from __future__ import annotations

import json
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[3]))
from scripts.ui_eval import os_profile as p  # noqa: E402


def _frame(fid: str, scale: float, buttons: int = 30) -> dict:
    """Buttons 22x22 and 60x22 at `scale`, so the same shapes appear at any screen scale."""
    boxes = []
    for i in range(buttons):
        w, h = (22, 22) if i % 2 else (60, 22)
        boxes.append({"bbox": [10 + i * 5, 10, w * scale, h * scale], "type": "AXButton"})
    boxes.append({"bbox": [0, 100, 300 * scale, 20 * scale], "type": "AXTextArea"})
    return {"id": fid, "width": 1000, "height": 800, "boxes": boxes}


def test_reference_height_is_the_frames_median_control_height_so_the_profile_is_scale_free() -> None:
    assert p.frame_reference(_frame("a", 1)["boxes"]) == pytest.approx(22)
    assert p.frame_reference(_frame("a", 2)["boxes"]) == pytest.approx(44)
    assert p.frame_reference([]) == 0.0


def test_the_same_shapes_at_two_screen_scales_derive_the_same_profile() -> None:
    one = p.derive([_frame("a", 1), _frame("b", 1)], "macos")
    two = p.derive([_frame("a", 2), _frame("b", 3)], "macos")
    for role in ("AXButton", "AXTextArea"):
        assert one["roles"][role]["mean"] == pytest.approx(two["roles"][role]["mean"], abs=1e-6)


def test_profile_is_plain_json_with_a_schema_name_the_os_and_per_role_counts() -> None:
    profile = p.derive([_frame("a", 1)], "macos")
    assert json.loads(json.dumps(profile)) == profile
    assert profile["schema"] == "os-profile/v1" and profile["os"] == "macos" and profile["unit"] == "frame-median-control-height"
    assert profile["roles"]["AXButton"]["count"] == 30 and profile["frames"] == 1


def test_a_typical_box_is_likelier_than_an_absurd_one_and_an_unknown_role_is_neutral() -> None:
    profile = p.derive([_frame("a", 1), _frame("b", 2)], "macos")
    typical = p.log_likelihood(profile, "AXButton", 22, 22, reference=22)
    absurd = p.log_likelihood(profile, "AXButton", 400, 3, reference=22)
    assert typical > absurd
    assert p.log_likelihood(profile, "AXWindow", 400, 3, reference=22) == 0.0


def test_rescoring_lowers_the_confidence_of_implausible_boxes_and_keeps_typical_ones() -> None:
    profile = p.derive([_frame("a", 1), _frame("b", 2)], "macos")
    boxes = [
        {"bbox": [0, 0, 22, 22], "confidence": 0.9, "type": "AXButton"},
        {"bbox": [0, 0, 22, 22], "confidence": 0.9, "type": "AXButton"},
        {"bbox": [0, 0, 22, 22], "confidence": 0.9, "type": "AXButton"},
        {"bbox": [0, 0, 600, 3], "confidence": 0.9, "type": "AXButton"},
    ]
    out = p.rescore(profile, boxes, strength=1.0)
    assert out[0]["confidence"] > out[3]["confidence"]
    assert out[0]["confidence"] <= 0.9 and all(0.0 <= b["confidence"] <= 1.0 for b in out)
    assert p.rescore(profile, boxes, strength=0.0)[3]["confidence"] == pytest.approx(0.9)


def test_the_reference_for_a_prediction_set_comes_from_its_confident_controls_only() -> None:
    boxes = [{"bbox": [0, 0, 20, 20], "confidence": 0.9, "type": "AXButton"}] * 3 + [{"bbox": [0, 0, 500, 500], "confidence": 0.1, "type": "AXButton"}]
    assert p.prediction_reference(boxes, min_confidence=0.6) == pytest.approx(20)
    assert p.prediction_reference([{"bbox": [0, 0, 5, 5], "confidence": 0.1, "type": "AXButton"}], min_confidence=0.6) == 0.0


def test_folds_split_frames_without_overlap_and_cover_all_of_them() -> None:
    ids = [f"f{i}" for i in range(10)]
    folds = p.folds(ids, 3)
    assert sorted(i for fold in folds for i in fold) == sorted(ids)
    assert len({i for fold in folds for i in fold}) == 10
