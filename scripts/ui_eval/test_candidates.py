from __future__ import annotations

import sys
from pathlib import Path

import pytest

np = pytest.importorskip("numpy")
sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from scripts.ui_eval import candidates as c  # noqa: E402


def box(x, y, w, h, conf, source="yolo", typ="AXButton"):
    return {"bbox": [x, y, w, h], "confidence": conf, "source": source, "type": typ}


def test_union_keeps_every_source_and_tags_it() -> None:
    merged = c.union({"yolo": [{"bbox": [0, 0, 10, 10], "confidence": 0.9, "type": "AXButton"}], "classic": [{"bbox": [50, 50, 20, 20], "confidence": 0.6, "type": "button"}]})
    assert sorted(m["source"] for m in merged) == ["classic", "yolo"]


def test_consensus_counts_other_sources_that_agree_and_the_best_confidence_among_them() -> None:
    cands = [box(0, 0, 10, 10, 0.9, "yolo"), box(1, 1, 10, 10, 0.4, "classic"), box(100, 100, 10, 10, 0.8, "yolo")]
    feats = c.consensus_features(cands)
    assert feats[0]["other_sources_agree"] == 1 and feats[0]["best_other_conf"] == pytest.approx(0.4)
    assert feats[2]["other_sources_agree"] == 0 and feats[2]["best_other_conf"] == 0.0


def test_same_source_overlaps_are_counted_separately_from_cross_source_agreement() -> None:
    cands = [box(0, 0, 10, 10, 0.9), box(1, 0, 10, 10, 0.5), box(2, 0, 10, 10, 0.3)]
    feats = c.consensus_features(cands)
    assert feats[0]["same_source_overlaps"] == 2 and feats[0]["other_sources_agree"] == 0


def test_geometry_features_are_scale_free_and_finite() -> None:
    f = c.geometry_features(box(100, 50, 40, 20, 0.7), width=1000, height=500)
    assert f["aspect"] == pytest.approx(2.0) and f["rel_area"] == pytest.approx(800 / 500000)
    assert f["rel_cx"] == pytest.approx(0.12) and f["rel_cy"] == pytest.approx(0.12)
    assert all(np.isfinite(v) for v in f.values())


def test_pixel_features_include_the_depth_cues_and_survive_a_box_at_the_frame_edge() -> None:
    pytest.importorskip("serves.ocr.controls", reason="optional OCR control-signal package, not part of this repository")
    gray = np.full((60, 80), 120, np.uint8)
    gray[20:40, 20:60] = 220  # a bright flat patch
    inside = c.pixel_features(gray, [20, 20, 40, 20])
    assert {"interior_std", "edge_density", "outline_depth", "shadow_drop"} <= set(inside)
    assert inside["interior_std"] < 1.0
    edge = c.pixel_features(gray, [0, 0, 80, 60])
    assert all(np.isfinite(v) for v in edge.values())


def test_a_zero_area_box_gets_zero_pixel_features_instead_of_nan() -> None:
    gray = np.zeros((10, 10), np.uint8)
    assert all(v == 0.0 for v in c.pixel_features(gray, [5, 5, 0, 0]).values())


def test_nms_keeps_the_highest_score_and_drops_near_duplicates_only() -> None:
    cands = [box(0, 0, 10, 10, 0.5), box(1, 0, 10, 10, 0.9), box(50, 50, 10, 10, 0.4)]
    kept = c.nms(cands, score_key="confidence", iou_threshold=0.5)
    assert [k["confidence"] for k in kept] == [0.9, 0.4]


def test_labels_mark_a_candidate_positive_when_it_overlaps_any_truth_box() -> None:
    cands = [box(0, 0, 10, 10, 0.9), box(100, 100, 10, 10, 0.9)]
    assert c.label(cands, [[1, 0, 10, 10]], iou_threshold=0.5) == [1, 0]


def test_the_feature_vector_has_a_fixed_order_and_one_hot_types() -> None:
    names = c.FEATURE_NAMES
    assert len(names) == len(set(names))
    cand = box(0, 0, 10, 10, 0.9, typ="AXTextArea")
    row = c.vector(cand, {"other_sources_agree": 0, "best_other_conf": 0.0, "same_source_overlaps": 0}, c.geometry_features(cand, 100, 100), {"interior_std": 0.0, "edge_density": 0.0, "outline_depth": 0.0, "shadow_drop": 0.0})
    assert len(row) == len(names) and row[names.index("type_AXTextArea")] == 1.0 and row[names.index("type_AXButton")] == 0.0
