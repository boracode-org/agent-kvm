from __future__ import annotations

import json
import sys
from pathlib import Path

from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from scripts.ui_eval import fp_sheet as s  # noqa: E402


def make(tmp: Path) -> tuple[dict, dict, Path]:
    images = tmp / "images"
    images.mkdir()
    Image.new("RGB", (400, 300), "white").save(images / "f1.png")
    truth = {"frames": [{"id": "f1", "boxes": [{"bbox": [10, 10, 40, 20], "type": "AXButton"}]}]}
    pred = {"frames": [{"id": "f1", "boxes": [
        {"bbox": [10, 10, 40, 20], "confidence": 0.9, "type": "AXButton"},     # matched: not shown
        {"bbox": [200, 100, 60, 30], "confidence": 0.8, "type": "AXButton"},   # confident, unmatched: shown
        {"bbox": [300, 200, 50, 20], "confidence": 0.2, "type": "AXLink"},     # low confidence: not shown
    ]}]}
    return truth, pred, images


def test_only_confident_unmatched_predictions_become_cells(tmp_path: Path) -> None:
    truth, pred, images = make(tmp_path)
    cells = s.cells(truth, pred, images, min_conf=0.5, limit=10)
    assert len(cells) == 1 and cells[0]["bbox"] == [200, 100, 60, 30]


def test_the_cells_are_ordered_by_confidence_and_capped(tmp_path: Path) -> None:
    truth, pred, images = make(tmp_path)
    pred["frames"][0]["boxes"] += [{"bbox": [100, 200, 30, 30], "confidence": 0.95, "type": "AXLink"}, {"bbox": [5, 250, 20, 20], "confidence": 0.7, "type": "AXLink"}]
    cells = s.cells(truth, pred, images, min_conf=0.5, limit=2)
    assert [c["confidence"] for c in cells] == [0.95, 0.8]


def test_the_sheet_is_an_image_with_one_labelled_tile_per_cell_and_survives_boxes_at_the_image_edge(tmp_path: Path) -> None:
    truth, pred, images = make(tmp_path)
    pred["frames"][0]["boxes"].append({"bbox": [390, 290, 50, 50], "confidence": 0.9, "type": "AXLink"})  # runs off the frame
    out = tmp_path / "sheet.png"
    count = s.write_sheet(truth, pred, images, out, min_conf=0.5, limit=10, cell=120, columns=2)
    assert count == 2 and out.is_file()
    with Image.open(out) as sheet:
        assert sheet.width == 240 and sheet.height >= 120


def test_a_missing_frame_image_is_an_error_not_a_silent_skip(tmp_path: Path) -> None:
    truth, pred, images = make(tmp_path)
    (images / "f1.png").unlink()
    try:
        s.cells(truth, pred, images, min_conf=0.5, limit=10)
    except FileNotFoundError:
        return
    raise AssertionError("expected FileNotFoundError")


def test_the_cli_writes_the_sheet_and_prints_the_count(tmp_path: Path, capsys) -> None:
    truth, pred, images = make(tmp_path)
    (tmp_path / "t.json").write_text(json.dumps(truth))
    (tmp_path / "p.json").write_text(json.dumps(pred))
    assert s.main([str(tmp_path / "t.json"), str(tmp_path / "p.json"), str(images), str(tmp_path / "o.png")]) == 0
    assert json.loads(capsys.readouterr().out)["cells"] == 1
