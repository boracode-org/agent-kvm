#!/usr/bin/env python3
"""Read a Hugging Face repo's metadata (licence, gating, files, sizes) BEFORE anything is downloaded.

    python3 -m scripts.ui_eval.hf_inspect macpaw-research/Screen2AX-Element [--type dataset|model]

Downloads nothing. Fleet Law 4: model weights from the internet need the operator's approval, and a licence that forbids the
intended use is a reason to stop; so the licence and gating are read first and an UNKNOWN licence is reported as unknown,
never guessed. No credential is sent.
"""
from __future__ import annotations

import argparse
import json
import re
import sys
import urllib.request
from typing import Any

REPO_ID = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,95}/[A-Za-z0-9][A-Za-z0-9._-]{0,95}$")


def api_url(repo_id: str, kind: str) -> str:
    if not REPO_ID.match(repo_id):
        raise ValueError(f"not a Hugging Face repo id: {repo_id!r}")
    if kind not in ("dataset", "model"):
        raise ValueError("type must be dataset or model")
    base = "datasets/" if kind == "dataset" else "models/"
    return f"https://huggingface.co/api/{base}{repo_id}?blobs=true"


def summarize(doc: dict[str, Any]) -> dict[str, Any]:
    siblings = doc.get("siblings") or []
    sizes = [s["size"] for s in siblings if isinstance(s.get("size"), int)]
    card = doc.get("cardData") or {}
    return {
        "id": doc.get("id"),
        "license": card.get("license"),
        "gated": doc.get("gated"),
        "files": len(siblings),
        "bytes_known": sum(sizes),
        "files_without_size": len(siblings) - len(sizes),
        "names": [s["rfilename"] for s in siblings[:20]],
    }


def verdict(summary: dict[str, Any]) -> str:
    if summary["gated"]:
        return f"STOP: gated ({summary['gated']}): access needs the operator's own Hub login and acceptance"
    if not summary["license"]:
        return "STOP: licence UNKNOWN: read the model/dataset card before use"
    return f"ok: licence {summary['license']}, not gated; confirm the licence allows the intended use"


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("repo_id")
    parser.add_argument("--type", choices=("dataset", "model"), default="dataset")
    args = parser.parse_args(argv)
    try:
        with urllib.request.urlopen(api_url(args.repo_id, args.type), timeout=30) as response:  # noqa: S310 - fixed https host
            doc = json.loads(response.read())
    except (OSError, ValueError) as exc:
        print(f"hf_inspect: {exc}", file=sys.stderr)
        return 2
    summary = summarize(doc)
    print(json.dumps({**summary, "verdict": verdict(summary)}, indent=2))
    return 0 if verdict(summary).startswith("ok") else 1


if __name__ == "__main__":
    raise SystemExit(main())
