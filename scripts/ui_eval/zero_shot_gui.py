#!/usr/bin/env python3
"""Run an existing GUI-element detector, untrained on our frames, and write predictions the study's scorer reads (T-2618).

    python3 -m scripts.ui_eval.zero_shot_gui --backend rfdetr --weights model.pth --data FOLD/test --out preds.json [--resolution 1600]
    python3 -m scripts.ui_eval.zero_shot_gui --backend ultralytics --weights model.pt --data FOLD/test --out preds.json [--imgsz 1280]

DATA holds `images/<id>.png` and `ground_truth.json` (the same layout train_detector --predict reads). Boxes come out with a low confidence
floor (0.01) so arm_report can sweep thresholds; the type is "control" because these models predict no roles, and the scorer matches
boxes regardless of type. A pickled checkpoint (.pth/.pt) must match its pinned sha256 and then either load with torch.load(weights_only=True) or,
for a full-model pickle, import only allow-listed modules (read from its opcodes without running it), so no code inside a downloaded file
runs before it has been checked. Comparison only: ultralytics is AGPL, and nothing here ships it.
"""
from __future__ import annotations

import argparse
import json
import sys
import time
from pathlib import Path
from typing import Any

FLOOR = 0.01


def to_boxes(xyxy: list[list[float]], scores: list[float]) -> list[dict[str, Any]]:
    """[x1, y1, x2, y2] corners to the scorer's [x, y, w, h], dropping empty boxes and scores below the floor."""
    out = []
    for (x1, y1, x2, y2), s in zip(xyxy, scores):
        w, h = x2 - x1, y2 - y1
        if w > 0 and h > 0 and s >= FLOOR:
            out.append({"bbox": [round(x1), round(y1), round(w), round(h)], "confidence": round(float(s), 4), "type": "control"})
    return out


def check_sha256(path: Path, expected: str) -> None:
    import hashlib

    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1 << 20), b""):
            digest.update(chunk)
    if digest.hexdigest() != expected:
        raise SystemExit(f"zero_shot_gui: {path} sha256 {digest.hexdigest()} does not match the pinned {expected}; refusing")


# Exact names only, never whole modules: a prefix such as "torch." would admit callables like torch.hub.load that fetch and run code.
# This list is what GPA-GUI-Detector's pinned model.pt imports (read with --list-imports on 2026-11-26): tensor rebuild helpers, storage
# types and layer classes. A new checkpoint that needs another name is refused until that name is reviewed and added here.
ALLOWED_GLOBALS = frozenset({
    "builtins.set", "builtins.dict", "builtins.list", "builtins.tuple", "builtins.frozenset", "collections.OrderedDict", "_codecs.encode",
    "torch.FloatStorage", "torch.HalfStorage", "torch.LongStorage", "torch.Size", "torch._utils._rebuild_parameter", "torch._utils._rebuild_tensor_v2",
    "torch.nn.modules.activation.SiLU", "torch.nn.modules.batchnorm.BatchNorm2d", "torch.nn.modules.container.ModuleList",
    "torch.nn.modules.container.Sequential", "torch.nn.modules.conv.Conv2d", "torch.nn.modules.linear.Identity",
    "torch.nn.modules.pooling.MaxPool2d", "torch.nn.modules.upsampling.Upsample",
    "ultralytics.nn.modules.block.Attention", "ultralytics.nn.modules.block.Bottleneck", "ultralytics.nn.modules.block.C2PSA",
    "ultralytics.nn.modules.block.C3k", "ultralytics.nn.modules.block.C3k2", "ultralytics.nn.modules.block.DFL",
    "ultralytics.nn.modules.block.PSABlock", "ultralytics.nn.modules.block.SPPF", "ultralytics.nn.modules.conv.Concat",
    "ultralytics.nn.modules.conv.Conv", "ultralytics.nn.modules.conv.DWConv", "ultralytics.nn.modules.head.Detect",
    "ultralytics.nn.tasks.DetectionModel",
})
STRING_OPS = {"SHORT_BINUNICODE", "BINUNICODE", "BINUNICODE8", "UNICODE", "SHORT_BINSTRING", "BINSTRING", "STRING"}


def _globals_in(payload: bytes) -> set[str]:
    """Every module.name a pickle would import, read from its opcodes without executing anything (as picklescan does)."""
    import pickletools

    found: set[str] = set()
    strings: list[str] = []
    memo: dict[int, str] = {}
    for op, arg, _ in pickletools.genops(payload):
        if op.name in STRING_OPS:
            strings.append(str(arg))
        elif op.name in ("BINPUT", "LONG_BINPUT", "PUT") and strings:
            memo[int(arg)] = strings[-1]
        elif op.name == "MEMOIZE" and strings:
            memo[len(memo)] = strings[-1]
        elif op.name in ("BINGET", "LONG_BINGET", "GET") and int(arg) in memo:
            strings.append(memo[int(arg)])
        elif op.name in ("GLOBAL", "INST"):
            found.add(str(arg).replace(" ", "."))
        elif op.name == "STACK_GLOBAL":
            found.add(f"{strings[-2]}.{strings[-1]}" if len(strings) >= 2 else "<unresolved STACK_GLOBAL>")
    return found


