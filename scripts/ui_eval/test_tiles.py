from __future__ import annotations

import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from scripts.ui_eval import tiles as t  # noqa: E402


def test_a_frame_smaller_than_a_tile_is_one_tile_covering_it() -> None:
    assert t.tile_grid(800, 600, 1024, 0.2) == [(0, 0, 800, 600)]


def test_tiles_overlap_cover_the_frame_and_the_last_tile_ends_at_the_edge() -> None:
    grid = t.tile_grid(3000, 1800, 1024, 0.2)
    assert max(x + w for x, _, w, _ in grid) == 3000 and max(y + h for _, y, _, h in grid) == 1800
    assert all(w <= 1024 and h <= 1024 for _, _, w, h in grid)
    xs = sorted({x for x, _, _, _ in grid})
    assert all(b - a <= 1024 * 0.85 for a, b in zip(xs, xs[1:])), "neighbouring tiles overlap by at least ~15%"
    covered = {(px, py) for px in range(0, 3000, 50) for py in range(0, 1800, 50)}
    assert all(any(x <= px < x + w and y <= py < y + h for x, y, w, h in grid) for px, py in covered)


def test_boxes_are_clipped_to_the_tile_and_shifted_to_tile_coordinates() -> None:
    boxes = [{"bbox": [1100, 100, 60, 30], "type": "AXButton"}]
    out = t.boxes_in_tile(boxes, (1000, 0, 1024, 1024))
    assert out == [{"bbox": [100, 100, 60, 30], "type": "AXButton"}]


def test_a_box_mostly_outside_the_tile_is_dropped_but_a_mostly_inside_one_is_kept_clipped() -> None:
    tile = (0, 0, 100, 100)
    assert t.boxes_in_tile([{"bbox": [90, 10, 40, 20], "type": "x"}], tile, min_visible=0.6) == []
    kept = t.boxes_in_tile([{"bbox": [70, 10, 40, 20], "type": "x"}], tile, min_visible=0.6)
    assert kept[0]["bbox"] == [70, 10, 30, 20]


def test_predictions_return_to_frame_coordinates() -> None:
    out = t.boxes_to_frame([{"bbox": [10, 20, 30, 40], "confidence": 0.9, "type": "AXLink"}], (1000, 500, 1024, 1024))
    assert out[0]["bbox"] == [1010, 520, 30, 40] and out[0]["confidence"] == 0.9


def test_merging_tiles_removes_duplicates_from_the_overlap_but_keeps_distinct_boxes() -> None:
    a = [{"bbox": [900, 10, 50, 30], "confidence": 0.8, "type": "AXButton"}]
    b = [{"bbox": [901, 11, 50, 30], "confidence": 0.6, "type": "AXButton"}, {"bbox": [10, 400, 50, 30], "confidence": 0.7, "type": "AXLink"}]
    merged = t.merge(a + b)
    assert [round(m["confidence"], 1) for m in merged] == [0.8, 0.7]


def test_class_ids_round_trip_and_unknown_roles_are_refused() -> None:
    assert [t.CLASSES[t.class_id(c)] for c in t.CLASSES] == list(t.CLASSES)
    with pytest.raises(ValueError, match="AXImage"):
        t.class_id("AXImage")
