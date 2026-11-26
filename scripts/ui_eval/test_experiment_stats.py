from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from scripts.ui_eval import experiment_stats as s  # noqa: E402


def rows(*pairs: tuple[float, float, float]) -> list[dict]:
    return [{"threshold": t, "recall": r, "precision": p} for t, r, p in pairs]


def test_recall_at_precision_interpolates_between_the_two_points_that_straddle_the_target() -> None:
    sweep = rows((0.1, 0.9, 0.5), (0.5, 0.8, 0.7), (0.9, 0.6, 0.9))
    assert abs(s.recall_at_precision(sweep, 0.7) - 0.8) < 1e-9
    assert abs(s.recall_at_precision(sweep, 0.6) - 0.85) < 1e-9


def test_recall_at_precision_is_zero_when_the_target_is_never_reached() -> None:
    assert s.recall_at_precision(rows((0.1, 0.9, 0.4), (0.9, 0.5, 0.6)), 0.7) == 0.0


def test_recall_at_precision_takes_the_best_recall_when_precision_is_already_above_target_everywhere() -> None:
    assert s.recall_at_precision(rows((0.1, 0.9, 0.8), (0.9, 0.5, 0.95)), 0.7) == 0.9


def truth(frames: dict[str, list[list[float]]]) -> dict:
    return {"frames": [{"id": k, "boxes": [{"bbox": b, "type": "AXButton"} for b in v]} for k, v in frames.items()]}


def preds(frames: dict[str, list[tuple[list[float], float]]]) -> dict:
    return {"frames": [{"id": k, "boxes": [{"bbox": b, "type": "AXButton", "confidence": c} for b, c in v]} for k, v in frames.items()]}


def test_the_bootstrap_resamples_apps_with_all_their_frames_and_is_reproducible() -> None:
    t = truth({f"f{i}": [[0, 0, 10, 10]] for i in range(6)})
    good = preds({f"f{i}": [([0, 0, 10, 10], 0.9)] for i in range(6)})
    bad = preds({f"f{i}": [] for i in range(6)})
    apps = {f"f{i}": f"app{i // 2}" for i in range(6)}
    first = s.paired_bootstrap(t, good, bad, apps, target=0.7, resamples=200, seed=1)
    again = s.paired_bootstrap(t, good, bad, apps, target=0.7, resamples=200, seed=1)
    assert first == again
    assert first["delta"] > 0.9 and first["ci_low"] > 0.0


def test_identical_arms_have_a_zero_difference_interval() -> None:
    t = truth({f"f{i}": [[0, 0, 10, 10]] for i in range(4)})
    a = preds({f"f{i}": [([0, 0, 10, 10], 0.9)] for i in range(4)})
    apps = {f"f{i}": f"app{i}" for i in range(4)}
    out = s.paired_bootstrap(t, a, a, apps, target=0.7, resamples=100, seed=3)
    assert out["delta"] == 0.0 and out["ci_low"] == 0.0 and out["ci_high"] == 0.0


def test_the_decision_needs_both_a_positive_interval_and_a_gap_above_the_noise_floor() -> None:
    assert s.decide({"delta": 0.05, "ci_low": 0.01, "ci_high": 0.09}, noise_floor=0.02) == "beats baseline"
    assert s.decide({"delta": 0.05, "ci_low": -0.01, "ci_high": 0.09}, noise_floor=0.02) == "no gain"
    assert s.decide({"delta": 0.01, "ci_low": 0.005, "ci_high": 0.02}, noise_floor=0.02) == "no gain"
    assert s.decide({"delta": -0.05, "ci_low": -0.09, "ci_high": -0.01}, noise_floor=0.02) == "worse than baseline"


def test_the_noise_floor_is_the_largest_gap_between_repeats_of_the_baseline() -> None:
    assert abs(s.noise_floor([0.80, 0.82, 0.79]) - 0.03) < 1e-9
    assert s.noise_floor([0.8]) == 0.0
