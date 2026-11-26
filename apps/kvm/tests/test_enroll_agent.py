from __future__ import annotations

import json
import os
import stat
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import enroll_agent as enroll  # noqa: E402

TOKEN = "t" * 48


@pytest.fixture
def paths(tmp_path: Path) -> tuple[Path, Path]:
    registry = tmp_path / "mcporter.json"
    registry.write_text(json.dumps({"mcpServers": {"slack": {"baseUrl": "https://example.invalid/mcp"}}, "imports": ["x"]}))
    registry.chmod(0o600)
    token = tmp_path / "mcp-token"
    token.write_text(TOKEN + "\n")
    token.chmod(0o600)
    return registry, token


def entry(registry: Path) -> dict:
    return json.loads(registry.read_text())["mcpServers"]["kvm"]


def test_enroll_adds_the_server_and_keeps_everything_else(paths: tuple[Path, Path]) -> None:
    registry, token = paths
    result = enroll.enroll(registry, token, "https://kvm.example.invalid/mcp")
    assert result.changed is True
    data = json.loads(registry.read_text())
    assert data["imports"] == ["x"]
    assert data["mcpServers"]["slack"] == {"baseUrl": "https://example.invalid/mcp"}
    assert entry(registry)["baseUrl"] == "https://kvm.example.invalid/mcp"
    assert entry(registry)["headers"]["Authorization"] == f"Bearer {TOKEN}"
    assert stat.S_IMODE(registry.stat().st_mode) == 0o600


def test_enroll_is_idempotent_and_never_returns_the_token(paths: tuple[Path, Path]) -> None:
    registry, token = paths
    enroll.enroll(registry, token, "https://kvm.example.invalid/mcp")
    before = registry.read_bytes()
    again = enroll.enroll(registry, token, "https://kvm.example.invalid/mcp")
    assert again.changed is False
    assert registry.read_bytes() == before
    assert TOKEN not in repr(again)
    assert again.fingerprint == enroll.fingerprint(TOKEN)
    assert len(again.fingerprint) == 8


def test_a_changed_url_or_token_updates_in_place(paths: tuple[Path, Path]) -> None:
    registry, token = paths
    enroll.enroll(registry, token, "https://kvm.example.invalid/mcp")
    assert enroll.enroll(registry, token, "https://other.example.invalid/mcp").changed is True
    token.write_text("u" * 48)
    assert enroll.enroll(registry, token, "https://other.example.invalid/mcp").changed is True
    assert entry(registry)["headers"]["Authorization"] == "Bearer " + "u" * 48


def test_token_file_with_loose_permissions_or_bad_shape_is_refused(paths: tuple[Path, Path]) -> None:
    registry, token = paths
    token.chmod(0o644)
    with pytest.raises(enroll.EnrollError, match="0600"):
        enroll.enroll(registry, token, "https://kvm.example.invalid/mcp")
    token.chmod(0o600)
    token.write_text("short")
    with pytest.raises(enroll.EnrollError, match="token"):
        enroll.enroll(registry, token, "https://kvm.example.invalid/mcp")


@pytest.mark.parametrize("url", ["http://kvm.example.invalid/mcp", "ftp://x/mcp", "not a url", "https://u:p@h/mcp"])
def test_cleartext_remote_urls_and_credentials_in_urls_are_refused(paths: tuple[Path, Path], url: str) -> None:
    registry, token = paths
    with pytest.raises(enroll.EnrollError, match="url"):
        enroll.enroll(registry, token, url)
    assert "kvm" not in json.loads(registry.read_text())["mcpServers"]


def test_loopback_http_is_allowed_for_a_local_server(paths: tuple[Path, Path]) -> None:
    registry, token = paths
    enroll.enroll(registry, token, "http://127.0.0.1:8766/mcp")
    assert entry(registry)["baseUrl"] == "http://127.0.0.1:8766/mcp"


def test_status_reports_missing_stale_and_current_without_the_token(paths: tuple[Path, Path]) -> None:
    registry, token = paths
    assert enroll.status(registry, token, "https://kvm.example.invalid/mcp").state == "missing"
    enroll.enroll(registry, token, "https://kvm.example.invalid/mcp")
    assert enroll.status(registry, token, "https://kvm.example.invalid/mcp").state == "current"
    token.write_text("v" * 48)
    stale = enroll.status(registry, token, "https://kvm.example.invalid/mcp")
    assert stale.state == "stale"
    assert "v" * 48 not in repr(stale) and TOKEN not in repr(stale)


def test_rotate_writes_a_new_private_token_and_updates_the_registry(paths: tuple[Path, Path]) -> None:
    registry, token = paths
    enroll.enroll(registry, token, "https://kvm.example.invalid/mcp")
    old = token.read_text().strip()
    result = enroll.rotate(registry, token, "https://kvm.example.invalid/mcp")
    new = token.read_text().strip()
    assert new != old and len(new) >= 32
    assert stat.S_IMODE(token.stat().st_mode) == 0o600
    assert entry(registry)["headers"]["Authorization"] == f"Bearer {new}"
    assert result.changed is True


def test_unenroll_removes_only_the_kvm_entry(paths: tuple[Path, Path]) -> None:
    registry, token = paths
    enroll.enroll(registry, token, "https://kvm.example.invalid/mcp")
    assert enroll.unenroll(registry) is True
    data = json.loads(registry.read_text())
    assert "kvm" not in data["mcpServers"] and "slack" in data["mcpServers"]
    assert enroll.unenroll(registry) is False


def test_a_missing_registry_is_created_private(tmp_path: Path) -> None:
    token = tmp_path / "t"
    token.write_text(TOKEN)
    token.chmod(0o600)
    registry = tmp_path / "new" / "mcporter.json"
    enroll.enroll(registry, token, "https://kvm.example.invalid/mcp")
    assert stat.S_IMODE(registry.stat().st_mode) == 0o600
    assert os.path.isfile(registry)


def test_an_unreadable_registry_is_never_overwritten(paths: tuple[Path, Path]) -> None:
    registry, token = paths
    registry.write_text("{ not json")
    with pytest.raises(enroll.EnrollError, match="registry"):
        enroll.enroll(registry, token, "https://kvm.example.invalid/mcp")
    assert registry.read_text() == "{ not json"
