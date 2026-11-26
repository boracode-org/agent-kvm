from __future__ import annotations

import subprocess
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[3]))
from scripts.ui_eval import extract_repo as e  # noqa: E402


def git(cwd: Path, *args: str) -> str:
    return subprocess.run(["git", *args], cwd=cwd, check=True, capture_output=True, text=True).stdout.strip()


def make_source(tmp: Path) -> Path:
    src = tmp / "src"
    for rel, data in {"apps/kvm/a.mjs": b"x", "apps/kvm/shot.png": b"png", "apps/other/b.py": b"y", "scripts/ui_eval/t.py": b"z", "scripts/ui_eval/big.bin": b"0" * 600,
                      "docs/n.md": b"n", ".agent-tasks/kvm/r.json": b"{}", ".agent-tasks/kvm/frame.jpg": b"jpg"}.items():
        (src / rel).parent.mkdir(parents=True, exist_ok=True)
        (src / rel).write_bytes(data)
    git(tmp, "init", "-q", str(src))
    git(src, "add", "-A")
    git(src, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init")
    return src


def test_only_included_code_and_results_are_copied_never_images_or_large_files(tmp_path: Path) -> None:
    src = make_source(tmp_path)
    dest = tmp_path / "dest"
    report = e.extract(src, dest, include=("apps/kvm", "scripts/ui_eval", ".agent-tasks/kvm"), max_bytes=500)
    copied = {p.relative_to(dest).as_posix() for p in dest.rglob("*") if p.is_file() and ".git/" not in p.as_posix()}
    assert {"apps/kvm/a.mjs", "scripts/ui_eval/t.py", ".agent-tasks/kvm/r.json"} <= copied
    assert not any(n.endswith((".png", ".jpg", "big.bin")) for n in copied) and "apps/other/b.py" not in copied
    assert set(report["skipped"]) >= {"apps/kvm/shot.png", ".agent-tasks/kvm/frame.jpg", "scripts/ui_eval/big.bin"}


def test_the_new_repo_records_the_source_commit_and_is_one_clean_commit(tmp_path: Path) -> None:
    src = make_source(tmp_path)
    dest = tmp_path / "dest"
    report = e.extract(src, dest, include=("apps/kvm",), max_bytes=500)
    assert report["source_commit"] == git(src, "rev-parse", "HEAD")
    assert report["source_commit"] in (dest / "PROVENANCE.md").read_text()
    assert git(dest, "rev-list", "--count", "HEAD") == "1"
