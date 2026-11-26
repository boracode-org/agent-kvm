from __future__ import annotations

import sys
from pathlib import Path

import pytest
from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parents[3]))
from scripts.ui_eval import mark_sheet as m  # noqa: E402


def test_candidates_are_filtered_deduplicated_and_numbered_top_to_bottom_then_left_to_right() -> None:
    boxes = [{"bbox": [300, 100, 40, 20], "confidence": 0.9}, {"bbox": [10, 10, 40, 20], "confidence": 0.8}, {"bbox": [11, 11, 40, 20], "confidence": 0.7},
             {"bbox": [5, 5, 3, 3], "confidence": 0.9}, {"bbox": [10, 200, 40, 20], "confidence": 0.5}]
    out = m.candidates(boxes, min_side=8)
    assert [(c["id"], c["bbox"]) for c in out] == [(1, [10, 10, 40, 20]), (2, [300, 100, 40, 20]), (3, [10, 200, 40, 20])], "the near-duplicate and the 3 px speck are gone"


def test_a_pick_expression_names_ids_and_ranges_per_role_and_rejects_unknown_ids_and_roles() -> None:
    cands = [{"id": i, "bbox": [i, i, 20, 20]} for i in range(1, 13)]
    picked = m.parse_pick("AXButton=1,4,7-9;AXLink=12", cands)
    assert picked == {1: "AXButton", 4: "AXButton", 7: "AXButton", 8: "AXButton", 9: "AXButton", 12: "AXLink"}
    with pytest.raises(ValueError):
        m.parse_pick("AXButton=99", cands)
    with pytest.raises(ValueError):
        m.parse_pick("AXBanana=1", cands)
    with pytest.raises(ValueError):
        m.parse_pick("AXButton=1;AXLink=1", cands)


def test_labels_become_a_truth_frame_in_the_score_boxes_format_and_appending_replaces_the_same_frame() -> None:
    cands = [{"id": 1, "bbox": [10, 10, 40, 20]}, {"id": 2, "bbox": [100, 10, 40, 20]}]
    doc = m.truth_with_frame({"frames": []}, "mac-a", 1920, 1080, cands, {1: "AXButton", 2: "AXLink"})
    assert doc["frames"][0] == {"id": "mac-a", "width": 1920, "height": 1080, "boxes": [{"bbox": [10, 10, 40, 20], "type": "AXButton"}, {"bbox": [100, 10, 40, 20], "type": "AXLink"}]}
    again = m.truth_with_frame(doc, "mac-a", 1920, 1080, cands, {2: "AXLink"})
    assert len(again["frames"]) == 1 and len(again["frames"][0]["boxes"]) == 1


def test_prepare_writes_one_shared_candidate_file_per_frame_and_label_reads_a_pick_file(tmp_path: Path) -> None:
    import json

    frames = tmp_path / "frames"
    frames.mkdir()
    img = Image.new("RGB", (300, 200), (40, 40, 40))
    for x in range(20, 120):
        for y in (50, 90):
            img.putpixel((x, y), (220, 220, 220))
    for y in range(50, 91):
        for x in (20, 119):
            img.putpixel((x, y), (220, 220, 220))
    img.save(frames / "f01.png")
    assert m.main(["prepare", str(frames), "--cands-dir", str(tmp_path / "c")]) == 0
    cands = json.loads((tmp_path / "c" / "f01.json").read_text())
    assert cands["width"] == 300 and cands["candidates"] and cands["candidates"][0]["id"] == 1
    pick = tmp_path / "pick.txt"
    pick.write_text("AXButton=1\n")
    truth = tmp_path / "truth.json"
    assert m.main(["label", str(tmp_path / "c" / "f01.json"), "--frame-id", "f01", "--image", "x", "--pick-file", str(pick), "--truth", str(truth)]) == 0
    assert json.loads(truth.read_text())["frames"][0]["boxes"][0]["type"] == "AXButton"
    adds = tmp_path / "adds.txt"
    adds.write_text("# missed controls\n5,5,30,20,AXButton\n60,5,30,20,AXLink\n")
    assert m.main(["label", str(tmp_path / "c" / "f01.json"), "--frame-id", "f01", "--image", "x", "--pick-file", str(pick), "--add-file", str(adds), "--truth", str(truth)]) == 0
    assert [b["type"] for b in json.loads(truth.read_text())["frames"][0]["boxes"]] == ["AXButton", "AXButton", "AXLink"]


def test_the_sheet_zooms_into_a_region_and_lists_only_the_ids_inside_it(tmp_path: Path) -> None:
    image = Image.new("RGB", (400, 300), "white")
    out = tmp_path / "s.png"
    cands = [{"id": 1, "bbox": [10, 10, 60, 30]}, {"id": 2, "bbox": [300, 200, 50, 30]}]
    m.render(image, cands, out, region=(0, 0, 200, 100), scale=3)
    assert Image.open(out).size == (600, 300) and m.visible(cands, (0, 0, 200, 100)) == [1]
