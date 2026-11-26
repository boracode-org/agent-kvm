#!/usr/bin/env python3
"""Run OCRia-1 (llamaindex, 4B document-OCR VLM, Qwen3.5-4B base) over screenshots: text only, with warm timings.

    python3 -m scripts.ui_eval.ocria1_run --model DIR --images a.jpg b.jpg --out OUT [--repeats 2] [--max-new-tokens 4096]

Follows the model card: `prompt.txt` as the system message, one image and no user text, thinking OFF, greedy decoding, bfloat16. The model
writes Markdown and NO boxes (boxes need the separate `ocria_grounding` package and a layout detector), so this can be scored on
transcription (`ocr_text_score.py`) but cannot drive click-by-mark. Each image gets `<stem>.json` (text, new token count, every run's time)
and `<stem>.txt` (the text with the Markdown fence removed). Licence: OCRia-1 Model and Code License (research and internal R&D free;
commercial use capped by revenue and funding and excludes competing parsing services).
"""
from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path
from typing import Any

from scripts.ui_eval.ocria_nano_run import run

FENCE = re.compile(r"^```[a-zA-Z]*\s*\n|\n```\s*$")


def strip_fence(text: str) -> str:
    return FENCE.sub("", text.strip()).strip()


def build_messages(prompt: str, image: Any) -> list[dict[str, Any]]:
    return [{"role": "system", "content": [{"type": "text", "text": prompt}]}, {"role": "user", "content": [{"type": "image", "image": image}]}]


def write_texts(out: Path) -> int:
    written = 0
    for record_path in sorted(out.glob("*.json")):
        record = json.loads(record_path.read_text())
        if "result" in record:
            record_path.with_suffix(".txt").write_text(record["result"]["text"])
            written += 1
    return written


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--model", required=True, help="local snapshot of llamaindex/OCRia-1 (holds prompt.txt)")
    parser.add_argument("--images", nargs="+", required=True)
    parser.add_argument("--out", required=True)
    parser.add_argument("--repeats", type=int, default=2)
    parser.add_argument("--max-new-tokens", type=int, default=4096)
    args = parser.parse_args(argv)
    try:
        import torch
        from PIL import Image
        from transformers import AutoModelForImageTextToText, AutoProcessor
    except ImportError as exc:
        print(f"ocria1_run: a dependency is missing here ({exc})", file=sys.stderr)
        return 2
    model_dir = Path(args.model)
    prompt = (model_dir / "prompt.txt").read_text()
    model = AutoModelForImageTextToText.from_pretrained(str(model_dir), dtype=torch.bfloat16, device_map="auto").eval()
    processor = AutoProcessor.from_pretrained(str(model_dir))
    print(json.dumps({"model_device": str(model.device), "dtype": str(model.dtype), "cuda": torch.cuda.is_available()}), flush=True)

    def parse(path: str) -> dict[str, Any]:
        with Image.open(path) as opened:
            image = opened.convert("RGB")
        inputs = processor.apply_chat_template(build_messages(prompt, image), add_generation_prompt=True, tokenize=True, return_dict=True,
                                               return_tensors="pt", enable_thinking=False).to(model.device)
        with torch.no_grad():
            ids = model.generate(**inputs, max_new_tokens=args.max_new_tokens, do_sample=False)
        new = ids[0, inputs["input_ids"].shape[1]:]
        return {"text": strip_fence(processor.decode(new, skip_special_tokens=True)), "new_tokens": int(new.shape[0]), "input_tokens": int(inputs["input_ids"].shape[1])}

    try:
        summary = run([Path(p) for p in args.images], Path(args.out), parse, args.repeats)
    except FileNotFoundError as exc:
        print(f"ocria1_run: {exc}", file=sys.stderr)
        return 2
    summary["texts_written"] = write_texts(Path(args.out))
    print(json.dumps(summary))
    return 1 if summary["failed"] else 0


if __name__ == "__main__":
    raise SystemExit(main())