def _imports_of(path: Path) -> set[str]:
    import zipfile

    found: set[str] = set()
    if zipfile.is_zipfile(path):
        with zipfile.ZipFile(path) as zf:
            for name in zf.namelist():
                if name.endswith(".pkl"):
                    found |= _globals_in(zf.read(name))
    else:
        found = _globals_in(path.read_bytes())
    return {g.replace("__builtin__.", "builtins.", 1) if g.startswith("__builtin__.") else g for g in found}  # Python 2 name of builtins


def scan_pickle_globals(path: Path) -> set[str]:
    """Refuse a checkpoint whose pickles import any name not in ALLOWED_GLOBALS (exact names, never whole modules); return what it imports."""
    found = _imports_of(path)
    bad = sorted(g for g in found if g not in ALLOWED_GLOBALS)
    if bad:
        raise SystemExit(f"zero_shot_gui: {path} imports {bad[:10]} outside the allow-list; refusing to load it")
    return found


def check_pickle(path: Path) -> None:
    import torch

    try:
        torch.load(str(path), map_location="cpu", weights_only=True)
        return
    except Exception as exc:  # noqa: BLE001 - any failure means the file needs more than tensors to load
        reason = type(exc).__name__
    # A full-model pickle (Ultralytics saves these): allow it only if every import it makes is on the allow-list.
    imports = scan_pickle_globals(path)
    print(f"phase: {path.name} is a full pickle ({reason}); its {len(imports)} imports are all on the allow-list", file=sys.stderr, flush=True)


def _detector(backend: str, weights: Path, args: argparse.Namespace):  # type: ignore[no-untyped-def]
    check_pickle(weights)
    if backend == "rfdetr":
        from rfdetr.detr import RFDETRMedium

        model = RFDETRMedium(pretrain_weights=str(weights), resolution=args.resolution)

        def run(image):  # type: ignore[no-untyped-def]
            d = model.predict(image, threshold=FLOOR)
            return d.xyxy.tolist(), d.confidence.tolist()

        return run
    from ultralytics import YOLO

    model = YOLO(str(weights))

    def run(image):  # type: ignore[no-untyped-def]
        r = model.predict(image, conf=FLOOR, imgsz=args.imgsz, iou=0.7, verbose=False)[0]
        return r.boxes.xyxy.cpu().tolist(), r.boxes.conf.cpu().tolist()

    return run


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--list-imports", help="print every module.name this checkpoint's pickles import, without loading it, and exit")
    parser.add_argument("--backend", choices=("rfdetr", "ultralytics"))
    parser.add_argument("--weights")
    parser.add_argument("--data")
    parser.add_argument("--out")
    parser.add_argument("--sha256", help="the weights file's pinned hash (from the model page); a mismatch is refused")
    parser.add_argument("--resolution", type=int, default=1600, help="rfdetr input size (the UI-DETR-1 card uses 1600)")
    parser.add_argument("--imgsz", type=int, default=1280, help="ultralytics input size (the GPA card's example uses 1280 for 1920x1080)")
    args = parser.parse_args(argv)
    if args.list_imports:
        print("\n".join(sorted(_imports_of(Path(args.list_imports)))))
        return 0
    missing = [n for n in ("backend", "weights", "data", "out", "sha256") if not getattr(args, n)]
    if missing:
        parser.error(f"required to run a model: {', '.join('--' + n for n in missing)}")
    from PIL import Image

    data = Path(args.data)
    frames = json.loads((data / "ground_truth.json").read_text())["frames"]
    print(f"phase: checking and loading {args.backend} weights", file=sys.stderr, flush=True)
    check_sha256(Path(args.weights), args.sha256)
    run = _detector(args.backend, Path(args.weights), args)
    out = []
    for i, frame in enumerate(frames):
        started = time.perf_counter()
        image = Image.open(data / "images" / f"{frame['id']}.png").convert("RGB")
        xyxy, scores = run(image)
        out.append({"id": frame["id"], "boxes": to_boxes(xyxy, scores), "ms": round((time.perf_counter() - started) * 1000, 1)})
        print(f"phase: frame {i + 1}/{len(frames)}", file=sys.stderr, flush=True)
    settings = {"backend": args.backend, "weights": Path(args.weights).name, "resolution": args.resolution, "imgsz": args.imgsz, "floor": FLOOR}
    Path(args.out).write_text(json.dumps({"detector": f"zero-shot-{args.backend}", "settings": settings, "frames": out}))
    print(f"done: {len(out)} frames -> {args.out}", file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main())
