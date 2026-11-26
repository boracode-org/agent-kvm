#!/usr/bin/env python3
"""Ask the agent-kvm companion app for the Mac's accessibility tree.

    AGENT_KVM_COMPANION_TOKEN=... python3 -m scripts.ui_eval.ax_client [--url http://127.0.0.1:8744]

The pairing token is read from the environment, never from the command line (a process argument is visible to every user on the machine). The companion only listens on loopback, so reach a
remote Mac through an SSH tunnel first:  ssh -N -L 8744:127.0.0.1:8744 user@the-mac . Only loopback URLs are accepted here for the same reason: the token is sent in a plain HTTP header.
Prints the snapshot as JSON. Exit 0 ok; 3 Accessibility not granted on the Mac; 4 wrong or missing token; 1 anything else.
"""
from __future__ import annotations

import argparse
import hashlib
import hmac
import http.client
import ipaddress
import json
import os
import secrets
import socket
import sys
import urllib.parse
from typing import Any

TOKEN_ENV = "AGENT_KVM_COMPANION_TOKEN"


class AxNotGranted(RuntimeError):
    """The companion is running but the owner has not granted it Accessibility."""


class AxAuthError(RuntimeError):
    """The pairing token is missing or wrong."""


def token_from_env() -> str:
    token = os.environ.get(TOKEN_ENV, "")
    if not token:
        raise AxAuthError(f"set {TOKEN_ENV} to the pairing token (the Mac's owner copies it from the companion's menu)")
    return token


class _UnixConnection(http.client.HTTPConnection):
    """HTTP over a Unix-domain socket (`unix:///private/dir/companion.sock`): the SSH tunnel forwards to a socket inside a 0700 directory, which no other user can bind or connect to."""

    def __init__(self, path: str, timeout: float) -> None:
        super().__init__("localhost", timeout=timeout)
        self._path = path

    def connect(self) -> None:
        sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        sock.settimeout(self.timeout)
        sock.connect(self._path)
        self.sock = sock


def _connection(url: str) -> http.client.HTTPConnection:
    parsed = urllib.parse.urlparse(url)
    if parsed.scheme == "unix":
        return _UnixConnection(parsed.path, 30)
    return http.client.HTTPConnection(parsed.hostname or "", parsed.port, timeout=30)


def _request(url: str, path: str, headers: dict[str, str]) -> tuple[int, dict[str, Any]]:
    connection = _connection(url)
    try:
        connection.request("GET", path, headers=headers)
        response = connection.getresponse()
        return response.status, json.loads(response.read() or b"{}")
    finally:
        connection.close()


def _require_loopback(url: str) -> None:
    """Accept a Unix socket path, an IP literal that IS loopback, or exactly `localhost`. A name that merely starts like one (127.evil.com) is refused."""
    parsed = urllib.parse.urlparse(url)
    if parsed.scheme == "unix":
        if not parsed.path.startswith("/"):
            raise ValueError("a unix:// URL needs an absolute socket path")
        return
    host = parsed.hostname or ""
    try:
        loopback = ipaddress.ip_address(host).is_loopback
    except ValueError:
        loopback = host == "localhost"
    if not loopback:
        raise ValueError(f"{host!r} is not loopback: the token is sent in cleartext, so use an SSH tunnel to the Mac and a 127.0.0.1 URL")


def _verify_companion(url: str, token: str) -> None:
    """Make the companion prove it knows the token BEFORE the token is sent to it. Anything else on the port (another local process that bound it first) cannot."""
    nonce = secrets.token_hex(16)
    _, body = _request(url, f"/v1/hello?nonce={nonce}", {})
    proof = body.get("proof", "")
    expected = hmac.new(token.encode(), nonce.encode(), hashlib.sha256).hexdigest()
    if not hmac.compare_digest(str(proof), expected):
        raise AxAuthError("whatever answers on that port did not prove it knows the pairing token, so the token was not sent to it (is another program using the port?)")


def _get(url: str, path: str, token: str) -> dict[str, Any]:
    status, body = _request(url, path, {"Authorization": f"Bearer {token}"})
    if status == 401:
        raise AxAuthError("the companion rejected the pairing token")
    if status != 200:
        raise RuntimeError(f"the companion answered HTTP {status}: {body.get('error', '')}")
    return body


def fetch_snapshot(url: str, token: str) -> dict[str, Any]:
    _require_loopback(url)
    _verify_companion(url, token)
    snapshot = _get(url, "/v1/snapshot", token)["snapshot"]
    if not snapshot.get("trusted"):
        raise AxNotGranted("the companion is running but macOS Accessibility has not been granted to it: the Mac's owner must approve it in System Settings > Privacy & Security > Accessibility")
    return snapshot


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--url", default="http://127.0.0.1:8744")
    args = parser.parse_args(argv)
    try:
        print(json.dumps(fetch_snapshot(args.url, token_from_env())))
    except AxNotGranted as error:
        print(f"ax_client: {error}", file=sys.stderr)
        return 3
    except AxAuthError as error:
        print(f"ax_client: {error}", file=sys.stderr)
        return 4
    except Exception as error:  # noqa: BLE001 - report any transport failure plainly
        print(f"ax_client: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
