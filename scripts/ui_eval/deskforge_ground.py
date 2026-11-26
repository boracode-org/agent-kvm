#!/usr/bin/env python3
"""Zero-shot grounding accuracy of DeskForge-Qwen3.5-4B on real macOS screens (Screen2AX-Task: instruction + screenshot + target box).

    python3 -m scripts.ui_eval.deskforge_ground --weights DIR --data DIR_WITH_PARQUET --out result.json [--n 200] [--seed 7] [--dtype bf16|fp16]

For each sampled row the model sees the screenshot and the row's instruction (`command`) with the system prompt it was trained with, answers with a `pyautogui` click whose
coordinates are screen fractions, and the click is a HIT when it lands inside the row's target box. An answer that is not a pointing action, or lands off screen, is a miss and is
counted (never skipped). Reported: hit rate with a Wilson 95% interval, unparsed count, per-row latency. This is the number that decides whether tuning DeskForge on macOS is needed.
Model loading follows the model card (transformers, thinking off, greedy decoding, 128 new tokens, screenshot capped at 2,097,152 pixels). Read-only.
"""
from __future__ import annotations

import argparse
import io
import json
import math
import random
import re
import statistics
import sys
import time
from pathlib import Path
from typing import Any

SYSTEM_PROMPT = """You are a computer-use agent operating a desktop graphical interface. At each step you see the user's task, a screenshot of the current screen, and the actions you have already taken. Reply with the next action as pyautogui code and nothing else -- no explanation, no code fence, no commentary.

Coordinates are fractions of the screen, not pixels: x runs from 0.0 at the left edge to 1.0 at the right edge, y from 0.0 at the top to 1.0 at the bottom. Write both with four decimals.

These are the only actions available:
pyautogui.click(x=0.0000, y=0.0000)
pyautogui.doubleClick(x=0.0000, y=0.0000)
pyautogui.rightClick(x=0.0000, y=0.0000)
pyautogui.middleClick(x=0.0000, y=0.0000)
computer.tripleClick(x=0.0000, y=0.0000)
pyautogui.moveTo(x=0.0000, y=0.0000)
pyautogui.dragTo(x=0.0000, y=0.0000, button='left')
pyautogui.scroll(-4)
pyautogui.hscroll(4)
pyautogui.write(message='text to type')
pyautogui.press('enter')
pyautogui.hotkey(['ctrl', 'c'])
computer.wait()
computer.terminate(status='success')

To scroll at a particular place, move there first and then scroll. When the task is finished, or cannot be finished, end with computer.terminate."""  # from the DeskForge-Qwen3.5-4B model card (Apache-2.0)

MAX_PIXELS = 2_097_152
POINTING = re.compile(r"^(?:pyautogui\.(?:click|doubleClick|rightClick|middleClick|moveTo)|computer\.tripleClick)\(x=([\d.]+), y=([\d.]+)")


def user_text(instruction: str) -> str:
    return f"Task: {instruction}\n\nActions already taken:\n(none -- this is the first step)\n\nNext action:"


