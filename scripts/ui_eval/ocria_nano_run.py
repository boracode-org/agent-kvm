#!/usr/bin/env python3
"""Run OCRia-nano-1 (inside LiteParse) over screenshots and keep the RAW result and the timings for each.

    python3 -m scripts.ui_eval.ocria_nano_run --images a.png b.png --out DIR [--format json|markdown] [--repeats 4]

OCRia-nano-1 is not a standalone model: its ONNX files run inside LiteParse (Apache-2.0), CPU only. `models.pull("ocria-nano")` fetches
about 60-75 MB once. This tool stores whatever LiteParse returns, as JSON, plus every per-run time in milliseconds, so the result shape is
read from evidence and the warm floor comes from repeated runs, never a first run (Fleet Law 7). It scores nothing: see
`ocr_text_score.py` for transcription and the box check for click-by-mark. Licence: OCRia-nano-1 Model License (use-restricted;
research and internal R&D are free, commercial use is capped by revenue and funding and excludes competing parsing services).
"""
from __future__ import annotations

import argparse
import dataclasses
import json
import statistics
import sys
import time
from collections.abc import Callable
from pathlib import Path
from typing import Any


def to_jsonable(value: Any) -> Any:
    if value is None or isinstance(value, (str, int, float, bool)):
        return value
    if isinstance(value, dict):
        return {str(k): to_jsonable(v) for k, v in value.items()}
    if isinstance(value, (list, tuple, set)):
        return [to_jsonable(v) for v in value]
    if dataclasses.is_dataclass(value) and not isinstance(value, type):
        return {f.name: to_jsonable(getattr(value, f.name)) for f in dataclasses.fields(value)}
    for method in ("model_dump", "to_dict", "dict"):
        if callable(getattr(value, method, None)):
            return to_jsonable(getattr(value, method)())
    if hasattr(value, "__dict__"):
        return {k: to_jsonable(v) for k, v in vars(value).items() if not k.startswith("_")}
    return repr(value)


def run(images: list[Path], out: Path, parse: Callable[[str], Any], repeats: int = 4, clock: Callable[[], float] = time.perf_counter) -> dict[str, Any]:
    for image in images:
        if not image.is_file():
            raise FileNotFoundError(f"no image {image}")
    out.mkdir(parents=True, exist_ok=True)
    floors: list[float] = []
    failed = 0
    for image in images:
        times: list[float] = []
        result: Any = None
        record: dict[str, Any] = {"image": image.name}
        try:
            for _ in range(repeats):
                start = clock()
                result = parse(str(image))
                times.append(round((clock() - start) * 1000.0, 1))
            record.update({"result": to_jsonable(result), "ms_each": times, "ms_floor": min(times)})
            floors.append(min(times))
        except Exception as exc:  # noqa: BLE001 - one bad image must not hide the others
            failed += 1
            record["error"] = str(exc)
        (out / f"{image.stem}.json").write_text(json.dumps(record, indent=1))
    return {"images": len(images), "failed": failed, "repeats": repeats, "ms_floor_median": statistics.median(floors) if floors else None}


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--images", nargs="+", required=True)
    parser.add_argument("--out", required=True)
    parser.add_argument("--format", default="json", choices=("json", "markdown"))
    parser.add_argument("--repeats", type=int, default=4)
    args = parser.parse_args(argv)
    try:
        from liteparse import LiteParse, models  # lazy: only on the node that installed it
    except ImportError as exc:
        print(f"ocria_nano_run: liteparse is not installed here ({exc})", file=sys.stderr)
        return 2
    models.pull("ocria-nano")
    lite = LiteParse(ocr_backend="ocria-nano", output_format=args.format)
    try:
        summary = run([Path(p) for p in args.images], Path(args.out), lite.parse, args.repeats)
    except FileNotFoundError as exc:
        print(f"ocria_nano_run: {exc}", file=sys.stderr)
        return 2
    print(json.dumps(summary))
    return 1 if summary["failed"] else 0


if __name__ == "__main__":
    raise SystemExit(main())
