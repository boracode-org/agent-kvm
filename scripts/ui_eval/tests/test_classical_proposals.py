from __future__ import annotations

import sys
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[3]))
from scripts.ui_eval import classical_proposals as c  # noqa: E402
from scripts.ui_eval.score_boxes import iou  # noqa: E402


def _screen() -> np.ndarray:
    """A dark window with one bordered button, one filled button, and a line of text-like marks."""
    g = np.full((300, 600), 40, dtype=np.uint8)
    g[50:90, 60:200] = 40
    g[50, 60:200] = g[89, 60:200] = 200          # bordered button: outline only
    g[50:90, 60] = g[50:90, 199] = 200
    g[150:190, 300:460] = 130                     # filled button: flat lighter rectangle
    for x in range(60, 180, 12):                  # text-like marks on one line
        g[230:244, x : x + 6] = 220
    return g


def _best(boxes: list[dict], target: list[float]) -> float:
    return max((iou(b["bbox"], target) for b in boxes), default=0.0)


def test_a_bordered_and_a_filled_control_are_both_proposed_with_tight_boxes() -> None:
    boxes = c.proposals(_screen())
    assert _best(boxes, [60, 50, 140, 40]) >= 0.8, "the outline of a bordered control is one proposal"
    assert _best(boxes, [300, 150, 160, 40]) >= 0.8, "a flat filled control is one proposal"


def test_a_line_of_text_is_merged_into_one_proposal_not_one_per_glyph() -> None:
    boxes = c.proposals(_screen())
    assert _best(boxes, [60, 230, 114, 14]) >= 0.6


def test_specks_and_the_whole_frame_are_never_proposed_and_every_box_has_a_source() -> None:
    boxes = c.proposals(_screen())
    assert all(b["bbox"][2] >= c.MIN_SIDE and b["bbox"][3] >= c.MIN_SIDE for b in boxes)
    assert all(b["bbox"][2] * b["bbox"][3] <= c.MAX_FRACTION * 300 * 600 for b in boxes)
    assert {b["source"] for b in boxes} <= {"edge", "flat"} and all(b["confidence"] == c.CONFIDENCE for b in boxes)


def test_union_keeps_every_detector_box_and_adds_only_classical_boxes_that_are_new() -> None:
    detector = [{"bbox": [60, 50, 140, 40], "confidence": 0.9, "type": "AXButton"}]
    classical = [{"bbox": [61, 51, 139, 39], "confidence": c.CONFIDENCE, "source": "edge"}, {"bbox": [300, 150, 160, 40], "confidence": c.CONFIDENCE, "source": "flat"}]
    merged = c.union(detector, classical)
    assert merged[0] == detector[0] and len(merged) == 2 and merged[1]["bbox"] == [300, 150, 160, 40]
