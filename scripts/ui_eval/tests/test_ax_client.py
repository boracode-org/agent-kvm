from __future__ import annotations

import hashlib
import hmac
import json
import shutil
import socketserver
import sys
import tempfile
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[3]))
from scripts.ui_eval import ax_client as c  # noqa: E402

TOKEN = "t" * 40


class UnixServer(socketserver.UnixStreamServer):
    """The same fake companion, listening on a Unix-domain socket instead of a TCP port."""

    server_port = 0


def serve_unix(snapshot: dict, directory: Path):
    path = directory / "companion.sock"
    server, seen = serve(snapshot, unix_path=str(path))
    return path, server, seen


def serve(snapshot: dict, status_trusted: bool = True, knows_token: bool = True, unix_path: str | None = None):
    """A fake companion. `knows_token=False` is a squatter that holds the port but does not know the pairing token."""
    seen: list[str] = []

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self) -> None:  # noqa: N802
            if self.path.startswith("/v1/hello"):
                nonce = self.path.split("nonce=", 1)[1]
                proof = hmac.new((TOKEN if knows_token else "x" * 40).encode(), nonce.encode(), hashlib.sha256).hexdigest()
                data = json.dumps({"ok": True, "proof": proof}).encode()
                self.send_response(200)
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)
                return
            seen.append(self.headers.get("Authorization", ""))
            if self.headers.get("Authorization") != f"Bearer {TOKEN}":
                self.send_response(401)
                body = {"ok": False, "error": "missing or wrong pairing token"}
            elif self.path == "/v1/status":
                self.send_response(200)
                body = {"ok": True, "version": "0.1.0", "trusted": status_trusted}
            else:
                self.send_response(200)
                body = {"ok": True, "snapshot": snapshot}
            data = json.dumps(body).encode()
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def log_message(self, *args: object) -> None:
            pass

    server = UnixServer(unix_path, Handler) if unix_path else HTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server, seen


def test_a_granted_companion_returns_its_elements_and_the_token_is_sent_as_a_bearer_header() -> None:
    server, seen = serve({"trusted": True, "display": {"w": 1920, "h": 1080, "scale": 1}, "elements": [{"role": "AXButton", "title": "Save", "x": 1, "y": 2, "w": 3, "h": 4}]})
    snapshot = c.fetch_snapshot(f"http://127.0.0.1:{server.server_port}", TOKEN)
    assert snapshot["elements"][0]["title"] == "Save" and seen[-1] == f"Bearer {TOKEN}"


def test_a_companion_that_was_not_granted_accessibility_is_a_clear_error_not_an_empty_list() -> None:
    server, _ = serve({"trusted": False, "elements": []})
    with pytest.raises(c.AxNotGranted, match="Accessibility"):
        c.fetch_snapshot(f"http://127.0.0.1:{server.server_port}", TOKEN)


def test_a_wrong_token_is_reported_as_such() -> None:
    server, _ = serve({"trusted": True, "elements": []})
    with pytest.raises(c.AxAuthError):
        c.fetch_snapshot(f"http://127.0.0.1:{server.server_port}", "wrong")


def test_the_token_comes_from_the_environment_never_from_the_command_line(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("AGENT_KVM_COMPANION_TOKEN", raising=False)
    with pytest.raises(c.AxAuthError, match="AGENT_KVM_COMPANION_TOKEN"):
        c.token_from_env()
    monkeypatch.setenv("AGENT_KVM_COMPANION_TOKEN", TOKEN)
    assert c.token_from_env() == TOKEN


def test_only_loopback_urls_are_accepted_because_the_token_travels_in_cleartext() -> None:
    with pytest.raises(ValueError, match="loopback"):
        c.fetch_snapshot("http://192.0.2.150:8744", TOKEN)


@pytest.mark.parametrize("host", ["127.evil.com", "127.0.0.1.evil.com", "localhost.evil.com", "0.0.0.0", "192.0.2.150", "[::2]", "example.com"])
def test_a_hostname_that_merely_starts_like_loopback_is_refused(host: str) -> None:
    with pytest.raises(ValueError, match="loopback"):
        c.fetch_snapshot(f"http://{host}:8744", TOKEN)


@pytest.mark.parametrize("host", ["127.0.0.1", "127.0.0.2", "localhost", "[::1]"])
def test_real_loopback_addresses_pass_the_check(host: str) -> None:
    c._require_loopback(f"http://{host}:8744")


@pytest.fixture
def short_dir():
    """A short private directory: a Unix socket path is limited to about 104 characters on macOS, and pytest's tmp_path is longer."""
    directory = Path(tempfile.mkdtemp(prefix="ak-", dir="/tmp"))
    yield directory
    shutil.rmtree(directory, ignore_errors=True)


def test_a_unix_socket_in_a_private_directory_works_like_a_tcp_url(short_dir: Path) -> None:
    """The tunnel forwards to a Unix socket in a 0700 directory: no other user can bind, connect to or squat it, unlike a TCP port."""
    path, _server, seen = serve_unix({"trusted": True, "elements": [{"role": "AXLink", "title": "More", "x": 1, "y": 2, "w": 3, "h": 4}]}, short_dir)
    snapshot = c.fetch_snapshot(f"unix://{path}", TOKEN)
    assert snapshot["elements"][0]["title"] == "More" and seen[-1] == f"Bearer {TOKEN}"


def test_a_squatter_on_the_unix_socket_is_refused_too(short_dir: Path) -> None:
    path, _server, seen = serve_unix({"trusted": True, "elements": []}, short_dir)
    with pytest.raises(c.AxAuthError):
        c.fetch_snapshot(f"unix://{path}", "y" * 40)
    assert seen == [] or seen[-1] != f"Bearer {'y' * 40}", "a token the companion does not know must at worst be rejected, never accepted"


def test_a_squatter_on_the_port_never_receives_the_token() -> None:
    """Another local process can bind the tunnel's port first. It does not know the pairing token, so it cannot answer the challenge, and the token is never sent to it."""
    server, seen = serve({"trusted": True, "elements": []}, knows_token=False)
    with pytest.raises(c.AxAuthError, match="prove"):
        c.fetch_snapshot(f"http://127.0.0.1:{server.server_port}", TOKEN)
    assert seen == [], "the bearer token must not be sent before the companion has proved it knows it"
