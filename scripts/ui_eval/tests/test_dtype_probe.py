from __future__ import annotations

import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[3]))
from scripts.ui_eval import dtype_probe as d  # noqa: E402


def test_tflops_is_two_m_n_k_over_the_seconds() -> None:
    assert d.tflops(1000, 1000, 1000, 0.002) == pytest.approx(1.0)
    with pytest.raises(ValueError):
        d.tflops(1, 1, 1, 0.0)


def test_a_failing_arm_is_recorded_with_its_error_and_never_stops_the_probe() -> None:
    def boom() -> float:
        raise RuntimeError("no kernel for float8_e4m3fn on gfx1151")

    row = d.run_arm("fp8-native", boom)
    assert row["ok"] is False and "no kernel" in row["error"] and row["tflops"] is None
    ok = d.run_arm("fp16", lambda: 0.002, size=1000)
    assert ok["ok"] is True and ok["tflops"] == pytest.approx(1.0) and ok["ms"] == pytest.approx(2.0)


def test_the_summary_names_which_arms_ran_and_which_were_faster_than_fp16() -> None:
    rows = [
        {"arm": "fp32", "ok": True, "tflops": 10.0, "ms": 13.7, "error": None},
        {"arm": "fp16", "ok": True, "tflops": 40.0, "ms": 3.4, "error": None},
        {"arm": "fp8-native", "ok": False, "tflops": None, "ms": None, "error": "unsupported"},
        {"arm": "fp8-weight-only", "ok": True, "tflops": 30.0, "ms": 4.6, "error": None},
    ]
    summary = d.summarize(rows)
    assert summary["worked"] == ["fp32", "fp16", "fp8-weight-only"] and summary["failed"] == ["fp8-native"]
    assert summary["faster_than_fp16"] == [] and summary["fp16_tflops"] == 40.0
    rows[3]["tflops"] = 55.0
    assert d.summarize(rows)["faster_than_fp16"] == ["fp8-weight-only"]
