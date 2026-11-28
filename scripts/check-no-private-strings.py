#!/usr/bin/env python3
"""Refuse a private string anywhere in the files git tracks. Used by CI, and by hand before a push.

    python3 scripts/check-no-private-strings.py            # scan the checkout this file sits in
    python3 scripts/check-no-private-strings.py --self-test # prove the scan catches each kind, then exit

What it looks for, in every tracked file whatever its name or folder:
  - a private LAN address (10.x.x.x, 172.16-31.x.x, 192.168.x.x), not a version number;
  - a home directory path (/Users/<name> or /home/<name>).

Why it scans only tracked files: a pull request must not be able to choose what is skipped. An earlier version ran
`grep` over the working directory with `--exclude-dir=venv --exclude-dir=.venv-*`, so a change that added a folder with
one of those names, or named a file to match an include glob, took its own contents out of the scan (2026-11-28).
Installed environments are not tracked, so they are not scanned, and nothing a change adds can hide behind a name.

An address is bounded on both sides. The three private ranges are detected wherever they stand alone. A version such as
2.10.0.1 is not flagged, because a digit before the dot means the number is part of a larger one. An address with a
trailing camouflage digit is still reported, because a trailing digit does not end an address. A line carrying the marker
`public-ok` is skipped: that is for a reviewed, intended mention. The examples in the self-test are assembled at run time.
"""
from __future__ import annotations

import argparse
import re
import subprocess
import sys
from dataclasses import dataclass
from pathlib import Path

# Digit boundaries on both sides, and deliberately not a "not followed by .digit" rule. The left side refuses a digit-dot,
# so a version (2.10.0.1) is not an address. The right side only stops the last octet from growing: an address followed by
# more digits and dots is still an address and is reported. An earlier version refused the match when a `.digit` followed,
# which let a trailing camouflage digit hide an address (found by this file's own self-test).
ADDRESS = re.compile(r"(?<![0-9])(?<![0-9]\.)(?:10\.\d{1,3}|192\.168|172\.(?:1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3}(?![0-9])")
HOME_PATH = re.compile(r"/(?:Users|home)/[a-z][a-z0-9._-]+")
KINDS = (("private-address", ADDRESS), ("home-path", HOME_PATH))


@dataclass(frozen=True)
class Finding:
    path: str
    line: int
    kind: str
    text: str


def scan_text(path: str, text: str) -> list[Finding]:
    found = []
    for number, line in enumerate(text.splitlines(), 1):
        if "public-ok" in line:
            continue
        for kind, pattern in KINDS:
            match = pattern.search(line)
            if match:
                found.append(Finding(path, number, kind, match.group(0)))
    return found


def tracked_files(root: Path) -> list[str]:
    """Every file git tracks, including ones staged and not yet committed. Binary files are listed and skipped later."""
    listed = subprocess.run(["git", "-C", str(root), "ls-files", "-z"], check=True, capture_output=True).stdout
    return sorted(p.decode("utf-8", "surrogateescape") for p in listed.split(b"\0") if p)


def scan(root: Path) -> tuple[list[Finding], int]:
    findings: list[Finding] = []
    files = tracked_files(root)
    for rel in files:
        path = root / rel
        if not path.is_file() or path.is_symlink():
            continue  # deleted, or a link: it holds no text of its own
        try:
            text = path.read_text(encoding="utf-8")
        except (UnicodeDecodeError, ValueError):
            continue  # an image or other binary: there is no text to find
        findings.extend(scan_text(rel, text))
    return findings, len(files)


def _a(*octets: int) -> str:
    """An example private address, assembled at run time. This file must not contain a literal one: it is scanned by the
    private repository's scrub like every other file, and a real address has no business in a published test case."""
    return ".".join(str(o) for o in octets)


SELF_TEST = [
    # (text, kind it must be caught as, or None when it must be clean)
    (f"connect to {_a(10, 0, 0, 28)} now", "private-address"),
    (f"ssh someone@{_a(100, 64, 1, 1)}", None),  # the shared-address range, not one of the three private ranges
    (f"host {_a(192, 168, 1, 2)}", "private-address"),
    (f"box {_a(172, 16, 4, 9)} and {_a(172, 31, 255, 1)}", "private-address"),
    (f"box {_a(172, 32, 0, 1)}", None),  # outside the private range
    ("version 2.10.0.1 is out", None),  # a version, not an address
    ("version 1.2.10.0.1", None),
    (f"masked {_a(10, 1, 2, 3)}.5", "private-address"),  # a trailing digit must not hide an address
    (f"masked {_a(192, 168, 1, 1)}.254/x", "private-address"),
    (f"host.{_a(10, 2, 3, 4)}", "private-address"),
    (f".{_a(10, 3, 4, 5)}", "private-address"),
    (f"ip={_a(192, 168, 1, 1)}", "private-address"),
    (f"documentation address {_a(192, 0, 2, 10)}", None),
    ("cd /Users/someone/projects", "home-path"),  # public-ok: the detector's own example of what it must catch
    ("lived in /home/someone/elsewhere", "home-path"),  # public-ok: as above
    ("use ~/kvm", None),
    ("a /usr/home-less path", None),
    (f"Parts came from Elsewhere. <!-- public-ok --> at {_a(10, 9, 9, 9)}", None),  # a reviewed line
]


def self_test() -> int:
    failures = []
    for text, expected in SELF_TEST:
        kinds = {f.kind for f in scan_text("probe.txt", text)}
        if expected is None:
            if kinds:
                failures.append(f"flagged but should be clean: {text!r} -> {sorted(kinds)}")
        elif expected not in kinds:
            failures.append(f"missed: {text!r} as {expected}")
    # The one that matters most: an address inside a folder named to look like an environment must still be found.
    proxy = f"PROXY = 'http://{_a(10, 8, 8, 8)}:8081'"
    if scan_text("venv/lib/site.py", proxy)[0].kind != "private-address":
        failures.append("an address under a folder named venv was not flagged")
    for failure in failures:
        print(f"self-test: {failure}", file=sys.stderr)
    print(f"self-test: {len(SELF_TEST) + 1} cases, {len(failures)} wrong", file=sys.stderr)
    return 1 if failures else 0


def repository_root(script: Path) -> Path:
    """The checkout a script belongs to: the first folder above it that holds a `.git`. Never a fixed number of levels.

    An earlier default used `parents[2]`. In the release this file sits at scripts/, so that was the folder ABOVE the
    repository, and the scan walked into every neighbouring project and reported 902 findings in files that are not
    part of this repository at all (2026-11-28).
    """
    for folder in script.resolve().parents:
        if (folder / ".git").exists():
            return folder
    raise SystemExit(f"{script.name}: no git repository found above {script}; pass --root")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--root", help="the checkout to scan (default: the repository this script belongs to)")
    parser.add_argument("--self-test", action="store_true", help="prove the scan catches each kind, then exit")
    args = parser.parse_args(argv)
    if args.self_test:
        return self_test()
    root = Path(args.root).resolve() if args.root else repository_root(Path(__file__))
    if not (root / ".git").exists():
        print(f"{Path(__file__).name}: {root} is not a git repository; nothing was scanned", file=sys.stderr)
        return 2
    findings, files = scan(root)
    for f in findings:
        print(f"{f.path}:{f.line}: {f.kind}: {f.text}")
    print(f"done: {files} tracked files, {len(findings)} findings", file=sys.stderr)
    return 1 if findings else 0


if __name__ == "__main__":
    sys.exit(main())
