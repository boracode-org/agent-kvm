#!/usr/bin/env python3
"""Build the agent-kvm companion as a macOS app bundle. Run this ON the Mac that will host it (needs the Xcode command line tools).

    python3 companion/build_app.py --out ~/Applications/AgentKVMCompanion.app

Compiles companion/Sources/*.swift, writes Contents/Info.plist (a background app with a fixed bundle identifier, so the owner's one-time Accessibility grant stays attached to it),
and signs the bundle ad hoc. An ad-hoc signature changes when the binary changes, so after a rebuild macOS asks the owner to approve Accessibility again: that is deliberate.
"""
from __future__ import annotations

import argparse
import platform
import plistlib
import shutil
import subprocess
import sys
from pathlib import Path

VERSION = "0.1.0"
MIN_MACOS = "13.0"
NAME = "AgentKVMCompanion"
BUNDLE_ID = "ai.boracode.agent-kvm-companion"
SOURCES = Path(__file__).resolve().parent / "Sources"


def info_plist(version: str) -> bytes:
    return plistlib.dumps({
        "CFBundleIdentifier": BUNDLE_ID,
        "CFBundleName": "agent-kvm companion",
        "CFBundleExecutable": NAME,
        "CFBundlePackageType": "APPL",
        "CFBundleShortVersionString": version,
        "CFBundleVersion": version,
        "LSUIElement": True,
        "LSMinimumSystemVersion": MIN_MACOS,
        "NSAccessibilityUsageDescription": "agent-kvm uses accessibility to read which buttons, links and text fields are on screen so an agent can find them. It never reads typed text or password fields.",
    })


def bundle_layout(app: Path) -> dict[str, Path]:
    return {"executable": app / "Contents" / "MacOS" / NAME, "plist": app / "Contents" / "Info.plist"}


def swift_sources() -> list[Path]:
    return sorted(SOURCES.glob("*.swift"))


def swiftc_command(executable: Path, sdk: str | None, arch: str | None = None) -> list[str]:
    """`sdk` is needed when `xcrun` picks the Command Line Tools SDK but Xcode's compiler is selected (their Swift versions differ and the build fails parsing the SDK).
    `-target` pins the deployment target: without it the compiler used the NEWEST OS it knows (28.0 on a 27.2 Mac) and Launch Services refused the app (error -10825)."""
    target = f"{arch or platform.machine()}-apple-macos{MIN_MACOS}"
    return ["swiftc", "-O", *(["-sdk", sdk] if sdk else []), "-target", target, "-o", str(executable), *map(str, swift_sources())]


def build(app: Path, sdk: str | None = None) -> None:
    layout = bundle_layout(app)
    layout["executable"].parent.mkdir(parents=True, exist_ok=True)
    subprocess.run(swiftc_command(layout["executable"], sdk), check=True)
    layout["plist"].write_bytes(info_plist(VERSION))
    subprocess.run(["codesign", "--force", "--sign", "-", str(app)], check=True)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--out", required=True)
    parser.add_argument("--sdk", help="path of a macOS SDK to build against (default: whatever xcrun selects)")
    args = parser.parse_args(argv)
    app = Path(args.out).expanduser()
    if app.exists():
        shutil.rmtree(app)
    build(app, args.sdk)
    print(f"built {app}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
