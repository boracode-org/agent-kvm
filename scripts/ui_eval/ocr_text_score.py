#!/usr/bin/env python3
"""Score an OCR transcription against the exact text a screenshot is known to contain.

    python3 -m scripts.ui_eval.ocr_text_score --targets targets.txt --output page.md [--min-ratio 0.92]
    python3 -m scripts.ui_eval.ocr_text_score --expect "Tue Nov 24" --expect "2:37" --output lock.md

`targets.txt` is the format `ocr_ground_truth_frame.py` writes: one expected line per row, the click point after `@`. An expected line is
FOUND when some output line is close enough (difflib ratio at least `--min-ratio`, so a one-character misread passes but a wrong digit run
does not); each output line can satisfy only one expected line. This measures transcription only, not box positions: a model that writes
text without boxes can be scored here but cannot be used for click-by-mark until something supplies the boxes.
"""
from __future__ import annotations

import argparse
import difflib
import json
import re
import sys
from pathlib import Path

FENCE = re.compile(r"^```[a-zA-Z]*\s*\n?|\n?```\s*$")


def parse_targets(text: str) -> list[str]:
    return [line.split("@", 1)[0].strip() for line in text.splitlines() if line.strip()]


def normalize(line: str) -> str:
    cleaned = line.replace("|", " ").replace("**", " ").replace("`", " ").replace("#", " ")
    return re.sub(r"\s+", " ", cleaned).strip().lower()


def output_lines(output: str) -> list[str]:
    body = FENCE.sub("", output.strip())
    return [n for n in (normalize(line) for line in body.splitlines()) if n]


def line_recall(expected: list[str], output: str, min_ratio: float = 0.92) -> dict[str, object]:
    pool = output_lines(output)
    used: set[int] = set()
    found, exact, spaced, missing = 0, 0, 0, []
    exact_hits: set[int] = set()  # expected lines with the same characters (case, markdown and WHITESPACE ignored: some engines run words together)
    for position, want in enumerate(expected):
        target = normalize(want)
        compact = target.replace(" ", "")
        for index, got in enumerate(pool):
            if index not in used and got.replace(" ", "") == compact:
                used.add(index)
                exact_hits.add(position)
                exact += 1
                spaced += got == target
                found += 1
                break
    for position, want in enumerate(expected):
        if position in exact_hits:
            continue
        target = normalize(want)
        best, best_ratio = None, 0.0
        for index, got in enumerate(pool):
            if index in used:
                continue
            ratio = 1.0 if target in got and len(target) >= 3 and len(got) <= len(target) * 2 else difflib.SequenceMatcher(None, target, got).ratio()
            if ratio > best_ratio:
                best, best_ratio = index, ratio
        if best is not None and best_ratio >= min_ratio:
            used.add(best)
            found += 1
        else:
            missing.append(want)
    return {"expected": len(expected), "found": found, "exact": exact, "exact_spaced": spaced, "recall": found / len(expected) if expected else 0.0,
            "exact_recall": exact / len(expected) if expected else 0.0, "missing": missing, "extra_lines": len(pool) - len(used)}


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--targets")
    parser.add_argument("--expect", action="append", default=[])
    parser.add_argument("--output", required=True)
    parser.add_argument("--min-ratio", type=float, default=0.92)
    args = parser.parse_args(argv)
    try:
        expected = parse_targets(Path(args.targets).read_text()) if args.targets else []
        expected += args.expect
        if not expected:
            raise ValueError("give --targets or --expect")
        result = line_recall(expected, Path(args.output).read_text(), args.min_ratio)
    except (OSError, ValueError) as exc:
        print(f"ocr_text_score: {exc}", file=sys.stderr)
        return 2
    print(json.dumps(result))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
