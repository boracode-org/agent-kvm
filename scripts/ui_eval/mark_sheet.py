#!/usr/bin/env python3
"""Label a real frame by SELECTING numbered candidate boxes instead of typing coordinates (a set-of-marks workflow).

    python3 -m scripts.ui_eval.mark_sheet sheet  IMAGE --out sheet.png --cands cands.json [--from PREDICTIONS.json --frame ID | --classical] [--region X,Y,W,H] [--scale 2]
    python3 -m scripts.ui_eval.mark_sheet label  CANDS.json --frame-id ID --image IMAGE --pick "AXButton=1,4,7-9;AXLink=12" --truth truth.json

`sheet` draws every candidate box with its number (a zoomed `--region` keeps small controls readable) and writes the candidate list, numbered top to bottom then left to right.
Candidates come from a detector prediction file (`--from`, one frame `--frame`) or the label-free classical proposals (`--classical`). `label` turns the chosen numbers into a
ground-truth frame in the score_boxes format (roles: AXButton, AXDisclosureTriangle, AXLink, AXTextArea), replacing that frame if it is already in `--truth`.
A control that is NOT among the candidates cannot be selected: that is itself a measured miss of the candidate source, so list those by hand with `--add-box X,Y,W,H,ROLE` (counted in the report).
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path
from typing import Any

from PIL import Image, ImageDraw, ImageFont

from scripts.ui_eval.score_boxes import iou

ROLES = ("AXButton", "AXDisclosureTriangle", "AXLink", "AXTextArea")
COLOURS = ((230, 30, 30), (20, 150, 230), (20, 170, 60), (230, 140, 0), (160, 40, 200))


def candidates(boxes: list[dict[str, Any]], min_side: int = 8, dedupe_iou: float = 0.7) -> list[dict[str, Any]]:
    kept: list[dict[str, Any]] = []
    for box in sorted(boxes, key=lambda b: -float(b.get("confidence", 0.0))):
        x, y, w, h = box["bbox"]
        if w >= min_side and h >= min_side and all(iou(box["bbox"], k["bbox"]) < dedupe_iou for k in kept):
            kept.append({"bbox": [x, y, w, h], "confidence": float(box.get("confidence", 0.0))})
    kept.sort(key=lambda b: (b["bbox"][1] // 12, b["bbox"][0]))
    return [{"id": i + 1, **b} for i, b in enumerate(kept)]


def parse_pick(expression: str, cands: list[dict[str, Any]]) -> dict[int, str]:
    valid = {c["id"] for c in cands}
    picked: dict[int, str] = {}
    for part in filter(None, (p.strip() for p in expression.split(";"))):
        role, _, spec = part.partition("=")
        if role not in ROLES:
            raise ValueError(f"unknown role {role!r}; use one of {ROLES}")
        for item in filter(None, (s.strip() for s in spec.split(","))):
            lo, _, hi = item.partition("-")
            for i in range(int(lo), int(hi or lo) + 1):
                if i not in valid:
                    raise ValueError(f"no candidate {i}")
                if i in picked:
                    raise ValueError(f"candidate {i} picked twice")
                picked[i] = role
    return picked


def truth_with_frame(doc: dict[str, Any], frame_id: str, width: int, height: int, cands: list[dict[str, Any]], picked: dict[int, str],
                     extra: list[dict[str, Any]] | None = None) -> dict[str, Any]:
    by_id = {c["id"]: c for c in cands}
    boxes = [{"bbox": by_id[i]["bbox"], "type": role} for i, role in sorted(picked.items())] + list(extra or [])
    frames = [f for f in doc["frames"] if str(f["id"]) != frame_id] + [{"id": frame_id, "width": width, "height": height, "boxes": boxes}]
    return {**doc, "frames": frames}


def visible(cands: list[dict[str, Any]], region: tuple[int, int, int, int]) -> list[int]:
    rx, ry, rw, rh = region
    return [c["id"] for c in cands if c["bbox"][0] >= rx and c["bbox"][1] >= ry and c["bbox"][0] + c["bbox"][2] <= rx + rw and c["bbox"][1] + c["bbox"][3] <= ry + rh]


def render(image: Image.Image, cands: list[dict[str, Any]], out: Path, region: tuple[int, int, int, int] | None = None, scale: int = 1) -> None:
    rx, ry, rw, rh = region or (0, 0, image.width, image.height)
    canvas = image.convert("RGB").crop((rx, ry, rx + rw, ry + rh)).resize((rw * scale, rh * scale))
    draw = ImageDraw.Draw(canvas)
    font = ImageFont.load_default(size=max(10, 7 * scale))
    for c in cands:
        if c["id"] not in visible([c], (rx, ry, rw, rh)):
            continue
        x, y, w, h = ((c["bbox"][0] - rx) * scale, (c["bbox"][1] - ry) * scale, c["bbox"][2] * scale, c["bbox"][3] * scale)
        colour = COLOURS[c["id"] % len(COLOURS)]
        draw.rectangle([x, y, x + w, y + h], outline=colour, width=1)
        draw.text((x + 1, y - 10 * scale if y > 12 * scale else y + 1), str(c["id"]), fill=colour, font=font)
    canvas.save(out)


def _region(text: str | None) -> tuple[int, int, int, int] | None:
    return tuple(int(v) for v in text.split(",")) if text else None  # type: ignore[return-value]


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest="cmd", required=True)
    s = sub.add_parser("sheet")
    s.add_argument("image")
    s.add_argument("--out", required=True)
    s.add_argument("--cands", required=True)
    s.add_argument("--from", dest="source")
    s.add_argument("--frame")
    s.add_argument("--classical", action="store_true")
    s.add_argument("--region")
    s.add_argument("--scale", type=int, default=1)
    s.add_argument("--min-conf", type=float, default=0.0)
    prep = sub.add_parser("prepare", help="write the classical candidate file of EVERY image in a folder (so labellers share identical candidates)")
    prep.add_argument("frames_dir")
    prep.add_argument("--cands-dir", required=True)
    lab = sub.add_parser("label")
    lab.add_argument("cands")
    lab.add_argument("--frame-id", required=True)
    lab.add_argument("--image", required=True)
    lab.add_argument("--pick")
    lab.add_argument("--pick-file", help="a text file holding the pick expression (for long lists)")
    lab.add_argument("--truth", required=True)
    lab.add_argument("--add-box", action="append", default=[], help="X,Y,W,H,ROLE for a control that is not among the candidates")
    lab.add_argument("--add-file", help="a text file with one X,Y,W,H,ROLE line per control that is not among the candidates (no limit on how many)")
    args = parser.parse_args(argv)
    if args.cmd == "prepare":
        import numpy as np

        from scripts.ui_eval.classical_proposals import proposals

        out_dir = Path(args.cands_dir)
        out_dir.mkdir(parents=True, exist_ok=True)
        for path in sorted(Path(args.frames_dir).iterdir()):
            if path.suffix.lower() in (".png", ".jpg", ".jpeg"):
                with Image.open(path) as im:
                    cands = candidates(proposals(np.asarray(im.convert("L"))))
                    (out_dir / f"{path.stem}.json").write_text(json.dumps({"image": str(path), "width": im.width, "height": im.height, "candidates": cands}))
                print(path.stem, len(cands))
        return 0
    if args.cmd == "sheet":
        image = Image.open(args.image)
        cpath = Path(args.cands)
        if cpath.exists():
            cands = json.loads(cpath.read_text())["candidates"]
        else:
            if args.classical:
                import numpy as np

                from scripts.ui_eval.classical_proposals import proposals

                raw = proposals(np.asarray(image.convert("L")))
            else:
                doc = json.loads(Path(args.source).read_text())
                raw = [b for f in doc["frames"] if str(f["id"]) == args.frame for b in f.get("boxes", []) if float(b.get("confidence", 0.0)) >= args.min_conf]
            cands = candidates(raw)
            cpath.write_text(json.dumps({"image": args.image, "width": image.width, "height": image.height, "candidates": cands}))
        render(image, cands, Path(args.out), _region(args.region), args.scale)
        print(json.dumps({"candidates": len(cands), "visible": len(visible(cands, _region(args.region) or (0, 0, image.width, image.height)))}))
        return 0
    doc_c = json.loads(Path(args.cands).read_text())
    expression = Path(args.pick_file).read_text().replace("\n", ";") if args.pick_file else args.pick
    if not expression:
        raise SystemExit("--pick or --pick-file is required")
    picked = parse_pick(expression, doc_c["candidates"])
    extra = []
    from_file = [ln.strip() for ln in Path(args.add_file).read_text().splitlines() if ln.strip() and not ln.startswith("#")] if args.add_file else []
    for spec in list(args.add_box) + from_file:
        x, y, w, h, role = spec.split(",")
        if role not in ROLES:
            raise SystemExit(f"unknown role {role}")
        extra.append({"bbox": [int(x), int(y), int(w), int(h)], "type": role})
    tpath = Path(args.truth)
    truth = json.loads(tpath.read_text()) if tpath.exists() else {"frames": []}
    tpath.write_text(json.dumps(truth_with_frame(truth, args.frame_id, doc_c["width"], doc_c["height"], doc_c["candidates"], picked, extra)))
    print(json.dumps({"frame": args.frame_id, "picked": len(picked), "added_by_hand": len(extra), "candidates": len(doc_c["candidates"])}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
