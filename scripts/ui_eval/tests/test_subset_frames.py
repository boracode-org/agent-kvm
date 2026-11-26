from __future__ import annotations

import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[3]))
from scripts.ui_eval import subset_frames as s  # noqa: E402


def test_only_the_named_frames_are_kept_in_the_reference_order() -> None:
    doc = {"detector": "x", "frames": [{"id": "a", "boxes": []}, {"id": "b", "boxes": []}, {"id": "c", "boxes": []}]}
    out = s.subset(doc, ["c", "a"])
    assert [f["id"] for f in out["frames"]] == ["c", "a"] and out["detector"] == "x"


def test_a_frame_missing_from_the_source_is_an_error_naming_it() -> None:
    with pytest.raises(ValueError, match="z9"):
        s.subset({"frames": [{"id": "a", "boxes": []}]}, ["a", "z9"])
