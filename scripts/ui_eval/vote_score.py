#!/usr/bin/env python3
"""Parameter-free scoring of pooled detector proposals from the runs' votes (nothing is learned, so nothing can memorise a layout).

    python3 -m scripts.ui_eval.vote_score TRUTH.json POOL.json --mode max|mean|agree [--folds 5] [--precision 0.7]

POOL.json is `rescore --pool-out` output: every box carries `votes`, one confidence per detector run (0.0 where that run found nothing there). Modes:
  max    the highest vote (what the plain pooling used);
  mean   the average over ALL runs (a box four runs found beats a box one run found with the same top score).
Prints the best recall at the precision floor with the cut chosen on the same frames (optimistic) and with the cut chosen on the other folds (held out).
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path
from typing import Any

from scripts.ui_eval import rescore as R

MODES = ("max", "mean")  # (share of runs that found it) x (mean of the finders' votes) is algebraically the plain mean, so it is not a third mode


def score(votes: list[float], mode: str) -> float:
    if mode not in MODES:
        raise ValueError(f"unknown mode {mode!r}; use one of {MODES}")
    if mode == "max":
        return max(votes, default=0.0)
    return sum(votes) / len(votes) if votes else 0.0


def apply(pool: dict[str, Any], mode: str) -> dict[str, Any]:
    frames = [{**f, "boxes": [{**b, "detector_confidence": b.get("confidence", 0.0), "confidence": round(score(b["votes"], mode), 4)} for b in f.get("boxes", [])]} for f in pool["frames"]]
    return {**pool, "frames": frames}


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("truth")
    parser.add_argument("pool")
    parser.add_argument("--mode", choices=MODES, default="mean")
    parser.add_argument("--folds", type=int, default=5)
    parser.add_argument("--precision", type=float, default=0.7)
    args = parser.parse_args(argv)
    truth, pool = json.loads(Path(args.truth).read_text()), json.loads(Path(args.pool).read_text())
    scored = apply(pool, args.mode)
    print(json.dumps({"mode": args.mode, "precision_floor": args.precision, "same_frames_cut": R.best_recall_at_precision(truth, scored, args.precision),
                      "held_out_cut": R.held_out_operating_point(truth, scored, args.folds, args.precision)}, indent=1))
    return 0


if __name__ == "__main__":
    sys.exit(main())
