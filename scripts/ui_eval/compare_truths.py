#!/usr/bin/env python3
"""Score several detector runs against several ground-truth variants (original, strict, broad) in one table.

    python3 -m scripts.ui_eval.compare_truths --truth original=T.json --truth strict=T_strict.json --pred d20=P.json [--pred ...]
        [--thresholds 0.3,0.5,0.6,0.7] [--types AXButton,...] [--in-pool d20,gcft] [--min-frames 50] [--out table.json]

Per run and truth: recall and precision at each confidence threshold, the best recall that still keeps precision at the goal floor
(`best_recall_at_precision`), and which thresholds meet BOTH goal floors (`goal_met_at`). `--in-pool` names the runs whose boxes were
candidates for adjudication: an accepted candidate becomes a label with that run's own box, so those runs match it more easily and are
flattered; runs outside the pool are the fairer reading. Always show the original truth next to any adjudicated one.
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path
from typing import Any

from scripts.ui_eval.score_boxes import filter_types, sweep

DEFAULT_THRESHOLDS = [0.05, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7]


def compare(truths: dict[str, dict[str, Any]], runs: dict[str, dict[str, Any]], thresholds: list[float], types: set[str] | None, min_frames: int,
            min_recall: float = 0.8, min_precision: float = 0.7, in_pool: set[str] | None = None) -> list[dict[str, Any]]:
    rows: list[dict[str, Any]] = []
    for run, predicted in runs.items():
        kept = filter_types(predicted, types) if types else predicted
        for name, truth in truths.items():
            points = [{k: p[k] for k in ("threshold", "recall", "precision", "tp", "fp", "fn", "frames")} for p in sweep(truth, kept, thresholds)]
            ok = [p for p in points if p["precision"] >= min_precision and p["frames"] >= min_frames]
            rows.append({"run": run, "truth": name, "in_pool": run in (in_pool or set()), "points": points,
                         "best_recall_at_precision": max(ok, key=lambda p: p["recall"]) if ok else None,
                         "goal_met_at": [p["threshold"] for p in points if p["recall"] >= min_recall and p["precision"] >= min_precision and p["frames"] >= min_frames]})
    return rows


def _named(items: list[str]) -> dict[str, dict[str, Any]]:
    out: dict[str, dict[str, Any]] = {}
    for item in items:
        name, _, path = item.partition("=")
        if not path:
            raise ValueError(f"expected NAME=PATH, got {item!r}")
        out[name] = json.loads(Path(path).read_text())
    return out


def render(rows: list[dict[str, Any]]) -> str:
    lines = [f"{'run':10} {'truth':9} {'pool':4}  best recall at precision>=0.7        goal met at"]
    for r in rows:
        best = r["best_recall_at_precision"]
        text = f"R {best['recall']:.3f} P {best['precision']:.3f} @conf {best['threshold']}" if best else "never reaches the precision floor"
        lines.append(f"{r['run']:10} {r['truth']:9} {'yes' if r['in_pool'] else 'no':4}  {text:40} {r['goal_met_at'] or '-'}")
    return "\n".join(lines)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--spec", help='JSON {"truths": {name: path}, "runs": {name: path}, "in_pool": [...], "thresholds": [...], "types": [...], "min_frames": N}; paths relative to the spec')
    parser.add_argument("--truth", action="append", metavar="NAME=PATH")
    parser.add_argument("--pred", action="append", metavar="NAME=PATH")
    parser.add_argument("--thresholds", default=",".join(str(t) for t in DEFAULT_THRESHOLDS))
    parser.add_argument("--types", default="")
    parser.add_argument("--in-pool", default="")
    parser.add_argument("--min-frames", type=int, default=50)
    parser.add_argument("--out")
    args = parser.parse_args(argv)
    try:
        if args.spec:
            spec_path = Path(args.spec)
            spec = json.loads(spec_path.read_text())
            load = lambda m: {k: json.loads((spec_path.parent / v).read_text()) for k, v in m.items()}  # noqa: E731
            rows = compare(load(spec["truths"]), load(spec["runs"]), [float(t) for t in spec.get("thresholds", DEFAULT_THRESHOLDS)],
                           set(spec["types"]) if spec.get("types") else None, int(spec.get("min_frames", 50)), in_pool=set(spec.get("in_pool", [])))
        elif args.truth and args.pred:
            rows = compare(_named(args.truth), _named(args.pred), [float(t) for t in args.thresholds.split(",")],
                           set(args.types.split(",")) if args.types else None, args.min_frames, in_pool=set(filter(None, args.in_pool.split(","))))
        else:
            raise ValueError("give --spec, or --truth and --pred")
    except (OSError, ValueError, KeyError) as exc:
        print(f"compare_truths: {exc}", file=sys.stderr)
        return 2
    print(render(rows))
    if args.out:
        Path(args.out).write_text(json.dumps(rows, indent=1))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
