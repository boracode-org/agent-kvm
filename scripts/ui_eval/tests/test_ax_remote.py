from __future__ import annotations

import os
import stat
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[3]))
from scripts.ui_eval import ax_remote as r  # noqa: E402


def test_the_tunnel_forwards_a_private_unix_socket_to_the_companions_loopback_port() -> None:
    command = r.tunnel_command("me@mac", 8744, "/tmp/ak-x/c.sock", ssh_options=["-o", "BatchMode=yes"])
    assert command[:2] == ["ssh", "-N"]
    assert command[command.index("-L") + 1] == "/tmp/ak-x/c.sock:127.0.0.1:8744", "a socket in a private directory, never a local TCP port another program could take"
    assert command[-1] == "me@mac" and "-o" in command


def test_the_tunnel_uses_its_own_connection_so_stopping_it_really_closes_the_forward() -> None:
    """A forward asked of a shared ssh master outlives the process that asked, and left a port bound after the tool exited."""
    command = r.tunnel_command("me@mac", 8744, "/tmp/ak-x/c.sock", ssh_options=[])
    assert "ControlPath=none" in command and "ControlMaster=no" in command and "ExitOnForwardFailure=yes" in command


def test_the_socket_lives_in_a_fresh_directory_only_its_owner_can_enter() -> None:
    directory = r.private_socket_dir()
    try:
        mode = stat.S_IMODE(os.stat(directory).st_mode)
        assert mode == 0o700 and len(str(directory / "companion.sock")) < 100, "mode 0700, and short enough for a macOS socket path"
    finally:
        directory.rmdir()


def test_the_token_is_requested_by_running_the_companion_with_print_token_and_never_by_a_command_with_the_token_in_it() -> None:
    command = r.token_command("me@mac", "/Apps/AgentKVMCompanion.app/Contents/MacOS/AgentKVMCompanion", ssh_options=[])
    assert command[-1].endswith("--print-token") and command[-2] == "me@mac"


def test_waiting_for_the_socket_returns_as_soon_as_it_exists_and_gives_up_if_ssh_died() -> None:
    state = {"polls": 0}

    def exists(_: Path) -> bool:
        state["polls"] += 1
        return state["polls"] >= 3

    assert r.wait_for_socket(Path("/x"), alive=lambda: True, exists=exists, sleep=lambda s: None, timeout=10) is True
    assert r.wait_for_socket(Path("/x"), alive=lambda: False, exists=lambda p: False, sleep=lambda s: None, timeout=10) is False


def test_the_token_whitespace_is_stripped_and_a_too_short_answer_is_refused() -> None:
    assert r.parse_token("a" * 64 + "\n") == "a" * 64
    for bad in ("", "short", "error: not found\n"):
        with pytest.raises(ValueError):
            r.parse_token(bad)
