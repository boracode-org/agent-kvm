from __future__ import annotations

import json
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from scripts.ui_eval import detect as d  # noqa: E402


def test_yolo_output_becomes_xywh_boxes_with_names_and_confidence() -> None:
    boxes = d.yolo_to_boxes([[10, 20, 110, 70], [0, 0, 4, 4]], [0.9, 0.2], [1, 0], {0: "AXImage", 1: "AXButton"}, min_conf=0.25)
    assert boxes == [{"bbox": [10, 20, 100, 50], "confidence": 0.9, "type": "AXButton"}], "below-threshold boxes are dropped"


def test_yolo_unknown_class_ids_keep_a_numeric_name_instead_of_crashing() -> None:
    assert d.yolo_to_boxes([[0, 0, 10, 10]], [0.5], [7], {}, min_conf=0.1)[0]["type"] == "class7"


def test_the_yolo_image_size_reaches_the_model_call_and_is_recorded(monkeypatch) -> None:
    seen = {}

    class Result:
        names = {0: "AXButton"}

        class boxes:
            xyxy = type("T", (), {"tolist": lambda self: [[0, 0, 10, 10]]})()
            conf = type("T", (), {"tolist": lambda self: [0.9]})()
            cls = type("T", (), {"tolist": lambda self: [0]})()

    class FakeYolo:
        def __init__(self, weights):
            pass

        def predict(self, path, **kwargs):
            seen.update(kwargs)
            return [Result()]

    monkeypatch.setitem(sys.modules, "ultralytics", type("M", (), {"YOLO": FakeYolo}))
    detect = d.yolo_detector("w.pt", 0.05, imgsz=1280)
    assert detect(Path("x.png"))[0]["bbox"] == [0, 0, 10, 10]
    assert seen["imgsz"] == 1280 and seen["conf"] == 0.05


def write_gt(tmp: Path, ids: list[str]) -> Path:
    gt = tmp / "ground_truth.json"
    gt.write_text(json.dumps({"frames": [{"id": i, "width": 10, "height": 10, "boxes": [{"bbox": [0, 0, 5, 5], "type": "AXButton"}]} for i in ids]}))
    return gt


def test_run_writes_predictions_for_every_ground_truth_frame(tmp_path) -> None:
    (tmp_path / "images").mkdir()
    for i in ("a", "b"):
        (tmp_path / "images" / f"{i}.png").write_bytes(b"x")
    gt = write_gt(tmp_path, ["a", "b"])
    out = tmp_path / "preds.json"
    d.run(lambda path: [{"bbox": [0, 0, 5, 5], "confidence": 0.8, "type": "AXButton"}], tmp_path / "images", gt, out, detector_name="fake")
    doc = json.loads(out.read_text())
    assert [f["id"] for f in doc["frames"]] == ["a", "b"]
    assert doc["detector"] == "fake" and doc["frames"][0]["boxes"][0]["confidence"] == 0.8


def test_run_refuses_a_missing_image_instead_of_scoring_it_as_no_detections(tmp_path) -> None:
    (tmp_path / "images").mkdir()
    gt = write_gt(tmp_path, ["a"])
    with pytest.raises(FileNotFoundError, match="a"):
        d.run(lambda path: [], tmp_path / "images", gt, tmp_path / "p.json", detector_name="fake")


def test_run_records_timing_per_frame(tmp_path) -> None:
    (tmp_path / "images").mkdir()
    (tmp_path / "images" / "a.png").write_bytes(b"x")
    d.run(lambda path: [], tmp_path / "images", write_gt(tmp_path, ["a"]), tmp_path / "p.json", detector_name="fake")
    doc = json.loads((tmp_path / "p.json").read_text())
    assert doc["frames"][0]["ms"] >= 0 and doc["total_ms"] >= 0
