from __future__ import annotations

import json
import sys
from pathlib import Path

from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parents[3]))
from scripts.ui_eval import stage_real_frames as s  # noqa: E402


def test_distinct_frames_are_copied_under_short_stable_names_with_a_mapping(tmp_path: Path) -> None:
    src = tmp_path / "src"
    src.mkdir()
    for name in ("a.jpg", "b.png"):
        Image.new("RGB", (40, 30), "white").save(src / name)
    inventory = tmp_path / "inv.json"
    inventory.write_text(json.dumps({"distinct": [str(src / "a.jpg"), str(src / "b.png")], "items": [
        {"path": str(src / "a.jpg"), "width": 40, "height": 30, "sha256": "aa"}, {"path": str(src / "b.png"), "width": 40, "height": 30, "sha256": "bb"}]}))
    dest = tmp_path / "frames"
    mapping = s.stage(inventory, dest)
    assert [m["name"] for m in mapping] == ["f01.jpg", "f02.png"] and (dest / "f01.jpg").is_file() and (dest / "f02.png").is_file()
    assert mapping[0]["sha256"] == "aa" and json.loads((dest / "mapping.json").read_text())[1]["source"].endswith("b.png")
    assert [m["name"] for m in s.stage(inventory, dest)] == ["f01.jpg", "f02.png"], "staging again is a no-op, not a duplicate"


def test_only_frames_of_the_requested_size_are_staged(tmp_path: Path) -> None:
    src = tmp_path / "src"
    src.mkdir()
    Image.new("RGB", (40, 30), "white").save(src / "a.png")
    Image.new("RGB", (80, 60), "white").save(src / "b.png")
    inv = tmp_path / "inv.json"
    inv.write_text(json.dumps({"distinct": [str(src / "a.png"), str(src / "b.png")], "items": [
        {"path": str(src / "a.png"), "width": 40, "height": 30, "sha256": "aa"}, {"path": str(src / "b.png"), "width": 80, "height": 60, "sha256": "bb"}]}))
    assert [m["source"].endswith("b.png") for m in s.stage(inv, tmp_path / "out", size=(80, 60))] == [True]
