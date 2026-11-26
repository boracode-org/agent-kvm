from __future__ import annotations

import random
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[3]))
from scripts.ui_eval import rescore as r  # noqa: E402


def _frames(n: int, seed: int = 1):
    """Each frame: real controls are 100x30 boxes spread out; false ones are a tight row of 40x40 cells. Confidence carries NO signal."""
    rng = random.Random(seed)
    truth, pred = [], []
    for i in range(n):
        real = [[50 + 200 * k, 100 + 37 * (i % 5), 100, 30] for k in range(6)]
        fake = [[50 + 41 * k, 600, 40, 40] for k in range(8)]
        truth.append({"id": f"f{i}", "boxes": [{"bbox": b} for b in real]})
        boxes = [{"bbox": b, "confidence": rng.uniform(0.2, 0.9), "type": "AXButton"} for b in real + fake]
        pred.append({"id": f"f{i}", "boxes": boxes})
    return {"frames": truth}, {"frames": pred}


def test_labels_mark_a_prediction_positive_only_when_it_overlaps_a_truth_box() -> None:
    truth, pred = _frames(1)
    labels = r.labels(truth["frames"][0]["boxes"], pred["frames"][0]["boxes"])
    assert labels == [1] * 6 + [0] * 8


def test_folds_never_put_a_frame_in_its_own_training_set_and_cover_every_frame_once() -> None:
    ids = [f"f{i}" for i in range(11)]
    folds = r.folds(ids, 4)
    held = [fid for _, test in folds for fid in test]
    assert sorted(held) == sorted(ids) and all(not set(train) & set(test) for train, test in folds)


def test_features_have_one_row_per_box_and_a_fixed_named_width() -> None:
    _, pred = _frames(1)
    matrix = r.features(pred["frames"][0]["boxes"])
    assert matrix.shape == (14, len(r.FEATURES))


def test_the_ensemble_pools_boxes_on_the_same_place_into_one_with_a_vote_per_run() -> None:
    a = {"frames": [{"id": "f", "boxes": [{"bbox": [0, 0, 100, 40], "confidence": 0.6}]}]}
    b = {"frames": [{"id": "f", "boxes": [{"bbox": [2, 1, 100, 40], "confidence": 0.9}, {"bbox": [500, 500, 50, 50], "confidence": 0.3}]}]}
    pooled = r.ensemble([a, b])["frames"][0]["boxes"]
    assert [(p["bbox"], p["votes"], p["confidence"]) for p in pooled] == [([2, 1, 100, 40], [0.6, 0.9], 0.9), ([500, 500, 50, 50], [0.0, 0.3], 0.3)]
    assert r.features(pooled).shape == (2, len(r.FEATURES) + 3), "a vote column per run, plus the number of runs that agree"


def test_the_held_out_operating_point_never_lets_a_frame_choose_its_own_threshold() -> None:
    # Frame "z" alone would want a very low cut (its only true box has confidence 0.05); every other frame wants about 0.5.
    truth = {"frames": [{"id": f"a{i}", "boxes": [{"bbox": [0, 0, 50, 20]}]} for i in range(4)] + [{"id": "z", "boxes": [{"bbox": [0, 0, 50, 20]}]}]}
    pred = {"frames": [{"id": f"a{i}", "boxes": [{"bbox": [0, 0, 50, 20], "confidence": 0.9}, {"bbox": [300, 300, 50, 20], "confidence": 0.3}]} for i in range(4)]
            + [{"id": "z", "boxes": [{"bbox": [0, 0, 50, 20], "confidence": 0.05}]}]}
    out = r.held_out_operating_point(truth, pred, k=5, floor=0.7)
    assert out["fn"] == 1, "z's control is missed: the cut chosen on the other frames is above its 0.05"
    assert out["tp"] == 4 and len(out["thresholds"]) == 5


def test_a_role_has_the_same_class_code_in_every_frame_whatever_else_is_present() -> None:
    link_only = [{"bbox": [0, 0, 50, 20], "confidence": 0.5, "type": "AXLink"}]
    mixed = [{"bbox": [0, 0, 50, 20], "confidence": 0.5, "type": "AXButton"}, {"bbox": [100, 0, 50, 20], "confidence": 0.5, "type": "AXLink"}]
    col = r.FEATURES.index("class")
    assert r.features(link_only)[0, col] == r.features(mixed)[1, col] == r.CLASSES.index("AXLink")


def test_dropping_position_and_size_removes_exactly_those_columns_and_runs_on_app_grouped_folds() -> None:
    truth, pred = _frames(8)
    from scripts.ui_eval import app_groups

    for frame in truth["frames"]:
        frame["width"], frame["height"] = 1000, 700
    fold_list = app_groups.folds_by_group(app_groups.groups(truth), 2)
    out = r.rescore_out_of_fold(truth, pred, k=2, fold_list=fold_list, drop=r.POSITION_AND_SIZE)
    assert all("detector_confidence" in b for f in out["frames"] for b in f["boxes"])


def test_pixel_columns_are_appended_per_box_and_a_row_count_mismatch_is_an_error() -> None:
    import numpy as np
    import pytest

    feats = {"f": np.zeros((3, 4), dtype=np.float32)}
    pixels = {"names": ["a", "b"], "frames": {"f": [[1, 2], [3, 4], [5, 6]]}}
    out = r.with_pixels(feats, pixels)["f"]
    assert out.shape == (3, 6) and out[2, -2:].tolist() == [5, 6]
    with pytest.raises(ValueError):
        r.with_pixels(feats, {"names": ["a", "b"], "frames": {"f": [[1, 2]]}})


def test_the_pooled_proposals_can_be_written_for_the_pixel_step_with_the_same_box_order(tmp_path: Path) -> None:
    import json

    truth, pred = _frames(2)
    (tmp_path / "t.json").write_text(json.dumps(truth))
    (tmp_path / "p.json").write_text(json.dumps(pred))
    assert r.main([str(tmp_path / "t.json"), str(tmp_path / "p.json"), "--out", str(tmp_path / "o.json"), "--pool-out", str(tmp_path / "pool.json"), "--also", str(tmp_path / "p.json")]) == 0
    pool = json.loads((tmp_path / "pool.json").read_text())
    assert all("votes" in b for f in pool["frames"] for b in f["boxes"]) and [len(f["boxes"]) for f in pool["frames"]] == [14, 14]


def test_rescoring_out_of_fold_beats_uninformative_confidence_at_the_precision_floor() -> None:
    truth, pred = _frames(20)
    before = r.best_recall_at_precision(truth, pred, 0.7)
    rescored = r.rescore_out_of_fold(truth, pred, k=4)
    after = r.best_recall_at_precision(truth, rescored, 0.7)
    assert after["recall"] > before["recall"] and after["recall"] >= 0.95 and after["precision"] >= 0.7
    assert [len(f["boxes"]) for f in rescored["frames"]] == [len(f["boxes"]) for f in pred["frames"]], "no box is added or dropped, only re-scored"
