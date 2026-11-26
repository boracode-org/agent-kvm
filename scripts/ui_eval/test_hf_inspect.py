from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from scripts.ui_eval import hf_inspect as h  # noqa: E402

DOC = {
    "id": "acme/ui-set",
    "gated": False,
    "cardData": {"license": "mit"},
    "siblings": [{"rfilename": "a/img1.png", "size": 1_000}, {"rfilename": "labels.json", "size": 500}, {"rfilename": "b.bin"}],
}


def test_summary_reports_licence_gating_and_sizes() -> None:
    s = h.summarize(DOC)
    assert (s["id"], s["license"], s["gated"]) == ("acme/ui-set", "mit", False)
    assert s["files"] == 3 and s["bytes_known"] == 1_500 and s["files_without_size"] == 1


def test_a_missing_licence_is_reported_as_unknown_never_guessed() -> None:
    s = h.summarize({"id": "x/y", "siblings": []})
    assert s["license"] is None and s["gated"] is None
    assert "UNKNOWN" in h.verdict(s)


def test_verdict_blocks_gated_and_unlicensed_and_passes_a_licensed_open_repo() -> None:
    assert h.verdict(h.summarize(DOC)).startswith("ok")
    assert "gated" in h.verdict(h.summarize({**DOC, "gated": "manual"}))
    assert "UNKNOWN" in h.verdict(h.summarize({**DOC, "cardData": {}}))


def test_repo_ids_are_validated_before_any_request() -> None:
    for bad in ("../etc/passwd", "a b/c", "onlyone", "a/b/c", ""):
        try:
            h.api_url(bad, "dataset")
        except ValueError:
            continue
        raise AssertionError(f"accepted {bad!r}")
    assert h.api_url("macpaw-research/Screen2AX-Element", "dataset") == "https://huggingface.co/api/datasets/macpaw-research/Screen2AX-Element?blobs=true"
