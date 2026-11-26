from __future__ import annotations

import sys
from pathlib import Path

from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parents[3]))
from scripts.ui_eval import fp_audit_sheet as s  # noqa: E402


def _doc(frames):
    return {"frames": [{"id": fid, "boxes": boxes} for fid, boxes in frames.items()]}


def test_unmatched_predictions_are_those_touching_no_truth_box() -> None:
    truth = _doc({"a": [{"bbox": [0, 0, 100, 100]}]})
    pred = _doc({"a": [
        {"bbox": [0, 0, 100, 100], "confidence": 0.9},
        {"bbox": [500, 500, 40, 20], "confidence": 0.8},
        {"bbox": [10, 10, 20, 20], "confidence": 0.7},
        {"bbox": [700, 700, 40, 20], "confidence": 0.2},
    ]})
    found = s.unmatched(truth, pred, min_conf=0.5)
    assert [(f, [b["bbox"] for b in boxes]) for f, boxes in found.items()] == [("a", [[500, 500, 40, 20]])], "a box inside a truth box or below the floor is not unmatched"


def test_frames_are_ranked_by_unmatched_count_and_limited() -> None:
    found = {"a": [{}], "b": [{}, {}, {}], "c": [{}, {}]}
    assert s.top_frames(found, 2) == ["b", "c"]


def test_the_sheet_is_a_png_with_both_colours_drawn(tmp_path: Path) -> None:
    image = Image.new("RGB", (400, 300), "white")
    out = tmp_path / "x.png"
    s.render(image, truth_boxes=[{"bbox": [10, 10, 100, 40]}], unmatched_boxes=[{"bbox": [200, 100, 80, 30], "confidence": 0.9}], out=out, scale=1)
    rendered = Image.open(out).convert("RGB")
    colours = {rendered.getpixel((10, 10)), rendered.getpixel((200, 100))}
    assert s.GREEN in colours and s.RED in colours
