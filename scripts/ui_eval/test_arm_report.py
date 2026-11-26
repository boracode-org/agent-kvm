from __future__ import annotations

import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from scripts.ui_eval import arm_report as r  # noqa: E402


def frame(fid: str, boxes: list[list[float]], conf: float | None = None, height: int = 1000) -> dict:
    return {"id": fid, "width": 2000, "height": height, "boxes": [{"bbox": b, "type": "AXButton", **({"confidence": conf} if conf is not None else {})} for b in boxes]}


def write(path: Path, frames: list[dict]) -> Path:
    path.write_text(json.dumps({"frames": frames}))
    return path


def test_the_report_merges_folds_applies_the_band_and_compares_with_the_baseline(tmp_path: Path) -> None:
    inside, menu_bar = [100, 500, 40, 40], [100, 10, 40, 20]
    truth = write(tmp_path / "truth.json", [frame("a", [inside, menu_bar]), frame("b", [inside, menu_bar]), frame("c", [inside, menu_bar])])
    base_folds = [write(tmp_path / f"base{i}.json", [frame(f, [inside], 0.9)]) for i, f in enumerate("abc")]
    arm_folds = [write(tmp_path / f"arm{i}.json", [frame(f, [inside, [300, 500, 40, 40]], 0.9)]) for i, f in enumerate("abc")]
    out = r.report(truth, base_folds, arm_folds, tmp_path / "out", name="X", resamples=50)
    assert (tmp_path / "out" / "band_X_cv.json").exists()
    merged = json.loads((tmp_path / "out" / "band_X_cv.json").read_text())
    assert sorted(f["id"] for f in merged["frames"]) == ["a", "b", "c"]
    assert out["baseline_primary"] == out["arm_primary"] or "delta" in out
    assert out["verdict"] in {"beats baseline", "no gain", "worse than baseline"}


def test_a_leaking_arm_can_never_be_reported_as_beating_the_baseline(tmp_path: Path) -> None:
    inside = [100, 500, 40, 40]
    truth = write(tmp_path / "truth.json", [frame(f, [inside]) for f in "abc"])
    base = [write(tmp_path / f"b{i}.json", [frame(f, [], 0.9)]) for i, f in enumerate("abc")]
    arm = [write(tmp_path / f"a{i}.json", [frame(f, [inside], 0.9)]) for i, f in enumerate("abc")]
    honest = r.report(truth, base, arm, tmp_path / "o1", name="X", resamples=50)
    leaky = r.report(truth, base, arm, tmp_path / "o2", name="X", resamples=50, leaks=True)
    assert honest["verdict"] == "beats baseline"
    assert leaky["verdict"] == "upper bound only (leaks), not a win" and leaky["delta"] == honest["delta"]


def test_a_frame_missing_from_the_folds_is_an_error_not_a_quiet_zero(tmp_path: Path) -> None:
    truth = write(tmp_path / "truth.json", [frame("a", [[100, 500, 40, 40]]), frame("b", [[100, 500, 40, 40]])])
    one = write(tmp_path / "f0.json", [frame("a", [[100, 500, 40, 40]], 0.9)])
    try:
        r.report(truth, [one], [one], tmp_path / "out", name="X", resamples=10)
    except ValueError as error:
        assert "b" in str(error)
    else:
        raise AssertionError("a frame no fold predicted must stop the report")
