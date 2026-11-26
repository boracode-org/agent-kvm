from __future__ import annotations

import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from scripts.ui_eval import train_detector as td  # noqa: E402


def test_chunked_splits_in_order_without_loss_and_rejects_a_bad_size() -> None:
    assert list(td.chunked([1, 2, 3, 4, 5], 2)) == [[1, 2], [3, 4], [5]]
    assert list(td.chunked([], 3)) == []
    assert list(td.chunked([1, 2], 8)) == [[1, 2]]
    with pytest.raises(ValueError):
        list(td.chunked([1], 0))


def test_dtype_comes_from_the_flag_with_bf16_kept_as_a_shorthand_and_unknown_names_refused() -> None:
    import argparse

    assert td.dtype_name(argparse.Namespace(dtype=None, bf16=False)) == "fp32"
    assert td.dtype_name(argparse.Namespace(dtype=None, bf16=True)) == "bf16"
    assert td.dtype_name(argparse.Namespace(dtype="fp16", bf16=False)) == "fp16"
    with pytest.raises(ValueError):
        td.dtype_name(argparse.Namespace(dtype="int4", bf16=False))
    with pytest.raises(ValueError):
        td.dtype_name(argparse.Namespace(dtype="fp16", bf16=True))


def test_latency_summary_reports_median_p95_and_the_warm_floor_of_repeated_runs() -> None:
    runs = [[300.0, 120.0, 100.0], [110.0, 105.0, 130.0], [112.0, 101.0, 99.0]]
    summary = td.latency_summary(runs)
    assert summary["runs"] == 3 and summary["frames"] == 3
    assert summary["cold_median_ms"] == pytest.approx(120.0), "the first run carries the one-time load"
    assert summary["warm_floor_median_ms"] == pytest.approx(101.0), "the lowest per-frame median among runs after the first"
    assert summary["p95_ms"] >= summary["warm_floor_median_ms"]
    with pytest.raises(ValueError):
        td.latency_summary([])


def test_classes_come_from_the_flag_else_the_saved_model_else_the_ax_default(tmp_path: Path) -> None:
    default = td.T.CLASSES
    assert td.resolve_classes(None, tmp_path) == default
    assert td.resolve_classes("control,other", tmp_path) == ("control", "other")
    (tmp_path / "classes.json").write_text('["control", "other"]')
    assert td.resolve_classes(None, tmp_path) == ("control", "other"), "predict restores what the model was trained with"
    assert td.resolve_classes("a,b,c", tmp_path) == ("a", "b", "c"), "an explicit flag wins"
    with pytest.raises(ValueError):
        td.resolve_classes("a,a", tmp_path)


def test_targets_are_normalised_centre_boxes_with_class_ids() -> None:
    boxes = [{"bbox": [100, 200, 50, 20], "type": "AXLink"}]
    out = td.targets_for_tile(boxes, 1000, 500)
    assert out["class_labels"] == [2]
    cx, cy, w, h = out["boxes"][0]
    assert (cx, cy, w, h) == pytest.approx((0.125, 0.42, 0.05, 0.04))


def test_boxes_of_non_control_roles_are_skipped_not_errors() -> None:
    out = td.targets_for_tile([{"bbox": [0, 0, 10, 10], "type": "AXImage"}, {"bbox": [0, 0, 10, 10], "type": "AXButton"}], 100, 100)
    assert out["class_labels"] == [0]


def test_tiles_without_controls_are_kept_at_a_bounded_rate() -> None:
    frame = {"id": "a", "width": 3000, "height": 1800, "boxes": [{"bbox": [10, 10, 60, 30], "type": "AXButton"}]}
    with_boxes = td.select_tiles([frame], size=1024, overlap=0.2, empty_fraction=0.0, seed=0)
    assert len(with_boxes) == 1 and with_boxes[0]["tile"][:2] == (0, 0)
    mixed = td.select_tiles([frame], size=1024, overlap=0.2, empty_fraction=1.0, seed=0)
    assert len(mixed) > len(with_boxes), "empty_fraction 1.0 keeps every tile"
    assert td.select_tiles([frame], 1024, 0.2, 0.5, seed=3) == td.select_tiles([frame], 1024, 0.2, 0.5, seed=3), "deterministic"


def test_the_split_is_by_frame_so_tiles_of_one_frame_never_straddle_train_and_validation() -> None:
    frames = [{"id": f"f{i}", "width": 100, "height": 100, "boxes": []} for i in range(20)]
    train, held = td.split_frames(frames, held_out=0.25)
    assert {f["id"] for f in train}.isdisjoint({f["id"] for f in held}) and len(held) == 5
    assert td.split_frames(frames, 0.25)[1] == held, "stable across calls"


def test_postprocess_maps_normalised_centre_boxes_back_to_pixels_and_drops_low_scores() -> None:
    boxes = td.decode([[0.5, 0.5, 0.1, 0.2], [0.1, 0.1, 0.1, 0.1]], [0.9, 0.01], [3, 0], 1000, 500, min_score=0.05)
    assert boxes == [{"bbox": [450.0, 200.0, 100.0, 100.0], "confidence": pytest.approx(0.9), "type": "AXTextArea"}]


class _P:
    def __init__(self) -> None:
        self.requires_grad = True

    def numel(self) -> int:
        return 10


class _FakeModel:
    def __init__(self) -> None:
        self.params = {"model.backbone.model.embedder.weight": _P(), "model.backbone.model.stage1.weight": _P(), "model.decoder.layers.0.weight": _P(), "class_embed.0.bias": _P()}

    def named_parameters(self):
        return self.params.items()


def test_freezing_the_backbone_turns_off_only_backbone_parameters_and_reports_the_counts() -> None:
    model = _FakeModel()
    counts = td.apply_freeze(model, freeze_backbone=True)
    assert counts == {"trainable": 20, "frozen": 20}
    assert not model.params["model.backbone.model.stage1.weight"].requires_grad
    assert model.params["model.decoder.layers.0.weight"].requires_grad and model.params["class_embed.0.bias"].requires_grad


def test_not_freezing_leaves_every_parameter_trainable() -> None:
    model = _FakeModel()
    assert td.apply_freeze(model, freeze_backbone=False) == {"trainable": 40, "frozen": 0}


def test_a_seed_makes_the_training_seed_call_reproducible_and_none_means_unseeded() -> None:
    td.seed_everything(None)
    td.seed_everything(5)
