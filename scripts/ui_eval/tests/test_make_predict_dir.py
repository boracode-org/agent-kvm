from __future__ import annotations

import json
import sys
from pathlib import Path

from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parents[3]))
from scripts.ui_eval import make_predict_dir as m  # noqa: E402


def test_every_truth_frame_becomes_a_png_next_to_a_copy_of_the_truth(tmp_path: Path) -> None:
    frames = tmp_path / "frames"
    frames.mkdir()
    Image.new("RGB", (40, 20), "white").save(frames / "f01.jpg")
    Image.new("RGB", (40, 20), "black").save(frames / "f02.png")
    truth = tmp_path / "truth.json"
    truth.write_text(json.dumps({"frames": [{"id": "f01", "width": 40, "height": 20, "boxes": []}, {"id": "f02", "width": 40, "height": 20, "boxes": []}]}))
    out = tmp_path / "data"
    assert m.make(frames, truth, out) == ["f01", "f02"]
    assert Image.open(out / "images" / "f01.png").size == (40, 20) and json.loads((out / "ground_truth.json").read_text())["frames"][0]["id"] == "f01"


def test_frames_can_come_from_several_folders(tmp_path: Path) -> None:
    a, b = tmp_path / "a", tmp_path / "b"
    a.mkdir()
    b.mkdir()
    Image.new("RGB", (40, 20), "white").save(a / "f01.png")
    Image.new("RGB", (40, 20), "black").save(b / "n01.jpg")
    truth = tmp_path / "t.json"
    truth.write_text(json.dumps({"frames": [{"id": "f01", "width": 40, "height": 20, "boxes": []}, {"id": "n01", "width": 40, "height": 20, "boxes": []}]}))
    assert m.make([a, b], truth, tmp_path / "out") == ["f01", "n01"]


def test_a_truth_frame_without_an_image_is_an_error_naming_it(tmp_path: Path) -> None:
    import pytest

    (tmp_path / "frames").mkdir()
    truth = tmp_path / "t.json"
    truth.write_text(json.dumps({"frames": [{"id": "f09", "width": 1, "height": 1, "boxes": []}]}))
    with pytest.raises(FileNotFoundError, match="f09"):
        m.make(tmp_path / "frames", truth, tmp_path / "d")
