#!/usr/bin/env python3
"""Read the accessibility tree of a Mac you own through its companion app, over an SSH tunnel, in one command.

    python3 -m scripts.ui_eval.ax_remote user@the-mac [--port 8744] [--companion-path PATH] [--ssh-option -oKEY=VAL ...] [--out snapshot.json]

1. makes a fresh directory only you can enter (mode 0700) and opens `ssh -N -L <dir>/companion.sock:127.0.0.1:PORT user@the-mac`. The forward ends in a Unix socket in that private
   directory, NOT a local TCP port, so no other program or user can grab it first or connect to it (a TCP port can be taken by whoever binds it first);
2. waits until ssh has created the socket (that is when the forward is established), then asks the Mac's own companion for its pairing token (`--print-token`), kept in memory only:
   never printed, written to disk or put on a command line here;
3. the companion proves it knows the token (a keyed-hash challenge), and only then is the token sent, to read the snapshot; the tunnel, socket and directory are removed afterwards.
Needs ssh access to the Mac, which means you are its owner or were given access. Exit codes follow ax_client: 3 = Accessibility not granted yet, 4 = token problem.
"""
from __future__ import annotations

import argparse
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
from collections.abc import Callable
from pathlib import Path

from scripts.ui_eval import ax_client

DEFAULT_COMPANION = "~/Applications/AgentKVMCompanion.app/Contents/MacOS/AgentKVMCompanion"


def private_socket_dir() -> Path:
    """A new directory, mode 0700, with a path short enough for a Unix socket (macOS allows about 104 characters). `mkdtemp` creates it 0700 and atomically."""
    return Path(tempfile.mkdtemp(prefix="ak-", dir="/tmp"))


def tunnel_command(target: str, port: int, socket_path: str, ssh_options: list[str]) -> list[str]:
    # Its own connection (no shared master): a forward asked of a master outlives this process and would leave the socket in place.
    return ["ssh", "-N", *ssh_options, "-o", "ControlPath=none", "-o", "ControlMaster=no", "-o", "ExitOnForwardFailure=yes", "-L", f"{socket_path}:127.0.0.1:{port}", target]


def token_command(target: str, companion_path: str, ssh_options: list[str]) -> list[str]:
    return ["ssh", *ssh_options, target, f"{companion_path} --print-token"]


def parse_token(output: str) -> str:
    token = output.strip()
    if len(token) < 32 or not all(c in "0123456789abcdef" for c in token):
        raise ValueError("the companion did not return a pairing token (is it installed at that path, and has it run once?)")
    return token


def wait_for_socket(path: Path, alive: Callable[[], bool], exists: Callable[[Path], bool] = Path.exists, sleep: Callable[[float], None] = time.sleep, timeout: float = 15) -> bool:
    """True once ssh has created the socket (the forward is up); False if ssh exited first or the time ran out."""
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if exists(path):
            return True
        if not alive():
            return False
        sleep(0.2)
    return False


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("target")
    parser.add_argument("--port", type=int, default=8744)
    parser.add_argument("--companion-path", default=DEFAULT_COMPANION)
    parser.add_argument("--ssh-option", action="append", default=[], help="an ssh option such as -oUserKnownHostsFile=FILE (repeatable)")
    parser.add_argument("--out")
    args = parser.parse_args(argv)
    options = [o for item in args.ssh_option for o in ([item] if item.startswith("-o") else ["-o", item])]
    token = parse_token(subprocess.run(token_command(args.target, args.companion_path, options), capture_output=True, text=True, timeout=60, check=True).stdout)
    directory = private_socket_dir()
    socket_path = directory / "companion.sock"
    tunnel = subprocess.Popen(tunnel_command(args.target, args.port, str(socket_path), options), stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
    try:
        if not wait_for_socket(socket_path, alive=lambda: tunnel.poll() is None):
            print(f"ax_remote: the tunnel did not come up: {(tunnel.stderr.read() if tunnel.stderr and tunnel.poll() is not None else b'').decode().strip()}", file=sys.stderr)
            return 1
        snapshot = ax_client.fetch_snapshot(f"unix://{socket_path}", token)
    except ax_client.AxNotGranted as error:
        print(f"ax_remote: {error}", file=sys.stderr)
        return 3
    except ax_client.AxAuthError as error:
        print(f"ax_remote: {error}", file=sys.stderr)
        return 4
    finally:
        tunnel.terminate()
        tunnel.wait(timeout=10)
        shutil.rmtree(directory, ignore_errors=True)
    text = json.dumps(snapshot)
    if args.out:
        Path(args.out).write_text(text)
        print(json.dumps({"elements": len(snapshot.get("elements", [])), "out": args.out}))
    else:
        print(text)
    return 0


if __name__ == "__main__":
    sys.exit(main())
