#!/usr/bin/env python3
"""Run a UI-element detector over the frames of a ground-truth file and write predictions for `score_boxes.py`.

    python3 -m scripts.ui_eval.detect classic --images DIR --gt ground_truth.json --out preds.json
    python3 -m scripts.ui_eval.detect yolo    --images DIR --gt ground_truth.json --out preds.json --weights ui-elements-detection.pt [--conf 0.25]

`classic` is `serves/ocr/controls.py` (the CV detector measured negative on the real lock screen). `yolo` is MacPaw's
YOLO11l UI-element model (AGPL-3.0: evaluation only until the operator decides on use in a served product). Every frame in
the ground truth must have an image: a missing one raises instead of silently scoring as "no detections". Per-frame and total
milliseconds are recorded with the predictions, and the detector name and settings travel with them (Fleet Law 7).
"""
from __future__ import annotations

import argparse
import json
import sys
import time
from pathlib import Path
from typing import Any, Callable

Detector = Callable[[Path], list[dict[str, Any]]]


def yolo_to_boxes(xyxy: Any, conf: Any, cls: Any, names: dict[int, str], min_conf: float) -> list[dict[str, Any]]:
    out = []
    for (x0, y0, x1, y1), c, k in zip(xyxy, conf, cls):
        if float(c) < min_conf:
            continue
        out.append({"bbox": [round(float(x0)), round(float(y0)), round(float(x1 - x0)), round(float(y1 - y0))],
                    "confidence": round(float(c), 4), "type": names.get(int(k), f"class{int(k)}")})
    return out


def classic_detector() -> Detector:
    import cv2

    from serves.ocr.controls import detect_controls

    def detect(path: Path) -> list[dict[str, Any]]:
        image = cv2.imread(str(path))
        if image is None:
            raise ValueError(f"cannot read image {path}")
        return [{"bbox": list(map(int, c["bbox"])), "confidence": c["confidence"], "type": c["type"]} for c in detect_controls(image, text_boxes=[])]

    return detect


def yolo_detector(weights: str, min_conf: float, imgsz: int = 640) -> Detector:
    from ultralytics import YOLO

    model = YOLO(weights)

    def detect(path: Path) -> list[dict[str, Any]]:
        result = model.predict(str(path), conf=min_conf, imgsz=imgsz, verbose=False)[0]
        return yolo_to_boxes(result.boxes.xyxy.tolist(), result.boxes.conf.tolist(), result.boxes.cls.tolist(), result.names, min_conf)

    return detect


def run(detect: Detector, images: Path, gt_path: Path, out_path: Path, *, detector_name: str, settings: dict[str, Any] | None = None) -> dict[str, Any]:
    gt = json.loads(gt_path.read_text())
    frames, started = [], time.perf_counter()
    for frame in gt["frames"]:
        image = images / f"{frame['id']}.png"
        if not image.is_file():
            raise FileNotFoundError(f"no image for ground-truth frame {frame['id']}: {image}")
        t0 = time.perf_counter()
        boxes = detect(image)
        frames.append({"id": frame["id"], "boxes": boxes, "ms": round((time.perf_counter() - t0) * 1000, 1)})
    doc = {"detector": detector_name, "settings": settings or {}, "total_ms": round((time.perf_counter() - started) * 1000, 1), "frames": frames}
    out_path.write_text(json.dumps(doc, indent=1))
    return doc


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("detector", choices=("classic", "yolo"))
    parser.add_argument("--images", required=True)
    parser.add_argument("--gt", required=True)
    parser.add_argument("--out", required=True)
    parser.add_argument("--weights")
    parser.add_argument("--conf", type=float, default=0.25)
    parser.add_argument("--imgsz", type=int, default=640, help="YOLO inference size: small controls vanish when a large screenshot is shrunk to 640")
    args = parser.parse_args(argv)
    try:
        if args.detector == "yolo":
            if not args.weights:
                print("detect: yolo needs --weights", file=sys.stderr)
                return 2
            detect, settings = yolo_detector(args.weights, args.conf, args.imgsz), {"weights": args.weights, "conf": args.conf, "imgsz": args.imgsz}
        else:
            detect, settings = classic_detector(), {}
        doc = run(detect, Path(args.images), Path(args.gt), Path(args.out), detector_name=args.detector, settings=settings)
    except (ImportError, OSError, ValueError) as exc:
        print(f"detect: {exc}", file=sys.stderr)
        return 2
    print(json.dumps({"detector": args.detector, "frames": len(doc["frames"]), "total_ms": doc["total_ms"]}))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
