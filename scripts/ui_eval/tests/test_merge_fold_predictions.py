from __future__ import annotations

import json
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[3]))
from scripts.ui_eval import merge_fold_predictions as m  # noqa: E402


def _pred(path: Path, ids: list[str]) -> Path:
    path.write_text(json.dumps({"detector": "d", "settings": {"fold": path.stem}, "frames": [{"id": i, "boxes": []} for i in ids]}))
    return path


def test_the_folds_merge_into_one_prediction_covering_every_frame_once(tmp_path: Path) -> None:
    a, b = _pred(tmp_path / "a.json", ["f01", "f02"]), _pred(tmp_path / "b.json", ["f03"])
    merged = m.merge([a, b], expected=["f01", "f02", "f03"])
    assert [f["id"] for f in merged["frames"]] == ["f01", "f02", "f03"] and len(merged["settings"]["folds"]) == 2


def test_a_frame_held_out_twice_or_never_is_an_error(tmp_path: Path) -> None:
    a, b = _pred(tmp_path / "a.json", ["f01", "f02"]), _pred(tmp_path / "b.json", ["f02"])
    with pytest.raises(ValueError, match="f02"):
        m.merge([a, b], expected=["f01", "f02"])
    with pytest.raises(ValueError, match="f03"):
        m.merge([a], expected=["f01", "f02", "f03"])
