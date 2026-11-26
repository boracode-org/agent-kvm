from __future__ import annotations

import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[3]))
from scripts.ui_eval import vote_score as v  # noqa: E402


def test_each_mode_turns_the_runs_votes_into_one_confidence() -> None:
    votes = [0.8, 0.0, 0.4, 0.0]
    assert v.score(votes, "max") == 0.8
    assert v.score(votes, "mean") == pytest.approx(0.3)
    assert v.score([0.0, 0.0], "mean") == 0.0


def test_unknown_mode_is_refused_and_the_rest_of_the_box_is_unchanged() -> None:
    with pytest.raises(ValueError):
        v.score([0.5], "median-of-vibes")
    pool = {"frames": [{"id": "f", "boxes": [{"bbox": [0, 0, 10, 10], "type": "AXButton", "confidence": 0.9, "votes": [0.9, 0.3]}]}]}
    out = v.apply(pool, "mean")["frames"][0]["boxes"][0]
    assert out["bbox"] == [0, 0, 10, 10] and out["type"] == "AXButton" and out["confidence"] == pytest.approx(0.6) and out["detector_confidence"] == 0.9
