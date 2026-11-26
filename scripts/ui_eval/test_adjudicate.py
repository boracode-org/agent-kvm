from __future__ import annotations

import copy
import json
import sys
from pathlib import Path

import pytest
from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from scripts.ui_eval import adjudicate as a  # noqa: E402


def truth() -> dict:
    return {"frames": [{"id": "f1", "boxes": [{"bbox": [10, 10, 40, 20], "type": "AXButton"}]},
                       {"id": "f2", "boxes": []}]}


def system(boxes_f1: list[dict], boxes_f2: list[dict] | None = None) -> dict:
    return {"frames": [{"id": "f1", "boxes": boxes_f1}, {"id": "f2", "boxes": boxes_f2 or []}]}


def box(x: float, y: float, w: float, h: float, conf: float, kind: str = "AXButton") -> dict:
    return {"bbox": [x, y, w, h], "confidence": conf, "type": kind}


def test_pool_keeps_confident_boxes_that_match_no_label_and_drops_matched_and_low_confidence_ones() -> None:
    cands = a.pool(truth(), {"d": system([box(10, 10, 40, 20, 0.9), box(200, 100, 60, 30, 0.8), box(300, 200, 50, 20, 0.2)])}, min_conf=0.5)
    assert [c["bbox"] for c in cands] == [[200, 100, 60, 30]]


def test_the_same_find_from_two_systems_is_one_candidate_that_remembers_the_stronger_source() -> None:
    cands = a.pool(truth(), {"d": system([box(200, 100, 60, 30, 0.6)]), "g": system([box(202, 101, 60, 30, 0.9)])}, min_conf=0.5)
    assert len(cands) == 1 and cands[0]["system"] == "g" and cands[0]["confidence"] == 0.9


def test_candidate_ids_are_stable_and_ordered_by_frame_then_position() -> None:
    cands = a.pool(truth(), {"d": system([box(200, 100, 20, 20, 0.8), box(100, 50, 20, 20, 0.8)], [box(5, 5, 20, 20, 0.8)])}, min_conf=0.5)
    assert [(c["id"], c["frame"]) for c in cands] == [("c0001", "f1"), ("c0002", "f1"), ("c0003", "f2")]
    assert cands[0]["bbox"][1] < cands[1]["bbox"][1]


def test_what_the_reviewer_sees_has_no_confidence_system_or_predicted_type() -> None:
    cands = a.pool(truth(), {"d": system([box(200, 100, 60, 30, 0.8)])}, min_conf=0.5)
    assert a.public(cands) == [{"id": "c0001", "frame": "f1", "bbox": [200, 100, 60, 30]}]


def test_sheets_are_written_in_batches_with_a_manifest_of_which_ids_are_on_which_sheet(tmp_path: Path) -> None:
    images = tmp_path / "images"
    images.mkdir()
    for f in ("f1", "f2"):
        Image.new("RGB", (400, 300), "white").save(images / f"{f}.png")
    cands = a.pool(truth(), {"d": system([box(200, 100, 60, 30, 0.8), box(100, 200, 30, 30, 0.8), box(300, 50, 30, 30, 0.8)], [box(5, 5, 20, 20, 0.8)])}, min_conf=0.5)
    manifest = a.write_sheets(cands, images, tmp_path / "out", per_sheet=3, cell=120, columns=3)
    assert [m["ids"] for m in manifest] == [["c0001", "c0002", "c0003"], ["c0004"]]
    assert all((tmp_path / "out" / m["sheet"]).is_file() for m in manifest)


def test_verdicts_add_labelled_boxes_strict_only_the_four_roles_broad_also_other_interactive() -> None:
    cands = a.pool(truth(), {"d": system([box(200, 100, 60, 30, 0.8), box(100, 50, 20, 20, 0.8), box(300, 200, 30, 30, 0.8), box(5, 250, 20, 20, 0.8)])}, min_conf=0.5)
    ids = {c["bbox"][0]: c["id"] for c in cands}
    verdicts = {ids[200]: "AXLink", ids[100]: "OTHER_INTERACTIVE", ids[300]: "NOT_CONTROL", ids[5]: "BAD_BOX"}
    strict, report = a.apply_verdicts(truth(), cands, verdicts, "strict")
    broad, _ = a.apply_verdicts(truth(), cands, verdicts, "broad")
    f1 = lambda t: next(f for f in t["frames"] if f["id"] == "f1")["boxes"]  # noqa: E731
    assert len(f1(strict)) == 2 and len(f1(broad)) == 3
    added = [b for b in f1(strict) if b.get("source")]
    assert added[0]["type"] == "AXLink" and added[0]["source"] == "adjudicated"
    assert report["added"] == 1 and report["rejected"] == 2 and report["unreviewed"] == 0


