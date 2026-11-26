from __future__ import annotations

import json
import sys
from pathlib import Path

from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parents[3]))
from scripts.ui_eval import draw_truth as d  # noqa: E402


def test_each_role_gets_its_own_colour_and_the_boxes_are_drawn_on_a_copy(tmp_path: Path) -> None:
    frame = tmp_path / "f.png"
    Image.new("RGB", (100, 60), "white").save(frame)
    boxes = [{"bbox": [10, 10, 20, 10], "type": "AXButton"}, {"bbox": [50, 30, 20, 10], "type": "AXLink"}]
    out = d.draw(frame, boxes)
    assert out.size == (100, 60) and out.getpixel((10, 10)) != (255, 255, 255)
    assert d.COLOURS["AXButton"] != d.COLOURS["AXLink"] and Image.open(frame).getpixel((10, 10)) == (255, 255, 255)


def test_the_cli_writes_the_overlay_for_the_named_frame(tmp_path: Path) -> None:
    Image.new("RGB", (100, 60), "white").save(tmp_path / "n01.png")
    truth = tmp_path / "t.json"
    truth.write_text(json.dumps({"frames": [{"id": "n01", "width": 100, "height": 60, "boxes": [{"bbox": [5, 5, 10, 10], "type": "AXTextArea"}]}]}))
    assert d.main([str(truth), "n01", "--image", str(tmp_path / "n01.png"), "--out", str(tmp_path / "o.png")]) == 0 and (tmp_path / "o.png").exists()
