from __future__ import annotations

import json
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from scripts.ui_eval import compare_truths as c  # noqa: E402


def doc(boxes: list[dict]) -> dict:
    return {"frames": [{"id": "f1", "boxes": boxes}]}


TRUTH_A = doc([{"bbox": [0, 0, 10, 10], "type": "AXButton"}])
TRUTH_B = doc([{"bbox": [0, 0, 10, 10], "type": "AXButton"}, {"bbox": [50, 50, 10, 10], "type": "AXLink", "source": "adjudicated"}])
PRED = doc([{"bbox": [0, 0, 10, 10], "confidence": 0.9, "type": "AXButton"}, {"bbox": [50, 50, 10, 10], "confidence": 0.8, "type": "AXLink"},
            {"bbox": [90, 90, 10, 10], "confidence": 0.3, "type": "AXButton"}])


def test_the_same_predictions_score_differently_against_each_truth_variant() -> None:
    rows = c.compare({"original": TRUTH_A, "strict": TRUTH_B}, {"run": PRED}, thresholds=[0.5], types=None, min_frames=1)
    by = {(r["run"], r["truth"]): r for r in rows}
    assert by[("run", "original")]["points"][0]["precision"] == pytest.approx(0.5)   # the second box is a false positive against A
    assert by[("run", "strict")]["points"][0]["precision"] == pytest.approx(1.0)     # ... and a true positive against B
    assert by[("run", "strict")]["points"][0]["recall"] == pytest.approx(1.0)


def test_the_best_recall_at_the_precision_floor_is_reported_and_none_when_the_floor_is_never_met() -> None:
    rows = c.compare({"strict": TRUTH_B}, {"run": PRED}, thresholds=[0.1, 0.5, 0.85], types=None, min_frames=1)
    assert rows[0]["best_recall_at_precision"]["threshold"] == 0.5
    rows = c.compare({"original": TRUTH_A}, {"run": doc([{"bbox": [90, 90, 10, 10], "confidence": 0.9, "type": "AXButton"}])}, thresholds=[0.5], types=None, min_frames=1)
    assert rows[0]["best_recall_at_precision"] is None


def test_types_drop_other_predicted_classes_without_counting_them_as_false_positives() -> None:
    pred = doc([{"bbox": [0, 0, 10, 10], "confidence": 0.9, "type": "AXButton"}, {"bbox": [90, 90, 10, 10], "confidence": 0.9, "type": "AXImage"}])
    rows = c.compare({"original": TRUTH_A}, {"run": pred}, thresholds=[0.5], types={"AXButton"}, min_frames=1)
    assert rows[0]["points"][0]["precision"] == pytest.approx(1.0)


def test_the_goal_verdict_says_met_only_when_recall_and_precision_both_reach_the_floors() -> None:
    rows = c.compare({"strict": TRUTH_B}, {"run": PRED}, thresholds=[0.5], types=None, min_frames=1)
    assert rows[0]["goal_met_at"] == [0.5]
    rows = c.compare({"original": TRUTH_A}, {"run": PRED}, thresholds=[0.5], types=None, min_frames=1)
    assert rows[0]["goal_met_at"] == []


def test_runs_that_proposed_adjudicated_candidates_are_flagged_as_in_the_pool() -> None:
    rows = c.compare({"strict": TRUTH_B}, {"run": PRED, "other": PRED}, thresholds=[0.5], types=None, min_frames=1, in_pool={"run"})
    assert {r["run"]: r["in_pool"] for r in rows} == {"run": True, "other": False}


def test_a_spec_file_names_the_truths_runs_and_pool_with_paths_relative_to_itself(tmp_path: Path, capsys) -> None:
    (tmp_path / "sub").mkdir()
    for name, payload in (("a.json", TRUTH_A), ("b.json", TRUTH_B), ("p.json", PRED)):
        (tmp_path / "sub" / name).write_text(json.dumps(payload))
    spec = {"truths": {"original": "sub/a.json", "strict": "sub/b.json"}, "runs": {"run": "sub/p.json"}, "in_pool": ["run"], "thresholds": [0.5], "min_frames": 1}
    (tmp_path / "spec.json").write_text(json.dumps(spec))
    assert c.main(["--spec", str(tmp_path / "spec.json"), "--out", str(tmp_path / "o.json")]) == 0
    rows = json.loads((tmp_path / "o.json").read_text())
    assert {(r["run"], r["truth"], r["in_pool"]) for r in rows} == {("run", "original", True), ("run", "strict", True)}
    assert "strict" in capsys.readouterr().out


def test_the_cli_prints_a_table_and_writes_json(tmp_path: Path, capsys) -> None:
    for name, payload in (("a.json", TRUTH_A), ("b.json", TRUTH_B), ("p.json", PRED)):
        (tmp_path / name).write_text(json.dumps(payload))
    out = tmp_path / "o.json"
    code = c.main(["--truth", f"original={tmp_path / 'a.json'}", "--truth", f"strict={tmp_path / 'b.json'}", "--pred", f"run={tmp_path / 'p.json'}",
                   "--thresholds", "0.5", "--min-frames", "1", "--out", str(out)])
    assert code == 0 and len(json.loads(out.read_text())) == 2
    assert "original" in capsys.readouterr().out
