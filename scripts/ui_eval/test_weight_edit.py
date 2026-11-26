from __future__ import annotations

import sys
from pathlib import Path

import numpy as np
import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from scripts.ui_eval import weight_edit as w  # noqa: E402


def state(scale: float) -> dict:
    return {"a.weight": np.full((2, 2), scale, dtype=np.float32), "b.bias": np.array([scale, scale * 2], dtype=np.float32), "steps": np.array([7], dtype=np.int64)}


def test_alpha_zero_is_the_base_and_alpha_one_is_the_tuned_model() -> None:
    base, tuned = state(1.0), state(3.0)
    zero = w.interpolate(base, tuned, 0.0)
    one = w.interpolate(base, tuned, 1.0)
    assert np.allclose(zero["a.weight"], 1.0) and np.allclose(one["a.weight"], 3.0)


def test_half_way_and_extrapolation_follow_the_task_vector_formula() -> None:
    base, tuned = state(1.0), state(3.0)
    assert np.allclose(w.interpolate(base, tuned, 0.5)["b.bias"], [2.0, 4.0])
    assert np.allclose(w.interpolate(base, tuned, 1.5)["a.weight"], 4.0), "theta0 + 1.5 (theta1 - theta0) = 1 + 3"


def test_integer_tensors_are_copied_from_the_tuned_model_not_blended() -> None:
    base, tuned = state(1.0), state(3.0)
    tuned["steps"] = np.array([99], dtype=np.int64)
    assert w.interpolate(base, tuned, 0.5)["steps"].tolist() == [99]


def test_a_missing_key_or_a_shape_change_is_refused() -> None:
    base, tuned = state(1.0), state(3.0)
    del tuned["b.bias"]
    with pytest.raises(ValueError, match="b.bias"):
        w.interpolate(base, tuned, 0.5)
    tuned = state(3.0)
    tuned["a.weight"] = np.zeros((3, 3), dtype=np.float32)
    with pytest.raises(ValueError, match="shape"):
        w.interpolate(base, tuned, 0.5)


def test_a_soup_is_the_mean_and_needs_at_least_two_models() -> None:
    soup = w.soup([state(1.0), state(3.0), state(5.0)])
    assert np.allclose(soup["a.weight"], 3.0)
    with pytest.raises(ValueError):
        w.soup([state(1.0)])


def test_dtype_is_preserved() -> None:
    out = w.interpolate(state(1.0), state(3.0), 0.5)
    assert out["a.weight"].dtype == np.float32 and out["steps"].dtype == np.int64


def test_a_random_same_budget_edit_moves_each_tensor_by_the_same_distance_as_the_task_vector() -> None:
    base, tuned = state(1.0), state(3.0)
    edited = w.random_same_budget(base, tuned, 1.0, seed=7)
    for key in ("a.weight", "b.bias"):
        step = np.linalg.norm(edited[key] - base[key])
        budget = np.linalg.norm(tuned[key] - base[key])
        assert abs(step - budget) < 1e-4 * max(budget, 1.0), key
    assert not np.allclose(edited["a.weight"], tuned["a.weight"]), "a random direction, not the task direction"


def test_the_random_edit_scales_with_alpha_is_reproducible_by_seed_and_copies_integers() -> None:
    base, tuned = state(1.0), state(3.0)
    half = w.random_same_budget(base, tuned, 0.5, seed=7)
    full = w.random_same_budget(base, tuned, 1.0, seed=7)
    assert np.allclose(half["a.weight"] - base["a.weight"], 0.5 * (full["a.weight"] - base["a.weight"]), atol=1e-5)
    assert np.allclose(w.random_same_budget(base, tuned, 1.0, seed=7)["a.weight"], full["a.weight"])
    assert not np.allclose(w.random_same_budget(base, tuned, 1.0, seed=8)["a.weight"], full["a.weight"])
    assert full["steps"].tolist() == [7] and full["a.weight"].dtype == np.float32


def test_an_alpha_that_is_not_finite_is_refused() -> None:
    with pytest.raises(ValueError):
        w.interpolate(state(1.0), state(3.0), float("nan"))
