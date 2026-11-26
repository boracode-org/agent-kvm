from __future__ import annotations

import plistlib
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import build_app as b  # noqa: E402


def test_the_bundle_is_a_background_app_with_a_stable_identifier() -> None:
    plist = plistlib.loads(b.info_plist("0.1.0"))
    assert plist["CFBundleIdentifier"] == "ai.boracode.agent-kvm-companion"
    assert plist["LSUIElement"] is True, "menu-bar only, no Dock icon"
    assert plist["CFBundleExecutable"] == "AgentKVMCompanion" and plist["CFBundleShortVersionString"] == "0.1.0"


def test_the_bundle_explains_why_it_wants_accessibility_in_plain_words() -> None:
    plist = plistlib.loads(b.info_plist("0.1.0"))
    assert "accessibility" in plist["NSAccessibilityUsageDescription"].lower()


def test_the_bundle_layout_is_the_standard_macos_one(tmp_path: Path) -> None:
    layout = b.bundle_layout(tmp_path / "AgentKVMCompanion.app")
    assert layout["executable"] == tmp_path / "AgentKVMCompanion.app" / "Contents" / "MacOS" / "AgentKVMCompanion"
    assert layout["plist"] == tmp_path / "AgentKVMCompanion.app" / "Contents" / "Info.plist"


def test_an_explicit_sdk_is_passed_to_the_compiler_and_omitted_when_not_given(tmp_path: Path) -> None:
    exe = tmp_path / "x"
    with_sdk = b.swiftc_command(exe, sdk="/path/MacOSX26.2.sdk")
    assert with_sdk[with_sdk.index("-sdk") + 1] == "/path/MacOSX26.2.sdk" and with_sdk[0] == "swiftc"
    assert "-sdk" not in b.swiftc_command(exe, sdk=None)
    assert str(exe) in with_sdk and any(a.endswith("main.swift") for a in with_sdk)


def test_the_deployment_target_is_pinned_to_the_bundles_declared_minimum(tmp_path: Path) -> None:
    command = b.swiftc_command(tmp_path / "x", sdk=None, arch="arm64")
    assert command[command.index("-target") + 1] == "arm64-apple-macos13.0"
    assert b.swiftc_command(tmp_path / "x", sdk=None, arch="x86_64")[command.index("-target") + 1] == "x86_64-apple-macos13.0"
    assert b.MIN_MACOS == "13.0" and plistlib.loads(b.info_plist("1"))["LSMinimumSystemVersion"] == b.MIN_MACOS


def test_the_swift_sources_are_found_and_include_the_entry_point() -> None:
    names = [p.name for p in b.swift_sources()]
    assert "main.swift" in names and "Snapshot.swift" in names and "Server.swift" in names