def test_the_original_truth_is_never_modified() -> None:
    original, cands = truth(), a.pool(truth(), {"d": system([box(200, 100, 60, 30, 0.8)])}, min_conf=0.5)
    before = copy.deepcopy(original)
    a.apply_verdicts(original, cands, {"c0001": "AXButton"}, "strict")
    assert original == before


def test_unknown_ids_and_verdict_words_are_refused_and_unreviewed_candidates_are_counted() -> None:
    cands = a.pool(truth(), {"d": system([box(200, 100, 60, 30, 0.8), box(100, 200, 30, 30, 0.8)])}, min_conf=0.5)
    with pytest.raises(ValueError):
        a.apply_verdicts(truth(), cands, {"c9999": "AXButton"}, "strict")
    with pytest.raises(ValueError):
        a.apply_verdicts(truth(), cands, {"c0001": "maybe"}, "strict")
    _, report = a.apply_verdicts(truth(), cands, {"c0001": "AXButton"}, "strict")
    assert report["unreviewed"] == 1


def test_agreement_between_two_reviewers_over_the_ids_both_judged() -> None:
    first = {"c1": "AXButton", "c2": "NOT_CONTROL", "c3": "AXLink", "c4": "AXButton"}
    second = {"c1": "AXButton", "c2": "NOT_CONTROL", "c3": "OTHER_INTERACTIVE", "c5": "AXButton"}
    result = a.agreement(first, second)
    assert result["both_judged"] == 3 and result["same_verdict"] == pytest.approx(2 / 3) and result["same_is_control"] == pytest.approx(1.0)


def test_the_agree_command_merges_files_per_side_and_reports_where_the_reviewers_differ(tmp_path: Path, capsys) -> None:
    (tmp_path / "a1.json").write_text(json.dumps({"c1": "AXButton", "c2": "NOT_CONTROL"}))
    (tmp_path / "a2.json").write_text(json.dumps({"c3": "AXLink"}))
    (tmp_path / "b.json").write_text(json.dumps({"c1": "AXButton", "c2": "BAD_BOX", "c3": "OTHER_INTERACTIVE"}))
    assert a.main(["agree", "--a", str(tmp_path / "a1.json"), str(tmp_path / "a2.json"), "--b", str(tmp_path / "b.json")]) == 0
    result = json.loads(capsys.readouterr().out)
    assert result["both_judged"] == 3 and result["same_verdict"] == pytest.approx(1 / 3) and result["same_is_control"] == pytest.approx(1.0)
    assert result["differences"] == {"NOT_CONTROL vs BAD_BOX": 1, "AXLink vs OTHER_INTERACTIVE": 1}


def test_the_cli_pools_writes_sheets_and_a_private_candidate_file_then_applies_verdicts(tmp_path: Path) -> None:
    images = tmp_path / "images"
    images.mkdir()
    Image.new("RGB", (400, 300), "white").save(images / "f1.png")
    Image.new("RGB", (400, 300), "white").save(images / "f2.png")
    (tmp_path / "t.json").write_text(json.dumps(truth()))
    (tmp_path / "p.json").write_text(json.dumps(system([box(200, 100, 60, 30, 0.8)])))
    out = tmp_path / "out"
    assert a.main(["pool", "--truth", str(tmp_path / "t.json"), "--images", str(images), "--out", str(out), "--system", f"d={tmp_path / 'p.json'}", "--min-conf", "0.5"]) == 0
    assert (out / "candidates.json").is_file() and (out / "sheets.json").is_file()
    public = json.loads((out / "reviewer_manifest.json").read_text())
    assert "confidence" not in json.dumps(public) and "system" not in json.dumps(public)
    (tmp_path / "v.json").write_text(json.dumps({"c0001": "AXButton"}))
    assert a.main(["apply", "--truth", str(tmp_path / "t.json"), "--candidates", str(out / "candidates.json"), "--verdicts", str(tmp_path / "v.json"), "--out", str(out)]) == 0
    assert json.loads((out / "ground_truth_strict.json").read_text())["frames"][0]["boxes"][-1]["source"] == "adjudicated"
    assert (out / "ground_truth_broad.json").is_file()
