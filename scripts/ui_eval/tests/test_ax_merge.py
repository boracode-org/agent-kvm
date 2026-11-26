from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[3]))
from scripts.ui_eval import ax_merge as m  # noqa: E402


def ax(role: str, title: str, x: float, y: float, w: float, h: float) -> dict:
    return {"role": role, "title": title, "x": x, "y": y, "w": w, "h": h}


def det(role: str, x: int, y: int, w: int, h: int, conf: float = 0.9) -> dict:
    return {"type": role, "bbox": [x, y, w, h], "confidence": conf}


def test_a_detection_that_overlaps_a_tree_node_becomes_one_node_with_the_trees_name_and_role() -> None:
    nodes = m.merge([ax("AXButton", "Save", 100, 100, 80, 30)], [det("AXLink", 102, 101, 78, 29)])
    assert len(nodes) == 1
    assert nodes[0]["source"] == "both" and nodes[0]["name"] == "Save" and nodes[0]["role"] == "AXButton"
    assert nodes[0]["bbox"] == [100, 100, 80, 30]  # the tree's box wins: it is exact


def test_a_tree_node_the_detector_missed_is_kept_and_a_detection_without_a_node_is_kept() -> None:
    nodes = m.merge([ax("AXButton", "Only in tree", 10, 10, 50, 20)], [det("AXButton", 500, 500, 40, 40, conf=0.77)])
    by_source = {n["source"]: n for n in nodes}
    assert set(by_source) == {"ax", "detector"}
    assert by_source["ax"]["name"] == "Only in tree" and by_source["detector"]["name"] == "" and by_source["detector"]["confidence"] == 0.77


def test_each_detection_is_used_once_even_when_two_tree_nodes_overlap_it() -> None:
    nodes = m.merge([ax("AXButton", "A", 0, 0, 100, 100), ax("AXButton", "B", 10, 10, 100, 100)], [det("AXButton", 5, 5, 100, 100)])
    assert sorted(n["source"] for n in nodes) == ["ax", "both"]


def test_tree_points_are_scaled_to_pixels_before_matching() -> None:
    nodes = m.merge([ax("AXButton", "Retina", 50, 50, 40, 15)], [det("AXButton", 100, 100, 80, 30)], scale=2.0)
    assert len(nodes) == 1 and nodes[0]["source"] == "both" and nodes[0]["bbox"] == [100, 100, 80, 30]


def test_refs_follow_reading_order_and_are_stable_for_the_same_input() -> None:
    inputs = ([ax("AXButton", "Low", 10, 300, 40, 20), ax("AXButton", "High", 200, 20, 40, 20), ax("AXButton", "HighLeft", 10, 20, 40, 20)], [])
    nodes = m.merge(*inputs)
    assert [n["name"] for n in nodes] == ["HighLeft", "High", "Low"] and [n["ref"] for n in nodes] == ["@k1", "@k2", "@k3"]
    assert m.merge(*inputs) == nodes


def test_nothing_in_nothing_out() -> None:
    assert m.merge([], []) == []
