from __future__ import annotations

import json
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from scripts.ui_eval import ocr_text_score as s  # noqa: E402


def test_targets_drop_the_click_point_and_blank_lines() -> None:
    assert s.parse_targets("row 000 svc-a alloc b healthy port 2500@180,36\n\nrow 001 svc-c alloc d ready port 1@186,53\n") == [
        "row 000 svc-a alloc b healthy port 2500", "row 001 svc-c alloc d ready port 1"]


def test_text_is_compared_ignoring_case_spacing_and_markdown_decoration() -> None:
    assert s.normalize("  **Tue**   Nov\t24 ") == "tue nov 24"
    assert s.normalize("| row 000 | svc-a |") == "row 000 svc-a"


def test_exact_means_the_same_characters_ignoring_whitespace_and_the_spaced_count_is_reported_separately() -> None:
    expected = ["row 000 svc-a alloc b healthy port 2500", "row 001 svc-c alloc d ready port 1"]
    output = "row000svc-aallocbhealthyport2500\nrow 001 svc-c alloc d ready port 1"
    result = s.line_recall(expected, output, min_ratio=0.92)
    assert result["exact"] == 2, "a run-together line has the right characters"
    assert result["exact_spaced"] == 1, "only the second keeps the spacing"


def test_a_homoglyph_or_an_inserted_digit_is_not_an_exact_read() -> None:
    result = s.line_recall(["svc-a6cece alloc 612e"], "svc-aбcece alloc 612e", min_ratio=0.92)
    assert result["exact"] == 0 and result["found"] == 1


def test_exact_reads_are_counted_apart_from_near_misses_because_a_wrong_digit_looks_like_a_small_misread() -> None:
    output = "row 000 svc-f4bea9 alloc dcf4bb99 healthy port 2500\nrow 001 svc-15ba2b alloc 5c6e4337 running port 6O48\nrow 002 svc-4067c3 alloc 9b1f282e complete port 1586"
    expected = ["row 000 svc-f4bea9 alloc dcf4bb99 healthy port 2500", "row 001 svc-15ba2b alloc 5c6e4337 running port 6048",
                "row 002 svc-4067c3 alloc 9b1f282e complete port 1585"]
    loose = s.line_recall(expected, output, min_ratio=0.97)
    assert loose["found"] == 3 and loose["exact"] == 1 and loose["exact_recall"] == pytest.approx(1 / 3)
    strict = s.line_recall(expected, output, min_ratio=1.0)
    assert strict["found"] == 1 and strict["missing"] == expected[1:]


def test_an_expected_line_found_exactly_or_within_a_small_misread_counts_but_a_wrong_number_does_not() -> None:
    output = "row 000 svc-f4bea9 alloc dcf4bb99 healthy port 2500\nrow 001 svc-15ba2b alloc 5c6e4337 running port 6O48\nrow 002 svc-4067c3 alloc 9b1f282e complete port 1586"
    expected = ["row 000 svc-f4bea9 alloc dcf4bb99 healthy port 2500", "row 001 svc-15ba2b alloc 5c6e4337 running port 6048",
                "row 002 svc-4067c3 alloc 9b1f282e complete port 1585"]
    result = s.line_recall(expected, output, min_ratio=0.99)
    assert result["found"] == 1 and result["expected"] == 3, "at a 0.99 floor only the exact read counts"
    assert s.line_recall(expected, output, min_ratio=0.9)["found"] == 3


def test_recall_is_zero_for_empty_output_and_not_inflated_by_repeats() -> None:
    assert s.line_recall(["a b c"], "", 0.9)["found"] == 0
    assert s.line_recall(["alpha beta", "alpha beta"], "alpha beta", 0.9)["found"] == 1, "one output line cannot satisfy two expected lines"


def test_extra_lines_in_the_output_are_counted_as_extras_not_errors() -> None:
    result = s.line_recall(["alpha beta"], "alpha beta\nsomething unrelated\nmore", 0.9)
    assert result["found"] == 1 and result["extra_lines"] == 2


def test_the_cli_reads_targets_and_output_and_prints_json(tmp_path: Path, capsys) -> None:
    (tmp_path / "t.txt").write_text("hello world@1,2\n")
    (tmp_path / "o.md").write_text("```markdown\nhello world\n```")
    assert s.main(["--targets", str(tmp_path / "t.txt"), "--output", str(tmp_path / "o.md")]) == 0
    assert json.loads(capsys.readouterr().out)["found"] == 1


def test_literal_expected_strings_can_be_given_directly(tmp_path: Path, capsys) -> None:
    (tmp_path / "o.md").write_text("Tue Nov 24\n2:37\nRonald Adonyo")
    assert s.main(["--expect", "Tue Nov 24", "--expect", "2:37", "--expect", "Your password is required", "--output", str(tmp_path / "o.md")]) == 0
    result = json.loads(capsys.readouterr().out)
    assert result["found"] == 2 and result["missing"] == ["Your password is required"]
