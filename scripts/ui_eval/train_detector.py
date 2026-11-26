#!/usr/bin/env python3
"""Fine-tune a permissive-licence detector (D-FINE small, Apache-2.0) on the four control roles, on native-resolution tiles.

    python3 -m scripts.ui_eval.train_detector --data WORK_DIR --weights DFINE_DIR --out OUT_DIR [--epochs 30] [--smoke]
    python3 -m scripts.ui_eval.train_detector --predict --data WORK_DIR --weights OUT_DIR --out predictions.json

WORK_DIR holds `images/<id>.png` and `ground_truth.json` (from `screen2ax.py ... --limit 0` for the train split). Frames are
split by frame id into train and held-out, never by tile. `--smoke` trains a few steps and exits, to check the stack on the GPU
before a full run. Prediction writes the `score_boxes.py` format. Fable plan step 2 (2026-11-24); the AGPL MacPaw YOLO is the
baseline this must beat and is not used here.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import random
import shutil
import sys
from pathlib import Path
from typing import Any

from scripts.ui_eval import tiles as T


def targets_for_tile(boxes: list[dict[str, Any]], width: int, height: int) -> dict[str, list]:
    labels: list[int] = []
    out: list[list[float]] = []
    for b in boxes:
        if b.get("type") not in T.CLASSES:
            continue
        x, y, w, h = b["bbox"]
        labels.append(T.class_id(b["type"]))
        out.append([(x + w / 2) / width, (y + h / 2) / height, w / width, h / height])
    return {"class_labels": labels, "boxes": out}


def select_tiles(frames: list[dict[str, Any]], size: int, overlap: float, empty_fraction: float, seed: int) -> list[dict[str, Any]]:
    rng = random.Random(seed)
    chosen = []
    for frame in frames:
        for tile in T.tile_grid(frame["width"], frame["height"], size, overlap):
            inside = T.boxes_in_tile([b for b in frame["boxes"] if b.get("type") in T.CLASSES], tile)
            if inside or rng.random() < empty_fraction:
                chosen.append({"frame": frame["id"], "tile": tile, "boxes": inside})
    return chosen


def split_frames(frames: list[dict[str, Any]], held_out: float) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    ordered = sorted(frames, key=lambda f: hashlib.sha256(f["id"].encode()).hexdigest())
    n_held = max(1, round(len(ordered) * held_out))
    return ordered[n_held:], ordered[:n_held]


def decode(boxes: list[list[float]], scores: list[float], labels: list[int], width: int, height: int, min_score: float = 0.05) -> list[dict[str, Any]]:
    out = []
    for (cx, cy, w, h), score, label in zip(boxes, scores, labels):
        if score >= min_score:
            out.append({"bbox": [(cx - w / 2) * width, (cy - h / 2) * height, w * width, h * height], "confidence": float(score), "type": T.CLASSES[label]})
    return out


def _load(data: Path) -> list[dict[str, Any]]:
    return json.loads((data / "ground_truth.json").read_text())["frames"]


def _tile_tensor(image_path: Path, tile: T.Tile):
    import numpy as np
    import torch
    from PIL import Image

    x, y, w, h = tile
    with Image.open(image_path) as im:
        crop = im.convert("RGB").crop((x, y, x + w, y + h))
    return torch.from_numpy(np.asarray(crop, dtype="float32") / 255.0).permute(2, 0, 1)


def resolve_classes(arg: str | None, weights: Path) -> tuple[str, ...]:
    """The class list: the flag, else the one saved beside the model (so predict matches training), else the four AX control roles."""
    if arg:
        names = tuple(n for n in arg.split(",") if n)
    elif (weights / "classes.json").is_file():
        names = tuple(json.loads((weights / "classes.json").read_text()))
    else:
        return T.CLASSES
    if not names or len(set(names)) != len(names):
        raise ValueError(f"class list must be non-empty and unique: {names}")
    return names


def require_tiles(items: list[Any], epoch: int, frames: int) -> None:
    """A training epoch with no tiles trains nothing; fail instead of saving an unchanged model as if it had learned (seen 2026-11-25: a fold with one train frame, held out, gave 0 tiles x 10 epochs)."""
    if not items:
        raise SystemExit(f"train_detector: epoch {epoch} has 0 training tiles from {frames} train frame(s); refusing to save an untrained model")


def save_checkpoint(model: Any, out: Path, epoch: int, log: dict[str, Any]) -> None:
    """Write `out/latest` (weights + progress.json) after an epoch, replacing the previous one atomically: build `latest.tmp`, then swap. A crash or hard reset leaves the last finished epoch."""
    out = Path(out)
    tmp, final = out / "latest.tmp", out / "latest"
    shutil.rmtree(tmp, ignore_errors=True)
    model.save_pretrained(str(tmp))
    (tmp / "progress.json").write_text(json.dumps({"epoch": epoch, "epochs": log["epochs"]}))
    old = out / "latest.old"
    shutil.rmtree(old, ignore_errors=True)
    if final.exists():
        final.rename(old)
    tmp.rename(final)
    shutil.rmtree(old, ignore_errors=True)


def resume_epoch(out: Path) -> int:
    """The epoch to start from: one after the last checkpointed epoch, or 0 when there is none."""
    progress = Path(out) / "latest" / "progress.json"
    return json.loads(progress.read_text())["epoch"] + 1 if progress.exists() else 0


def apply_freeze(model: Any, freeze_backbone: bool) -> dict[str, int]:
    """Turn off gradients for parameters whose name contains `backbone` when asked; return how many parameters are trainable and frozen (printed into the log, so the run proves what it trained)."""
    trainable = frozen = 0
    for name, param in model.named_parameters():
        if freeze_backbone and "backbone" in name:
            param.requires_grad = False
        if param.requires_grad:
            trainable += param.numel()
        else:
            frozen += param.numel()
    return {"trainable": trainable, "frozen": frozen}


def seed_everything(seed: int | None) -> None:
    """Seed python, numpy and torch when a seed is given. None keeps the original unseeded behaviour, which is what the baseline B0 used."""
    if seed is None:
        return
    random.seed(seed)
    try:
        import numpy

        numpy.random.seed(seed)
    except ImportError:
        pass
    try:
        import torch

        torch.manual_seed(seed)
    except ImportError:
        pass


def train(args: argparse.Namespace) -> int:
    import torch
    from transformers import DFineForObjectDetection

    seed_everything(args.seed)
    data, device = Path(args.data), ("cuda" if torch.cuda.is_available() else "cpu")
    frames = _load(data)
    train_frames, held = split_frames(frames, args.held_out)
    model = DFineForObjectDetection.from_pretrained(args.weights, num_labels=len(T.CLASSES), ignore_mismatched_sizes=True).to(device)
    counts = apply_freeze(model, args.freeze_backbone)
    print(json.dumps({"resolved": {"lr": args.lr, "epochs": args.epochs, "seed": args.seed, "freeze_backbone": args.freeze_backbone, **counts}}), flush=True)
    optimizer = torch.optim.AdamW([p for p in model.parameters() if p.requires_grad], lr=args.lr, weight_decay=1e-4)
    log = {"device": device, "train_frames": len(train_frames), "held_frames": len(held), "epochs": [], "parameters": counts}
    for epoch in range(args.epochs):
        items = select_tiles(train_frames, args.tile, args.overlap, args.empty_fraction, seed=epoch)
        require_tiles(items, epoch, len(train_frames))
        random.Random(epoch).shuffle(items)
        model.train()
        total, steps = 0.0, 0
        for start in range(0, len(items), args.batch):
            batch = items[start:start + args.batch]
            pixels = torch.stack([_pad(_tile_tensor(data / "images" / f"{it['frame']}.png", it["tile"]), args.tile) for it in batch]).to(device)
            labels = [{"class_labels": torch.tensor(t["class_labels"], dtype=torch.long, device=device), "boxes": torch.tensor(t["boxes"], dtype=torch.float32, device=device).reshape(-1, 4)}
                      for t in (targets_for_tile(it["boxes"], args.tile, args.tile) for it in batch)]
            loss = model(pixel_values=pixels, labels=labels).loss
            optimizer.zero_grad()
            loss.backward()
            torch.nn.utils.clip_grad_norm_(model.parameters(), 1.0)
            optimizer.step()
            total, steps = total + float(loss), steps + 1
            if args.smoke and steps >= 5:
                break
        log["epochs"].append({"epoch": epoch, "tiles": len(items), "mean_loss": total / max(steps, 1)})
        print(json.dumps(log["epochs"][-1]), flush=True)
        if args.checkpoint_every_epoch and not args.smoke:
            save_checkpoint(model, Path(args.out), epoch, log)
        if args.smoke:
            break
    Path(args.out).mkdir(parents=True, exist_ok=True)
    model.save_pretrained(args.out)
    (Path(args.out) / "classes.json").write_text(json.dumps(list(T.CLASSES)))
    (Path(args.out) / "train_log.json").write_text(json.dumps({**log, "held_out_ids": [f["id"] for f in held], "settings": {k: v for k, v in vars(args).items()}}, indent=1))
    return 0


def _pad(tensor, size: int):
    import torch.nn.functional as F

    return F.pad(tensor, (0, size - tensor.shape[2], 0, size - tensor.shape[1]))


DTYPES = {"fp32": "float32", "fp16": "float16", "bf16": "bfloat16", "mixed": "float32"}  # mixed = fp32 weights under fp16 autocast


def dtype_name(args: argparse.Namespace) -> str:
    """`--dtype` (fp32/fp16/bf16); `--bf16` stays as a shorthand. Naming both with different values is refused."""
    if args.dtype is not None and args.dtype not in DTYPES:
        raise ValueError(f"dtype must be one of {sorted(DTYPES)}")
    if args.bf16 and args.dtype not in (None, "bf16"):
        raise ValueError("--bf16 and --dtype disagree")
    return args.dtype or ("bf16" if args.bf16 else "fp32")


def chunked(items: list[Any], size: int):
    """Consecutive slices of at most `size`, in order."""
    if size < 1:
        raise ValueError("chunk size must be at least 1")
    for start in range(0, len(items), size):
        yield items[start : start + size]


def latency_summary(runs: list[list[float]]) -> dict[str, Any]:
    """Per-frame milliseconds from repeated runs over the same frames. The first run carries the one-time load (cold); the warm floor is
    the lowest per-run median among the later runs (Law 7: never report a first-run number as the speed)."""
    if not runs or not runs[0]:
        raise ValueError("no timings")
    import statistics

    warm = runs[1:] or runs
    flat = sorted(v for run in warm for v in run)
    p95 = flat[min(len(flat) - 1, int(0.95 * len(flat)))]
    return {
        "runs": len(runs),
        "frames": len(runs[0]),
        "cold_median_ms": round(statistics.median(runs[0]), 1),
        "warm_floor_median_ms": round(min(statistics.median(run) for run in warm), 1),
        "p95_ms": round(p95, 1),
    }


def _frame_tensor(image_path: Path):
    """The whole frame decoded ONCE as a float tensor (3, H, W); tiles are then slices of it."""
    import numpy as np
    import torch
    from PIL import Image

    with Image.open(image_path) as im:
        return torch.from_numpy(np.asarray(im.convert("RGB"), dtype="float32") / 255.0).permute(2, 0, 1)


def _detect_frame(model, frame_pixels, width: int, height: int, args: argparse.Namespace, device: str, dtype) -> list[dict[str, Any]]:
    import torch

    tiles = T.tile_grid(width, height, args.tile, args.overlap)
    found: list[dict[str, Any]] = []
    for group in chunked(tiles, args.tile_batch):
        batch = torch.stack([_pad(frame_pixels[:, y : y + h, x : x + w], args.tile) for x, y, w, h in group]).to(device=device, dtype=dtype)
        with torch.inference_mode(), torch.autocast(device_type=device, dtype=torch.float16, enabled=args.dtype == "mixed" and device == "cuda"):
            result = model(pixel_values=batch)
        probs = result.logits.float().sigmoid()
        for index, tile in enumerate(group):
            scores, labels = probs[index].max(-1)
            found += T.boxes_to_frame(decode(result.pred_boxes[index].float().tolist(), scores.tolist(), labels.tolist(), args.tile, args.tile, args.min_score), tile)
    return found


def predict(args: argparse.Namespace) -> int:
    import time

    import torch
    from transformers import DFineForObjectDetection

    data, device = Path(args.data), ("cuda" if torch.cuda.is_available() else "cpu")
    precision = dtype_name(args)
    dtype = getattr(torch, DTYPES[precision])
    model = DFineForObjectDetection.from_pretrained(args.weights).to(device=device, dtype=dtype).eval()
    frames = _load(data)
    runs: list[list[float]] = []
    out_frames: list[dict[str, Any]] = []
    for run in range(max(1, args.repeat)):
        times: list[float] = []
        out_frames = []
        for frame in frames:
            started = time.perf_counter()
            pixels = _frame_tensor(data / "images" / f"{frame['id']}.png")
            found = _detect_frame(model, pixels, frame["width"], frame["height"], args, device, dtype)
            if device == "cuda":
                torch.cuda.synchronize()
            times.append((time.perf_counter() - started) * 1000)
            out_frames.append({"id": frame["id"], "boxes": [{**b, "bbox": [round(v) for v in b["bbox"]]} for b in T.merge(found)], "ms": round(times[-1], 1)})
        runs.append(times)
    settings = {"weights": str(args.weights), "tile": args.tile, "overlap": args.overlap, "tile_batch": args.tile_batch, "dtype": precision, "device": device, "torch": torch.__version__}
    Path(args.out).write_text(json.dumps({"detector": "dfine-tiles", "settings": settings, "latency": latency_summary(runs), "frames": out_frames}))
    return 0


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--data", required=True)
    p.add_argument("--weights", required=True)
    p.add_argument("--out", required=True)
    p.add_argument("--predict", action="store_true")
    p.add_argument("--smoke", action="store_true")
    p.add_argument("--checkpoint-every-epoch", dest="checkpoint_every_epoch", action="store_true", help="train: keep OUT/latest (weights + progress.json), replaced after every epoch; optimizer state is not saved, so a resume restarts AdamW")
    p.add_argument("--epochs", type=int, default=30)
    p.add_argument("--batch", type=int, default=4)
    p.add_argument("--tile", type=int, default=1024)
    p.add_argument("--overlap", type=float, default=0.2)
    p.add_argument("--tile-batch", dest="tile_batch", type=int, default=1, help="predict: tiles per forward pass (1 = the original behaviour)")
    p.add_argument("--bf16", action="store_true", help="predict: shorthand for --dtype bf16")
    p.add_argument("--dtype", choices=sorted(DTYPES), help="predict: model precision (default fp32)")
    p.add_argument("--repeat", type=int, default=1, help="predict: run the frames this many times; the first is cold, the rest give the warm floor")
    p.add_argument("--empty-fraction", dest="empty_fraction", type=float, default=0.15)
    p.add_argument("--held-out", dest="held_out", type=float, default=0.1)
    p.add_argument("--lr", type=float, default=1e-4)
    p.add_argument("--seed", type=int, default=None, help="train: seed python, numpy and torch (default: unseeded, as the baseline was)")
    p.add_argument("--freeze-backbone", dest="freeze_backbone", action="store_true", help="train: no gradients for backbone parameters (decoder and heads only)")
    p.add_argument("--min-score", dest="min_score", type=float, default=0.05)
    p.add_argument("--classes", help="comma-separated class names (default: the four AX control roles; predict reads classes.json beside the model)")
    args = p.parse_args(argv)
    try:
        T.CLASSES = resolve_classes(args.classes, Path(args.weights))
        return predict(args) if args.predict else train(args)
    except (OSError, ValueError, ImportError) as exc:
        print(f"train_detector: {exc}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
