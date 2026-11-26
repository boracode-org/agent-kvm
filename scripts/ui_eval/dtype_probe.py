#!/usr/bin/env python3
"""Which numeric types does this GPU actually run fast? A matrix-multiply probe over fp32, fp16, bf16 and two fp8 routes, with the resolved config.

    python3 -m scripts.ui_eval.dtype_probe [--size 4096] [--iters 20] [--out probe.json]

Arms: fp32, fp16, bf16; `int8-native` = `torch._int_mm` (int8 x int8 -> int32, the 8-bit matrix path RDNA 3/3.5 has); `fp8-native` = `torch._scaled_mm` on float8_e4m3fn operands (needs FP8 matrix hardware: RDNA4 gfx12 and CDNA3 have it, RDNA3.5
gfx1151 is not known to); `fp8-weight-only` = weights stored as float8_e4m3fn and cast to fp16 for the multiply (saves memory, adds a cast, cannot beat
fp16 compute). Every arm is timed after warm-up with a device synchronize; an arm that raises is recorded with its error and the probe goes on (Law 7:
the number is printed with the config it was measured under; a failed arm is a result, not a crash). Read-only apart from the optional --out file.
"""
from __future__ import annotations

import argparse
import json
import sys
import time
from collections.abc import Callable
from pathlib import Path
from typing import Any


def tflops(m: int, n: int, k: int, seconds: float) -> float:
    if seconds <= 0:
        raise ValueError("seconds must be positive")
    return 2.0 * m * n * k / seconds / 1e12


def run_arm(name: str, timed: Callable[[], float], size: int = 4096) -> dict[str, Any]:
    """`timed` returns seconds per matmul of size x size x size; a failure is recorded, never raised."""
    try:
        seconds = timed()
    except Exception as exc:  # noqa: BLE001 - an unsupported dtype raises many different errors
        return {"arm": name, "ok": False, "tflops": None, "ms": None, "error": f"{type(exc).__name__}: {str(exc)[:200]}"}
    return {"arm": name, "ok": True, "tflops": round(tflops(size, size, size, seconds), 3), "ms": round(seconds * 1000, 3), "error": None}


def summarize(rows: list[dict[str, Any]]) -> dict[str, Any]:
    fp16 = next((r["tflops"] for r in rows if r["arm"] == "fp16" and r["ok"]), None)
    return {
        "worked": [r["arm"] for r in rows if r["ok"]],
        "failed": [r["arm"] for r in rows if not r["ok"]],
        "fp16_tflops": fp16,
        "faster_than_fp16": [r["arm"] for r in rows if r["ok"] and fp16 is not None and r["arm"] != "fp16" and r["tflops"] > fp16],
    }


def _bench(torch: Any, fn: Callable[[], Any], iters: int) -> float:
    for _ in range(3):
        fn()
    torch.cuda.synchronize()
    started = time.perf_counter()
    for _ in range(iters):
        fn()
    torch.cuda.synchronize()
    return (time.perf_counter() - started) / iters


def probe(size: int, iters: int) -> dict[str, Any]:
    import torch

    device = torch.device("cuda")
    props = torch.cuda.get_device_properties(0)
    config = {"torch": torch.__version__, "hip": getattr(torch.version, "hip", None), "device": props.name, "arch": getattr(props, "gcnArchName", None), "size": size, "iters": iters}
    rows: list[dict[str, Any]] = []
    for name, dtype in (("fp32", torch.float32), ("fp16", torch.float16), ("bf16", torch.bfloat16)):
        a = torch.randn(size, size, device=device, dtype=dtype)
        b = torch.randn(size, size, device=device, dtype=dtype)
        rows.append(run_arm(name, lambda a=a, b=b: _bench(torch, lambda: a @ b, iters), size))

    def fp8_native() -> float:
        a = torch.randn(size, size, device=device).to(torch.float8_e4m3fn)
        b = torch.randn(size, size, device=device).to(torch.float8_e4m3fn).t().contiguous().t()  # _scaled_mm wants a column-major second operand
        one = torch.tensor(1.0, device=device)
        return _bench(torch, lambda: torch._scaled_mm(a, b, scale_a=one, scale_b=one, out_dtype=torch.float16), iters)

    def fp8_weight_only() -> float:
        activations = torch.randn(size, size, device=device, dtype=torch.float16)
        weights = torch.randn(size, size, device=device).to(torch.float8_e4m3fn)
        return _bench(torch, lambda: activations @ weights.to(torch.float16), iters)

    def int8_native() -> float:
        # RDNA 3/3.5 have int8 WMMA (v_wmma_i32_16x16x16_iu8): the 8-bit matrix path this chip really has. Output is int32.
        a = torch.randint(-128, 127, (size, size), device=device, dtype=torch.int8)
        b = torch.randint(-128, 127, (size, size), device=device, dtype=torch.int8)
        return _bench(torch, lambda: torch._int_mm(a, b), iters)

    rows.append(run_arm("int8-native", int8_native, size))
    rows.append(run_arm("fp8-native", fp8_native, size))
    rows.append(run_arm("fp8-weight-only", fp8_weight_only, size))
    return {"config": config, "rows": rows, "summary": summarize(rows)}


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--size", type=int, default=4096)
    parser.add_argument("--iters", type=int, default=20)
    parser.add_argument("--out")
    args = parser.parse_args(argv)
    result = probe(args.size, args.iters)
    if args.out:
        Path(args.out).write_text(json.dumps(result, indent=1))
    print(json.dumps(result, indent=1))
    return 0


if __name__ == "__main__":
    sys.exit(main())
