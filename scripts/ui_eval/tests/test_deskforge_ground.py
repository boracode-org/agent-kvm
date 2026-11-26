from __future__ import annotations

import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[3]))
from scripts.ui_eval import deskforge_ground as d  # noqa: E402


def test_the_action_is_parsed_into_screen_fractions_for_every_pointing_action() -> None:
    assert d.parse_action("pyautogui.click(x=0.0412, y=0.0535)") == (0.0412, 0.0535)
    assert d.parse_action("pyautogui.doubleClick(x=0.5, y=0.25)") == (0.5, 0.25)
    assert d.parse_action("pyautogui.rightClick(x=1.0000, y=0.0000)") == (1.0, 0.0)
    assert d.parse_action("computer.tripleClick(x=0.1, y=0.2)") == (0.1, 0.2)
    assert d.parse_action("pyautogui.write(message='hello')") is None, "typing is not a pointing action"
    assert d.parse_action("") is None and d.parse_action("computer.terminate(status='success')") is None
    assert d.parse_action("pyautogui.click(x=1.7, y=0.2)") is None, "a point off the screen is no answer"


def test_a_click_hits_when_it_lands_inside_the_target_box_in_pixels() -> None:
    box = (100.0, 50.0, 200.0, 80.0)  # x1, y1, x2, y2
    assert d.hit((0.1, 0.1), box, width=1000, height=500) is True  # (100, 50): the corner counts
    assert d.hit((0.15, 0.13), box, width=1000, height=500) is True
    assert d.hit((0.25, 0.13), box, width=1000, height=500) is False
    assert d.hit(None, box, width=1000, height=500) is False, "no answer is a miss, never skipped"


def test_the_summary_counts_misses_and_unparsed_answers_and_gives_a_wilson_interval() -> None:
    results = [{"hit": True, "parsed": True, "ms": 100.0}] * 6 + [{"hit": False, "parsed": True, "ms": 120.0}] * 3 + [{"hit": False, "parsed": False, "ms": 90.0}]
    summary = d.summarize(results)
    assert summary["n"] == 10 and summary["hits"] == 6 and summary["accuracy"] == pytest.approx(0.6)
    assert summary["unparsed"] == 1
    assert 0.0 < summary["wilson_low"] < 0.6 < summary["wilson_high"] < 1.0
    assert summary["median_ms"] == pytest.approx(100.0)
    with pytest.raises(ValueError):
        d.summarize([])


def test_the_prompt_is_the_one_the_model_was_trained_with_and_the_image_is_capped() -> None:
    assert "pyautogui.click(x=0.0000, y=0.0000)" in d.SYSTEM_PROMPT and "fractions of the screen" in d.SYSTEM_PROMPT
    text = d.user_text("Open the File menu.")
    assert text.startswith("Task: Open the File menu.") and text.endswith("Next action:")
    assert d.fit_size(4000, 3000, max_pixels=2_097_152)[0] * d.fit_size(4000, 3000, max_pixels=2_097_152)[1] <= 2_097_152
    assert d.fit_size(800, 600, max_pixels=2_097_152) == (800, 600)
    w, h = d.fit_size(3457, 1933, max_pixels=2_097_152)
    assert w % 2 == 0 and h % 2 == 0


def test_sampling_is_seeded_and_never_picks_a_row_twice() -> None:
    first = d.sample_indices(1000, 50, seed=7)
    assert first == d.sample_indices(1000, 50, seed=7) and len(set(first)) == 50
    assert d.sample_indices(10, 50, seed=7) == list(range(10)), "asking for more than exist takes them all"
