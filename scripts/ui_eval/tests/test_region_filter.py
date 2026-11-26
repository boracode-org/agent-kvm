from __future__ import annotations

import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[3]))
from scripts.ui_eval import region_filter as r  # noqa: E402


def test_boxes_whose_centre_is_outside_the_band_are_dropped_from_truth_and_predictions() -> None:
    doc = {"frames": [{"id": "f01", "width": 100, "height": 200, "boxes": [
        {"bbox": [0, 0, 10, 10], "type": "AXButton"},      # centre y=5: menu bar
        {"bbox": [0, 90, 10, 10], "type": "AXButton"},     # centre y=95: inside
        {"bbox": [0, 190, 10, 10], "type": "AXButton"},    # centre y=195: dock
    ]}]}
    out = r.filter_doc(doc, y_min=40, y_max=180)
    assert [b["bbox"] for b in out["frames"][0]["boxes"]] == [[0, 90, 10, 10]]
    assert doc["frames"][0]["boxes"][0]["bbox"] == [0, 0, 10, 10], "the input is not modified"


def test_the_band_can_be_given_as_fractions_of_the_frame_height() -> None:
    doc = {"frames": [{"id": "f01", "width": 100, "height": 1000, "boxes": [{"bbox": [0, 500, 10, 10], "type": "AXLink"}, {"bbox": [0, 950, 10, 10], "type": "AXLink"}]}]}
    out = r.filter_doc(doc, y_min=0.05, y_max=0.9, fractions=True)
    assert [b["bbox"][1] for b in out["frames"][0]["boxes"]] == [500]


def test_a_prediction_file_without_heights_takes_them_from_a_sizes_map() -> None:
    doc = {"frames": [{"id": "f01", "boxes": [{"bbox": [0, 10, 5, 10]}, {"bbox": [0, 500, 5, 10]}]}]}
    out = r.filter_doc(doc, y_min=0.05, y_max=0.9, fractions=True, heights={"f01": 1000})
    assert [b["bbox"][1] for b in out["frames"][0]["boxes"]] == [500]


def test_a_frame_with_no_height_anywhere_is_an_error_not_a_guess() -> None:
    import pytest

    with pytest.raises(ValueError, match="f01"):
        r.filter_doc({"frames": [{"id": "f01", "boxes": []}]}, y_min=0.05, y_max=0.9, fractions=True)


def test_other_frame_fields_are_preserved() -> None:
    doc = {"detector": "x", "frames": [{"id": "f01", "width": 5, "height": 100, "ms": 12.5, "boxes": []}]}
    out = r.filter_doc(doc, y_min=0, y_max=100)
    assert out["detector"] == "x" and out["frames"][0]["ms"] == 12.5 and out["frames"][0]["width"] == 5