def fit_size(width: int, height: int, max_pixels: int = MAX_PIXELS) -> tuple[int, int]:
    """The size the model card's `fit` gives: unchanged if small enough, else scaled down to at most max_pixels with even sides."""
    if width * height <= max_pixels:
        return width, height
    scale = (max_pixels / (width * height)) ** 0.5
    return max(2, int(width * scale) // 2 * 2), max(2, int(height * scale) // 2 * 2)


def parse_action(text: str) -> tuple[float, float] | None:
    match = POINTING.match(text.strip())
    if not match:
        return None
    x, y = float(match.group(1)), float(match.group(2))
    return (x, y) if 0.0 <= x <= 1.0 and 0.0 <= y <= 1.0 else None


def hit(point: tuple[float, float] | None, box: tuple[float, float, float, float], width: int, height: int) -> bool:
    if point is None:
        return False
    x, y = point[0] * width, point[1] * height
    x1, y1, x2, y2 = box
    return x1 <= x <= x2 and y1 <= y <= y2


def wilson(hits: int, n: int, z: float = 1.96) -> tuple[float, float]:
    p = hits / n
    denom = 1 + z * z / n
    centre = (p + z * z / (2 * n)) / denom
    margin = z * math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / denom
    return centre - margin, centre + margin


def summarize(results: list[dict[str, Any]]) -> dict[str, Any]:
    if not results:
        raise ValueError("no results")
    n, hits = len(results), sum(1 for r in results if r["hit"])
    low, high = wilson(hits, n)
    return {"n": n, "hits": hits, "accuracy": hits / n, "wilson_low": low, "wilson_high": high, "unparsed": sum(1 for r in results if not r["parsed"]), "median_ms": statistics.median(r["ms"] for r in results)}


def sample_indices(total: int, n: int, seed: int) -> list[int]:
    if n >= total:
        return list(range(total))
    return sorted(random.Random(seed).sample(range(total), n))


def _rows(data: Path) -> list[dict[str, Any]]:
    import pyarrow.parquet as pq

    rows: list[dict[str, Any]] = []
    for path in sorted(data.rglob("*.parquet")):
        rows += pq.read_table(path).to_pylist()
    return rows


def run(args: argparse.Namespace) -> int:
    import torch
    from PIL import Image
    from transformers import AutoModelForImageTextToText, AutoProcessor

    dtype = {"bf16": torch.bfloat16, "fp16": torch.float16}[args.dtype]
    # No device_map: it would need `accelerate`, which the shared venv does not carry and we do not install into it.
    model = AutoModelForImageTextToText.from_pretrained(args.weights, dtype=dtype).to("cuda" if torch.cuda.is_available() else "cpu").eval()
    processor = AutoProcessor.from_pretrained(args.weights)
    rows = _rows(Path(args.data))
    results: list[dict[str, Any]] = []
    for index in sample_indices(len(rows), args.n, args.seed):
        row = rows[index]
        image = Image.open(io.BytesIO(row["image"]["bytes"])).convert("RGB")
        width, height = image.size
        shown = image.resize(fit_size(width, height), Image.LANCZOS) if fit_size(width, height) != (width, height) else image
        chat = [{"role": "system", "content": SYSTEM_PROMPT}, {"role": "user", "content": [{"type": "image"}, {"type": "text", "text": user_text(row["command"])}]}]
        prompt = processor.apply_chat_template(chat, tokenize=False, add_generation_prompt=True, enable_thinking=False)
        started = time.perf_counter()
        inputs = processor(text=[prompt], images=[shown], return_tensors="pt").to(model.device)
        output = model.generate(**inputs, max_new_tokens=128, do_sample=False)
        action = processor.decode(output[0, inputs["input_ids"].shape[1]:], skip_special_tokens=True).strip()
        ms = (time.perf_counter() - started) * 1000
        point = parse_action(action)
        box = (float(row["x1"]), float(row["y1"]), float(row["x2"]), float(row["y2"]))
        results.append({"row": index, "command": row["command"], "action": action[:120], "parsed": point is not None, "hit": hit(point, box, row["image_width"], row["image_height"]), "ms": round(ms, 1)})
    out = {"weights": str(args.weights), "dtype": args.dtype, "torch": torch.__version__, "seed": args.seed, "summary": summarize(results), "results": results}
    Path(args.out).write_text(json.dumps(out, indent=1))
    print(json.dumps(out["summary"], indent=1))
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--weights", required=True)
    parser.add_argument("--data", required=True)
    parser.add_argument("--out", required=True)
    parser.add_argument("--n", type=int, default=200)
    parser.add_argument("--seed", type=int, default=7)
    parser.add_argument("--dtype", choices=("bf16", "fp16"), default="bf16")
    return run(parser.parse_args(argv))


if __name__ == "__main__":
    sys.exit(main())
