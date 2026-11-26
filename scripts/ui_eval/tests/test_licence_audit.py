from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[3]))
from scripts.ui_eval import licence_audit as a  # noqa: E402


def test_licences_are_classified_and_anything_unfamiliar_is_not_allowed() -> None:
    assert a.classify("apache-2.0") == "apache-2.0"
    assert a.classify("Apache-2.0") == "apache-2.0"
    for permissive in ("mit", "bsd-3-clause", "cc0-1.0"):
        assert a.classify(permissive) == "permissive-notice"
    for bad in ("cc-by-nc-4.0", "cc-by-sa-4.0", "gpl-3.0", "openrail", "llama3.1", "other-research-only"):
        assert a.classify(bad) == "blocked", bad
    assert a.classify(None) == "unknown" and a.classify("cc-by-4.0") == "unknown", "cc-by-4.0 needs a person to read it, never an automatic pass"


def _fetch(licences: dict[str, str | None], gated: set[str] | None = None):
    def fetch(repo_id: str, kind: str) -> tuple[str | None, str | None]:
        return licences.get(repo_id), ("manual" if repo_id in (gated or set()) else None)

    return fetch


def test_release_is_ok_only_when_no_source_is_blocked_unknown_or_gated_and_strict_only_when_all_are_apache() -> None:
    sources = [{"id": "a/x", "kind": "dataset"}, {"id": "b/y", "kind": "model"}]
    ok = a.audit(sources, _fetch({"a/x": "apache-2.0", "b/y": "apache-2.0"}))
    assert ok["release_ok"] and ok["strict_apache"]
    mixed = a.audit(sources, _fetch({"a/x": "apache-2.0", "b/y": "mit"}))
    assert mixed["release_ok"] and not mixed["strict_apache"]
    assert not a.audit(sources, _fetch({"a/x": "apache-2.0", "b/y": "cc-by-nc-4.0"}))["release_ok"]
    assert not a.audit(sources, _fetch({"a/x": "apache-2.0", "b/y": None}))["release_ok"]
    assert not a.audit(sources, _fetch({"a/x": "apache-2.0", "b/y": "apache-2.0"}, gated={"b/y"}))["release_ok"], "a gated repo needs the operator's own login"


def test_a_local_source_must_declare_its_licence_and_is_never_fetched() -> None:
    def never(repo_id: str, kind: str):
        raise AssertionError("a local source must not hit the network")

    own = a.audit([{"id": "target-captures", "kind": "local", "license": "apache-2.0", "why": "our own labels"}], never)
    assert own["release_ok"]
    undeclared = a.audit([{"id": "wwdc-frames", "kind": "local"}], never)
    assert not undeclared["release_ok"] and undeclared["sources"][0]["class"] == "unknown"


def test_the_report_lists_which_sources_need_their_notice_shipped() -> None:
    result = a.audit([{"id": "a/x", "kind": "dataset"}], _fetch({"a/x": "mit"}))
    text = a.render(result)
    assert "NOTICE" in text and "a/x" in text and "permissive-notice" in text
