#!/usr/bin/env python3
"""Edit a detector's weights directly: interpolate toward or past a fine-tuned model, or average several (preregistered, T-2558).

    python3 -m scripts.ui_eval.weight_edit interpolate --base DIR0 --tuned DIR1 --alpha 0.5 --out DIR
    python3 -m scripts.ui_eval.weight_edit soup --inputs DIR1 DIR2 DIR3 --out DIR

A model directory holds `model.safetensors` plus the config and class files. interpolate writes theta0 + alpha * (theta1 - theta0):
alpha 0 is the start weights, 1 is the fine-tuned model, above 1 extrapolates the task vector. soup averages. Integer tensors are
copied from the tuned model, never blended. The two inputs must have the same keys and shapes or the tool refuses. Every output
directory gets `weight_edit.json` with the operation, alpha and the sha256 of each input, so a result can be traced to its weights.
Runs on the node that holds the weights (torch and safetensors come from that node's venv); the arithmetic is tested with numpy.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import math
import shutil
import sys
from pathlib import Path
from typing import Any

MODEL_FILE = "model.safetensors"


def _check_same(base: dict[str, Any], tuned: dict[str, Any]) -> None:
    missing = sorted(set(base) ^ set(tuned))
    if missing:
        raise ValueError(f"checkpoints differ in keys, e.g. {missing[:3]}")
    for key in base:
        if tuple(base[key].shape) != tuple(tuned[key].shape):
            raise ValueError(f"shape mismatch for {key}: {tuple(base[key].shape)} vs {tuple(tuned[key].shape)}")


def _is_float(tensor: Any) -> bool:
    return "float" in str(tensor.dtype)


def interpolate(base: dict[str, Any], tuned: dict[str, Any], alpha: float) -> dict[str, Any]:
    if not math.isfinite(alpha):
        raise ValueError(f"alpha must be finite, got {alpha}")
    _check_same(base, tuned)
    out: dict[str, Any] = {}
    for key, b in base.items():
        t = tuned[key]
        out[key] = (b + alpha * (t - b)).astype(b.dtype) if _is_float(b) and hasattr(b, "astype") else (b + alpha * (t - b)).to(b.dtype) if _is_float(b) else t
    return out


def _key_seed(seed: int, key: str) -> int:
    return int.from_bytes(hashlib.sha256(f"{seed}:{key}".encode()).digest()[:8], "little")


def _randn_like(tensor: Any, seed: int) -> Any:
    if hasattr(tensor, "astype"):  # numpy
        import numpy as np

        return np.random.default_rng(seed).standard_normal(tensor.shape).astype(np.float64)
    import torch

    generator = torch.Generator().manual_seed(seed % (2**63))
    return torch.randn(tuple(tensor.shape), generator=generator, dtype=torch.float64)


def _norm(x: Any) -> float:
    return float((x * x).sum() ** 0.5)


def random_same_budget(base: dict[str, Any], tuned: dict[str, Any], alpha: float, seed: int) -> dict[str, Any]:
    """Control for interpolation: theta0 + alpha * r, where r is a random direction per tensor scaled to the norm of that tensor's task vector (theta1 - theta0).
    Same budget per tensor as the real edit, no task information. Integer tensors are copied from the tuned model. Reproducible per seed."""
    if not math.isfinite(alpha):
        raise ValueError(f"alpha must be finite, got {alpha}")
    _check_same(base, tuned)
    out: dict[str, Any] = {}
    for key, b in base.items():
        t = tuned[key]
        if not _is_float(b):
            out[key] = t
            continue
        budget = _norm((t - b).double() if hasattr(t, "double") else (t - b).astype("float64"))
        direction = _randn_like(b, _key_seed(seed, key))
        scale = budget / _norm(direction) if _norm(direction) else 0.0
        moved = (b.double() if hasattr(b, "double") else b.astype("float64")) + alpha * scale * direction
        out[key] = moved.astype(b.dtype) if hasattr(moved, "astype") else moved.to(b.dtype)
    return out


def soup(states: list[dict[str, Any]]) -> dict[str, Any]:
    if len(states) < 2:
        raise ValueError("a soup needs at least two models")
    for other in states[1:]:
        _check_same(states[0], other)
    out: dict[str, Any] = {}
    for key, first in states[0].items():
        if not _is_float(first):
            out[key] = states[-1][key]
            continue
        total = states[0][key]
        for other in states[1:]:
            total = total + other[key]
        mean = total / len(states)
        out[key] = mean.astype(first.dtype) if hasattr(mean, "astype") else mean.to(first.dtype)
    return out


def _sha256(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def _load(directory: Path) -> dict[str, Any]:
    from safetensors.torch import load_file  # on the node's venv

    return load_file(str(directory / MODEL_FILE))


def _write(directory: Path, template: Path, state: dict[str, Any], meta: dict[str, Any]) -> None:
    from safetensors.torch import save_file

    directory.mkdir(parents=True, exist_ok=True)
    for item in template.iterdir():
        if item.is_file() and item.name != MODEL_FILE:
            shutil.copy2(item, directory / item.name)
    save_file(state, str(directory / MODEL_FILE), metadata={"format": "pt"})
    (directory / "weight_edit.json").write_text(json.dumps({**meta, "output_sha256": _sha256(directory / MODEL_FILE)}, indent=2), encoding="utf-8")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest="op", required=True)
    a = sub.add_parser("interpolate")
    a.add_argument("--base", required=True)
    a.add_argument("--tuned", required=True)
    a.add_argument("--alpha", type=float, required=True)
    a.add_argument("--out", required=True)
    r = sub.add_parser("random", help="control: random direction per tensor with the task vector's norm")
    r.add_argument("--base", required=True)
    r.add_argument("--tuned", required=True)
    r.add_argument("--alpha", type=float, required=True)
    r.add_argument("--seed", type=int, default=0)
    r.add_argument("--out", required=True)
    b = sub.add_parser("soup")
    b.add_argument("--inputs", nargs="+", required=True)
    b.add_argument("--out", required=True)
    args = parser.parse_args(argv)
    out = Path(args.out)
    if out.exists() and any(out.iterdir()):
        print(f"refusing: {out} is not empty", file=sys.stderr)
        return 2
    if args.op == "interpolate":
        base_dir, tuned_dir = Path(args.base), Path(args.tuned)
        state = interpolate(_load(base_dir), _load(tuned_dir), args.alpha)
        meta = {"op": "interpolate", "alpha": args.alpha, "base_sha256": _sha256(base_dir / MODEL_FILE), "tuned_sha256": _sha256(tuned_dir / MODEL_FILE)}
        _write(out, tuned_dir, state, meta)
    elif args.op == "random":
        base_dir, tuned_dir = Path(args.base), Path(args.tuned)
        state = random_same_budget(_load(base_dir), _load(tuned_dir), args.alpha, args.seed)
        meta = {"op": "random", "alpha": args.alpha, "seed": args.seed, "base_sha256": _sha256(base_dir / MODEL_FILE), "tuned_sha256": _sha256(tuned_dir / MODEL_FILE)}
        _write(out, tuned_dir, state, meta)
    else:
        dirs = [Path(p) for p in args.inputs]
        state = soup([_load(d) for d in dirs])
        _write(out, dirs[-1], state, {"op": "soup", "inputs_sha256": [_sha256(d / MODEL_FILE) for d in dirs]})
    print(f"wrote {out}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
