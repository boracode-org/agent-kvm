from __future__ import annotations

import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from scripts.ui_eval import groundcua as g  # noqa: E402


def write(tmp: Path, platform: str, name: str, elements: list[dict]) -> None:
    (tmp / "data" / platform).mkdir(parents=True, exist_ok=True)
    (tmp / "data" / platform / f"{name}.json").write_text(json.dumps(elements))


def el(bbox, category=None, text="t"):
    out = {"image_path": "P/x.png", "bbox": bbox, "text": text, "id": "i"}
    if category:
        out["category"] = category
    return out


def test_survey_counts_categories_uncategorised_and_boxes_per_frame(tmp_path: Path) -> None:
    write(tmp_path, "P", "a", [el([0, 0, 10, 10], "Button"), el([0, 0, 5, 5]), el([1, 1, 4, 4], "Button")])
    write(tmp_path, "Q", "b", [el([0, 0, 10, 10], "Menu")])
    result = g.survey(tmp_path / "data")
    assert result["frames"] == 2 and result["elements"] == 4
    assert result["categories"] == {"Button": 2, "Menu": 1}
    assert result["uncategorised"] == 1
    assert result["platforms"] == {"P": 1, "Q": 1}


def test_survey_reads_only_a_bounded_sample_of_files(tmp_path: Path) -> None:
    for i in range(10):
        write(tmp_path, "P", f"f{i}", [el([0, 0, 1, 1], "Button")])
    assert g.survey(tmp_path / "data", max_files=3)["frames"] == 3


def test_xyxy_boxes_become_xywh_and_degenerate_ones_are_dropped() -> None:
    assert g.to_xywh([10, 20, 50, 60]) == [10, 20, 40, 40]
    assert g.to_xywh([10, 20, 10, 60]) is None
    assert g.to_xywh([10, 20, 5, 5]) is None


def test_interactive_categories_are_controls_and_everything_else_including_uncategorised_is_other() -> None:
    for category in ("Button", "Menu", "Navigation", "Input Elements"):
        assert g.role(category) == "control", category
    for category in ("Information Display", "Visual Elements", "Sidebar", "Others", None, ""):
        assert g.role(category) == "other", category


def test_convert_keeps_every_element_labelled_so_nothing_real_becomes_background(tmp_path: Path) -> None:
    write(tmp_path, "P", "a", [el([0, 0, 40, 20], "Button"), el([50, 0, 90, 20]), el([0, 40, 3, 41], "Button")])
    (tmp_path / "images" / "P").mkdir(parents=True)
    from PIL import Image

    Image.new("RGB", (200, 100)).save(tmp_path / "images" / "P" / "a.png")
    out = tmp_path / "out"
    summary = g.convert(tmp_path, out, max_frames=10)
    gt = json.loads((out / "ground_truth.json").read_text())["frames"]
    assert summary == {"frames": 1, "boxes": 2, "control": 1, "other": 1, "skipped_degenerate": 1}
    assert gt[0]["id"] == "P__a" and gt[0]["width"] == 200 and gt[0]["height"] == 100
    assert {b["type"] for b in gt[0]["boxes"]} == {"control", "other"}
    assert (out / "images" / "P__a.png").is_symlink() or (out / "images" / "P__a.png").exists()


def test_a_per_platform_cap_spreads_the_sample_over_platforms_not_the_first_alphabetically(tmp_path: Path) -> None:
    from PIL import Image

    for platform in ("A", "B", "C"):
        (tmp_path / "images" / platform).mkdir(parents=True)
        for i in range(5):
            write(tmp_path, platform, f"f{i}", [el([0, 0, 40, 20], "Button")])
            Image.new("RGB", (50, 30)).save(tmp_path / "images" / platform / f"f{i}.png")
    out = tmp_path / "out"
    summary = g.convert(tmp_path, out, max_frames=100, per_platform=2)
    ids = [f["id"] for f in json.loads((out / "ground_truth.json").read_text())["frames"]]
    assert summary["frames"] == 6 and {i.split("__")[0] for i in ids} == {"A", "B", "C"}


def test_frames_without_an_image_or_with_a_bad_file_are_skipped_and_counted(tmp_path: Path) -> None:
    write(tmp_path, "P", "noimg", [el([0, 0, 40, 20], "Button")])
    (tmp_path / "data" / "P" / "bad.json").write_text("{nope")
    out = tmp_path / "o"
    summary = g.convert(tmp_path, out, max_frames=10)
    assert summary["frames"] == 0


def test_a_malformed_annotation_file_is_reported_not_fatal(tmp_path: Path) -> None:
    (tmp_path / "data" / "P").mkdir(parents=True)
    (tmp_path / "data" / "P" / "bad.json").write_text("{not json")
    write(tmp_path, "P", "ok", [el([0, 0, 2, 2], "Button")])
    result = g.survey(tmp_path / "data")
    assert result["frames"] == 1 and result["unreadable"] == 1
