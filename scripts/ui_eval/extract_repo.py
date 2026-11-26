#!/usr/bin/env python3
"""Extract a set of tracked paths from a git repo into a NEW one-commit repo (the agentic KVM split, 2026-11-26).

    python3 -m scripts.ui_eval.extract_repo SOURCE_REPO DEST_DIR --include apps/kvm --include scripts/ui_eval [--max-bytes 5000000]

Copies only files TRACKED at the source's HEAD under the included paths, at the same relative paths (so imports and docs keep working). Images, video, archives and any file over --max-bytes are NOT
copied and are listed under `skipped` (screenshots of a real machine do not belong in a shared repo; large evidence stays in the source repo or the data volume). Writes PROVENANCE.md naming the
source commit and the skipped files, then makes one commit. Never modifies the source. History is not carried: it stays in the source repo at the recorded commit.
"""
from __future__ import annotations

import argparse
import json
import shutil
import subprocess
import sys
from pathlib import Path
from typing import Any

SKIP_SUFFIXES = (".png", ".jpg", ".jpeg", ".gif", ".webp", ".mp4", ".mov", ".webm", ".zip", ".tar", ".gz", ".zst", ".pyc", ".kext", ".safetensors", ".gguf", ".bin")


def _git(repo: Path, *args: str) -> str:
    return subprocess.run(["git", *args], cwd=repo, check=True, capture_output=True, text=True).stdout


def extract(source: Path, dest: Path, include: tuple[str, ...], max_bytes: int = 5_000_000) -> dict[str, Any]:
    if dest.exists() and any(dest.iterdir()):
        raise FileExistsError(f"{dest} is not empty")
    commit = _git(source, "rev-parse", "HEAD").strip()
    tracked = [p for p in _git(source, "ls-files", "-z", "--", *include).split("\0") if p]
    copied: list[str] = []
    skipped: list[str] = []
    for rel in tracked:
        file = source / rel
        if not file.is_file() or rel.lower().endswith(SKIP_SUFFIXES) or file.stat().st_size > max_bytes:
            skipped.append(rel)
            continue
        target = dest / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(file, target)
        copied.append(rel)
    lines = [f"# Provenance", "", f"Extracted from commit `{commit}` of the source repository on 2026-11-26.", f"Included paths: {', '.join(include)}.", f"{len(copied)} files copied, {len(skipped)} skipped (images, video, archives, binaries, or over {max_bytes} bytes).", "", "## Skipped", ""]
    lines += [f"- `{s}`" for s in skipped]
    (dest / "PROVENANCE.md").write_text("\n".join(lines) + "\n")
    _git(dest, "init", "-q", "-b", "main")
    _git(dest, "add", "-A")
    _git(dest, "-c", "user.name=Ronald Adonyo", "-c", "user.email=noreply@localhost", "commit", "-qm", f"chore: initial import from source commit {commit[:12]}")
    return {"source_commit": commit, "copied": len(copied), "skipped": skipped}


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("source")
    parser.add_argument("dest")
    parser.add_argument("--include", action="append", required=True)
    parser.add_argument("--max-bytes", type=int, default=5_000_000)
    args = parser.parse_args(argv)
    report = extract(Path(args.source), Path(args.dest), tuple(args.include), args.max_bytes)
    print(json.dumps({"source_commit": report["source_commit"], "copied": report["copied"], "skipped": len(report["skipped"])}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
